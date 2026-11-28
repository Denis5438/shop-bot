const logger = require('../config/logger');
const { ADMIN_IDS } = require('../config');
const { toRub } = require('./currency.service');
const { getProviderLabel, resolveOrderProvider, resolveProductProvider, isSupplierProvider, isTransientSupplierError } = require('./provider.service');
const { Markup } = require('telegraf');
const { escapeHtml, get2FAButtonLabel, has2FASecret } = require('../bot/utils/ui');
const User = require('../models/User');
const digest = require('./notification-digest.service');
const i18n = require('../bot/middlewares/i18n');
const { runBroadcastQueue } = require('./rateLimiter.service');

let botInstance = null;

// ─── Broadcast Singleton Lock & Abort Support ──────────────────────────────
let activeBroadcast = null;
// activeBroadcast: { id, type, adminId, startedAt, abortController, total, sent, failed, blocked }

const isBroadcastActive = () => Boolean(activeBroadcast);

const getActiveBroadcastInfo = () => activeBroadcast;

const acquireBroadcastLock = ({ type = 'custom', adminId = null, total = 0 } = {}) => {
  if (activeBroadcast) return false;
  activeBroadcast = {
    id: Date.now().toString(),
    type,
    adminId,
    startedAt: new Date(),
    total,
    sent: 0,
    failed: 0,
    blocked: 0,
    abortController: new AbortController(),
  };
  return activeBroadcast;
};

const releaseBroadcastLock = () => {
  activeBroadcast = null;
};

const cancelActiveBroadcast = () => {
  if (activeBroadcast?.abortController) {
    activeBroadcast.abortController.abort();
    return true;
  }
  return false;
};

const h = (value, fallback = '') => escapeHtml(value ?? fallback);

const setBot = (bot) => { botInstance = bot; };
const getBotInstance = () => botInstance;

// ─── Уведомление продавцу о назначении ───────────────────────────────────────
const notifySellerWelcome = async (seller) => {
  if (!botInstance || !seller?.telegramId) return;
  try {
    const sellerUser = await User.findOne({ telegramId: seller.telegramId }).select('language').lean();
    const lang = sellerUser?.language || 'ru';
    await botInstance.telegram.sendMessage(
      seller.telegramId,
      i18n.translate(lang, 'seller_welcome'),
      {
        parse_mode: 'HTML',
        reply_markup: {
          inline_keyboard: [[{ text: i18n.translate(lang, 'seller_welcome_btn'), callback_data: 'seller:cabinet' }]],
        },
      }
    );
  } catch (err) {
    logger.warn(`❌ Не удалось отправить welcome продавцу ${seller.telegramId}: ${err.message}`);
  }
};

const sendToAdmins = async (message, extra = {}) => {
  if (!botInstance) return;
  for (const adminId of ADMIN_IDS) {
    try {
      await botInstance.telegram.sendMessage(adminId, message, { parse_mode: 'HTML', ...extra });
    } catch (err) {
      logger.warn(`❌ Не удалось отправить сообщение админу ${adminId}: ${err.message}`);
    }
  }
};

const sendToUser = async (telegramId, message, extra = {}) => {
  if (!botInstance) return;
  try {
    await botInstance.telegram.sendMessage(telegramId, message, { parse_mode: 'HTML', ...extra });
  } catch (err) {
    logger.warn(`❌ Не удалось отправить сообщение пользователю ${telegramId}: ${err.message}`);
  }
};

// Дедуп алертов об ошибках: при массовом сбое (например, недоступна БД) каждый
// упавший апдейт слал бы отдельное сообщение каждому админу - это и спам, и
// самоусиление (упираемся в лимит Telegram → новые ошибки). Схлопываем
// одинаковые сообщения в окне и добавляем счётчик повторов.
const _alertWindowMs = 5 * 60 * 1000;
const _alertSeen = new Map(); // ключ сообщения → { count, firstAt, timer }

const sendAdminAlertThrottled = (message, extra = {}) => {
  const key = String(message).slice(0, 200);
  const now = Date.now();
  const existing = _alertSeen.get(key);

  if (existing && now - existing.firstAt < _alertWindowMs) {
    existing.count += 1; // повтор в окне - просто считаем, не шлём
    return;
  }

  // Первое появление (или окно истекло): шлём сразу
  _alertSeen.set(key, { count: 1, firstAt: now });
  sendToAdmins(message, extra).catch(() => {});

  // По истечении окна: если были повторы - шлём сводку и очищаем
  const timer = setTimeout(() => {
    const entry = _alertSeen.get(key);
    _alertSeen.delete(key);
    if (entry && entry.count > 1) {
      sendToAdmins(`🔁 Повтор предыдущей ошибки ×${entry.count} за последние 5 мин:\n${message}`.slice(0, 3500), extra).catch(() => {});
    }
  }, _alertWindowMs);
  if (typeof timer.unref === 'function') timer.unref();
};

// Новый заказ - мгновенное уведомление администраторам
const notifyAdminNewOrder = async (order, user, product) => {
  const providerLabel = getProviderLabel(resolveOrderProvider(order, product));
  const qtyLine = order.qty > 1 ? `📊 Количество: <b>${order.qty} шт.</b>\n` : '';

  const cost = (order.costPrice || product?.costPrice || 0) * (order.qty || 1);
  const profit = Math.max(0, parseFloat((order.price - cost).toFixed(2)));
  const profitStr = profit > 0 ? `\n💵 <b>Ваша чистая прибыль: +${profit.toFixed(2)} USDT</b> 🚀` : '';

  let deliveryStr = '';
  if (order.status === 'pending' && order.notes) {
    deliveryStr = `\n\n❌ <b>Ошибка при выдаче:</b>\n<i>${escapeHtml(String(order.notes))}</i>\n⚠️ Заказ ждёт вашей ручной выдачи!`;
  } else if (order.deliveryData) {
    deliveryStr = `\n\n🔑 <b>Выдано клиенту:</b>\n<code>${escapeHtml(String(order.deliveryData))}</code>\n`;
  }

  const mskTime = new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' });

  const msg =
    `🛒 <b>Новая покупка в магазине!</b>\n\n` +
    `📋 Заказ: <code>#${order._id}</code>\n` +
    `👤 Покупатель: <b>${h(user.firstName)}</b> (@${h(user.username || 'нет')}) | <code>${h(user.telegramId)}</code>\n` +
    `📦 Товар: ${product?.icon || '📦'} <b>${h(product?.name, 'Товар')}</b>\n` +
    qtyLine +
    `🧩 Источник: <b>${h(providerLabel)}</b>\n` +
    `💰 Оплачено клиентом: <b>${order.price} USDT</b> (~${toRub(order.price)} ₽)\n` +
    `💸 Себестоимость: ${cost.toFixed(2)} USDT` +
    profitStr +
    deliveryStr +
    `\n📅 Дата (МСК): ${mskTime}`;

  const adminButtons = [];
  if (user?.username) {
    adminButtons.push([{ text: `✉️ Написать @${user.username}`, url: `https://t.me/${user.username}` }]);
  }

  await sendToAdmins(msg, adminButtons.length ? { reply_markup: { inline_keyboard: adminButtons } } : {});
};

// Токен получен - уведомление администраторам
const notifyAdminTokenReceived = async (order, user, product) => {
  const digestLine = `@${user.username || user.telegramId} - ${product?.name || 'Товар'} (заказ ${String(order._id).slice(-6)})`;
  if (digest.queue('TOKEN_RECEIVED', digestLine)) return;

  const msg =
    `🔑 <b>Получен токен для активации!</b>\n\n` +
    `📋 ID: <code>${order._id}</code>\n` +
    `👤 Пользователь: ${h(user.firstName)} (@${h(user.username || 'нет')}) | <code>${h(user.telegramId)}</code>\n` +
    `📦 Товар: ${product?.icon || '📦'} ${h(product?.name, 'Товар')}\n` +
    `💰 Сумма: ${order.price} USDT\n\n` +
    `✅ Зайдите в <b>/admin → 📋 Заказы</b> для подтверждения`;

  await sendToAdmins(msg);
};

// Запрос на пополнение - уведомление администраторам
const notifyAdminTopupRequest = async (request, user, method = 'unknown', network = null, amounts = null) => {
  const methodLabels = {
    card:    '🏦 Карта Idbank (Т-Банк / Сбербанк)',
    bybit:   '📊 Bybit (USDT)',
    unknown: '❓ Неизвестно',
  };

  const networkLabels = {
    trc20: '🔴 TRC-20 (Tron)',
    bep20: '🟡 BEP-20 (BSC)',
  };

  // Дайджест: сворачиваем «обычные» pending-заявки в сводку. Подтверждённые
  // (status=confirmed) уходят сразу - это деньги уже на балансе, админу важно
  // увидеть их в реальном времени.
  if (request?.status === 'pending') {
    const amountStr = amounts
      ? `${amounts.amountUSDT.toFixed(2)} USDT (~${amounts.amountRUB.toFixed(0)} ₽)`
      : (request.amount ? `${request.amount.toFixed(2)} USDT` : '? USDT');
    const digestLine = `@${user.username || user.telegramId} - ${amountStr} · ${methodLabels[method] || method}` +
      (network ? ` · ${networkLabels[network] || network}` : '');
    if (digest.queue('NEW_TOPUP', digestLine)) return;
  }

  // Строка с суммой
  let amountLine = '';
  if (amounts) {
    const isCard = method === 'card';
    if (isCard) {
      // Для карты основная сумма в рублях
      amountLine =
        `💵 <b>Сумма:</b> ${amounts.amountRUB.toFixed(0)} ₽ (= ${amounts.amountUSDT.toFixed(2)} USDT)\n` +
        `💱 <b>Курс:</b> 1 USDT = ${amounts.rate.toFixed(2)} ₽ <i>(open.er-api.com)</i>\n`;
    } else {
      // Для Bybit основная сумма в USDT
      amountLine =
        `💵 <b>Сумма:</b> ${amounts.amountUSDT.toFixed(2)} USDT (~${amounts.amountRUB.toFixed(0)} ₽)\n` +
        `💱 <b>Курс:</b> 1 USDT = ${amounts.rate.toFixed(2)} ₽ <i>(open.er-api.com)</i>\n`;
    }
  }

  const statusText = request.status === 'confirmed' 
    ? `✅ <b>Бот уже пополнил баланс по TXID автоматически.</b>`
    : `✅ Зайдите в <b>/admin → 💳 Платежи</b> для подтверждения`;

  const msg =
    `💳 <b>Новая заявка на пополнение!</b>\n\n` +
    `👤 <b>Пользователь:</b> ${h(user.firstName)} (@${h(user.username || 'нет')})\n` +
    `🆔 <b>ID:</b> <code>${h(user.telegramId)}</code>\n` +
    `💳 <b>Способ:</b> ${h(methodLabels[method] || method)}\n` +
    (network ? `🌐 <b>Сеть:</b> ${h(networkLabels[network] || network)}\n` : '') +
    amountLine +
    `📅 <b>Дата:</b> ${new Date().toLocaleString('ru-RU')}\n\n` +
    statusText;

  const adminTopupButtons = [];
  if (user?.username) {
    adminTopupButtons.push([{ text: `✉️ Написать @${user.username}`, url: `https://t.me/${user.username}` }]);
  }

  await sendToAdmins(msg, adminTopupButtons.length ? { reply_markup: { inline_keyboard: adminTopupButtons } } : {});

  // Если есть скриншот или base64-чек - шлём фото отдельно
  if (request.receiptDataUrl && botInstance) {
    const proofCaption =
      `📎 Чек от ${user.firstName || 'Пользователь'} (@${user.username || user.telegramId || 'нет'})\n` +
      `Метод: ${methodLabels[method] || method}` +
      (network ? ` · ${networkLabels[network] || network}` : '') +
      (amounts ? `\n💵 ${amounts.amountUSDT.toFixed(2)} USDT (~${amounts.amountRUB.toFixed(0)} ₽)` : '');

    try {
      const match = String(request.receiptDataUrl).match(/^data:image\/(?:png|jpeg|jpg|webp);base64,(.+)$/i);
      const base64Data = match ? match[1] : null;
      if (base64Data) {
        const buf = Buffer.from(base64Data, 'base64');
        for (const adminId of ADMIN_IDS) {
          botInstance.telegram.sendPhoto(adminId, { source: buf }, {
            caption: proofCaption,
          }).catch((err) => {
            logger.warn(`Не удалось отправить фото чека админу ${adminId}: ${err.message}`);
          });
        }
      }
    } catch (err) {
      logger.warn(`Ошибка декодирования receiptDataUrl: ${err.message}`);
    }
  } else if (request.proofFileId && botInstance) {
    const proofCaption =
      `📎 Чек от ${user.firstName} (@${user.username || user.telegramId})\n` +
      `Метод: ${methodLabels[method] || method}` +
      (network ? ` · ${networkLabels[network] || network}` : '') +
      (amounts ? `\n💵 ${amounts.amountUSDT.toFixed(2)} USDT (~${amounts.amountRUB.toFixed(0)} ₽)` : '');

    for (const adminId of ADMIN_IDS) {
      try {
        await botInstance.telegram.sendPhoto(adminId, request.proofFileId, {
          caption: proofCaption,
        });
      } catch (err) {
        logger.warn(`Не удалось отправить фото чека админу ${adminId}: ${err.message}`);
      }
    }
  }
};

// Заказ выполнен - уведомление пользователю
const notifyUserOrderCompleted = async (user, order, product, result) => {
  const userId = user?._id || order?.userId;
  if (userId) {
    try {
      const webNotificationService = require('./webNotification.service');
      webNotificationService.notifyUserWeb(userId, {
        title: 'Заказ выполнен',
        message: `Заказ #${order._id} (${product?.name || 'Товар'}) успешно выполнен`,
        type: 'system',
        linkUrl: '/orders',
        linkLabel: 'Мои заказы',
      }).catch(() => {});
    } catch (_) {}
  }

  const productId = product?._id || order.productId;
  const lang = user?.language || 'ru';
  const msg = i18n.translate(lang, 'order_completed', {
    name: h(product?.name, 'Товар'),
    orderId: order._id,
    result: h(result || 'Активация выполнена успешно!')
  });

  const kbRows = [];
  if (has2FASecret(order) || has2FASecret(result)) {
    kbRows.push([Markup.button.callback(get2FAButtonLabel(lang), `profile:order:2fa:${order._id}`)]);
  }
  kbRows.push([Markup.button.callback(i18n.translate(lang, 'btn_buy') + ' 🔄', `shop:product:${productId}`)]);
  kbRows.push([Markup.button.callback(i18n.translate(lang, 'btn_back'), 'menu:main')]);

  const keyboard = Markup.inlineKeyboard(kbRows);

  await sendToUser(user.telegramId, msg, keyboard);
};

// Заказ отменён - уведомление пользователю
const notifyUserOrderCancelled = async (user, order, product, reason) => {
  const lang = user?.language || 'ru';
  const msg = i18n.translate(lang, 'order_cancelled', {
    name: h(product?.name, 'Товар'),
    orderId: order._id,
    reason: h(reason || 'не указана'),
    price: order.price
  });

  await sendToUser(user.telegramId, msg);
};

// Баланс пополнен - уведомление пользователю
const notifyUserTopupConfirmed = async (user, amount) => {
  const fmt = parseFloat(amount).toFixed(2);
  if (user?._id) {
    try {
      const webNotificationService = require('./webNotification.service');
      webNotificationService.notifyUserWeb(user._id, {
        title: 'Пополнение баланса',
        message: `Баланс успешно пополнен на $${fmt} (текущий баланс: $${user.balance.toFixed(2)})`,
        type: 'system',
        linkUrl: '/topup',
        linkLabel: 'Кошелёк',
      }).catch(() => {});
    } catch (_) {}
  }

  const lang = user?.language || 'ru';
  const msg = i18n.translate(lang, 'topup_confirmed', {
    amount: fmt,
    amountRub: toRub(amount),
    balance: user.balance.toFixed(2)
  });

  await sendToUser(user.telegramId, msg);
};

// Заявка на пополнение отклонена
const notifyUserTopupRejected = async (user, amount, reason) => {
  if (user?._id) {
    try {
      const webNotificationService = require('./webNotification.service');
      webNotificationService.notifyUserWeb(user._id, {
        title: 'Пополнение отклонено',
        message: `Заявка на пополнение отклонена${reason ? `. Причина: ${reason}` : ''}`,
        type: 'system',
        linkUrl: '/topup',
        linkLabel: 'Кошелёк',
      }).catch(() => {});
    } catch (_) {}
  }

  const lang = user?.language || 'ru';
  const msg = i18n.translate(lang, 'topup_rejected', {
    reason: h(reason || 'не указана')
  });

  await sendToUser(user.telegramId, msg);
};

// Предупреждение об окончании ключей
const notifyAdminLowStock = async (product, remaining) => {
  const providerLabel = getProviderLabel(resolveProductProvider(product));
  const digestLine = `${product?.name || 'Товар'} - осталось ${remaining} шт.`;
  if (digest.queue('LOW_STOCK', digestLine)) return;

  const msg =
    `⚠️ <b>Заканчиваются ключи!</b>\n\n` +
    `📦 Товар: ${product?.icon || '📦'} ${h(product?.name, 'Товар')}\n` +
    `🧩 Поставщик: ${h(providerLabel)}\n` +
    `🔑 Осталось: ${remaining} шт.\n\n` +
    `Добавьте ключи в /admin → 🔑 Ключи`;

  await sendToAdmins(msg);
};

// ─── Сегментация пользователей (№16) ─────────────────────────────────────────
/**
 * Строит MongoDB-фильтр для выбранного сегмента пользователей.
 * Возвращает объект query + описание для админского UI.
 */
const buildSegmentQuery = async (segment) => {
  const base = { isBanned: false };

  if (segment === 'all' || !segment) {
    return { query: base, label: 'Все активные' };
  }

  if (segment === 'vip') {
    return { query: { ...base, totalSpent: { $gte: 50 } }, label: 'VIP (потратили 50+ USDT)' };
  }

  if (segment === 'new') {
    const sevenDaysAgo = new Date(Date.now() - 7 * 24 * 60 * 60 * 1000);
    return {
      query: { ...base, createdAt: { $gte: sevenDaysAgo } },
      label: 'Новички (зарегистрированы < 7 дней)',
    };
  }

  if (segment === 'no_purchases') {
    return {
      query: { ...base, totalSpent: 0 },
      label: 'Ещё не покупали (totalSpent = 0)',
    };
  }

  if (segment === 'active' || segment === 'inactive') {
    // Нужен список userId с completed-заказами за последние 30 дней.
    const Order = require('../models/Order');
    const thirtyDaysAgo = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
    const activeUserIds = await Order.distinct('userId', {
      status: 'completed',
      confirmedAt: { $gte: thirtyDaysAgo },
    });

    if (segment === 'active') {
      return {
        query: { ...base, _id: { $in: activeUserIds } },
        label: 'Активные (покупали за 30 дней)',
      };
    }
    // inactive: были покупки когда-то, но не за 30 дней
    return {
      query: { ...base, totalSpent: { $gt: 0 }, _id: { $nin: activeUserIds } },
      label: 'Уснувшие (покупали, но не за 30 дней)',
    };
  }

  return { query: base, label: 'Все активные' };
};

/**
 * Возвращает количество пользователей в сегменте (для preview перед отправкой).
 */
const countSegment = async (segment) => {
  const { query } = await buildSegmentQuery(segment);
  return User.countDocuments(query);
};

const SEGMENTS = [
  { key: 'all',          icon: '👥' },
  { key: 'vip',          icon: '💎' },
  { key: 'active',       icon: '🔥' },
  { key: 'inactive',     icon: '😴' },
  { key: 'new',          icon: '🌱' },
  { key: 'no_purchases', icon: '🆕' },
];

/**
 * Формирует текст и клавиатуру для рассылки товара с учётом Flash Sale и мультиязычности
 */
const buildProductBroadcastMessage = (product, stock, lang = 'ru') => {
  const now = Date.now();
  const isFlashSale = Boolean(
    product.flashSale?.enabled &&
    product.flashSale.expiresAt &&
    new Date(product.flashSale.expiresAt).getTime() > now &&
    product.flashSale.discountPercent > 0
  );

  const productName = (lang === 'en' && product.nameEn) ? product.nameEn : product.name;
  const productDesc = (lang === 'en' && product.descriptionEn) ? product.descriptionEn : (product.description || '');

  // Stock line
  let stockLine = '';
  if (stock === '∞' || stock === null || product.manualStock === -1) {
    stockLine = `\n${i18n.translate(lang, 'broadcast_stock_unlimited')}`;
  } else if (Number(stock) > 0) {
    stockLine = `\n${i18n.translate(lang, 'broadcast_stock_count', { count: stock })}`;
  } else if (stock === 0 || stock === '0') {
    stockLine = `\n${i18n.translate(lang, 'broadcast_stock_soon')}`;
  }

  // Warranty line
  let warrantyLine = '';
  if (product.warrantyDays) {
    if (product.warrantyDays < 1) {
      const hours = Math.round(product.warrantyDays * 24);
      warrantyLine = lang === 'en'
        ? `\n🛡 <b>Warranty:</b> ${hours} hours`
        : `\n🛡 <b>Гарантия:</b> ${hours} ч.`;
    } else {
      warrantyLine = lang === 'en'
        ? `\n🛡 <b>Warranty:</b> ${product.warrantyDays} days`
        : `\n🛡 <b>Гарантия:</b> ${product.warrantyDays} дн.`;
    }
  }

  // Description block (expandable in Telegram)
  let descriptionBlock = '';
  if (productDesc && productDesc.trim()) {
    const cleanDesc = h(productDesc.trim());
    descriptionBlock = `<blockquote expandable>📝 <b>${lang === 'en' ? 'Description' : 'Описание'}:</b>\n${cleanDesc}</blockquote>\n\n`;
  }

  let text = '';
  let buyBtnText = '';

  if (isFlashSale) {
    const discountPercent = product.flashSale.discountPercent;
    const origPrice = Number(product.price).toFixed(2);
    const salePrice = Math.max(0.01, product.price * (1 - discountPercent / 100)).toFixed(2);
    const salePriceRub = toRub(salePrice);

    const diffMs = Math.max(0, new Date(product.flashSale.expiresAt).getTime() - now);
    const totalSecs = Math.floor(diffMs / 1000);
    const hours = Math.floor(totalSecs / 3600);
    const mins = Math.floor((totalSecs % 3600) / 60);
    const timeLeft = hours > 0 ? `${hours}ч ${mins}м` : `${mins}м`;

    text = i18n.translate(lang, 'broadcast_flash_sale', {
      icon: h(product.icon || '📦'),
      name: h(productName),
      discountPercent,
      price: origPrice,
      salePrice,
      salePriceRub,
      timeLeft,
      stockLine,
      warrantyLine,
      descriptionBlock,
    });

    buyBtnText = i18n.translate(lang, 'broadcast_btn_buy_flash', { price: salePrice });
  } else {
    const price = Number(product.price).toFixed(2);
    const priceRub = toRub(price);

    text = i18n.translate(lang, 'broadcast_new_product', {
      icon: h(product.icon || '📦'),
      name: h(productName),
      price,
      priceRub,
      stockLine,
      warrantyLine,
      descriptionBlock,
    });

    buyBtnText = i18n.translate(lang, 'broadcast_btn_buy', { price });
  }

  const keyboard = {
    inline_keyboard: [
      [{ text: buyBtnText, callback_data: `shop:product:${product._id}` }],
      [{ text: i18n.translate(lang, 'broadcast_btn_catalog'), callback_data: 'menu:shop' }],
    ],
  };

  return { text, keyboard };
};

// ─── Тестовая отправка рассылки администратору ──────────────────────────────
const sendTestBroadcast = async (adminTelegramId, product, stock) => {
  if (!botInstance || !adminTelegramId) return false;
  const adminUser = await User.findOne({ telegramId: adminTelegramId }).select('language').lean();
  const lang = adminUser?.language || 'ru';
  const { text, keyboard } = buildProductBroadcastMessage(product, stock, lang);

  const testHeader = lang === 'en'
    ? '<b>[🧪 TEST BROADCAST PREVIEW]</b>\n\n'
    : '<b>[🧪 ТЕСТОВЫЙ ПРЕДПРОСМОТР РАССЫЛКИ]</b>\n\n';

  await botInstance.telegram.sendMessage(adminTelegramId, testHeader + text, {
    parse_mode: 'HTML',
    reply_markup: keyboard,
  });
  return true;
};

// ─── Рассылка нового товара пользователям (опционально - сегменту) ───────────
const broadcastNewProduct = async (product, stock, segment = 'all', options = {}) => {
  if (!options?.testSelf && product) {
    try {
      const webNotificationService = require('./webNotification.service');
      const catId = product?.categoryId?._id || product?.categoryId || '';
      const linkUrl = catId ? `/?category=${catId}` : '/';
      const isFlash = Boolean(
        product?.flashSale?.enabled &&
        (!product.flashSale.expiresAt || new Date(product.flashSale.expiresAt) > new Date())
      );
      const notifType = isFlash ? 'flash_sale' : 'promo';
      const target = ['buyers', 'vip', 'active', 'inactive'].includes(segment) ? 'buyers' : 'all';

      webNotificationService.createWebNotification({
        title: isFlash ? `🔥 Flash Sale: ${product.name}` : `🎉 Новый товар: ${product.name}`,
        message: `${product.icon || '📦'} ${product.name}\nЦена: $${(Number(product.price) || 0).toFixed(2)}${stock > 0 ? ` · В наличии: ${stock} шт.` : ''}`,
        type: notifType,
        target,
        channel: 'both',
        linkUrl,
        linkLabel: 'В каталог',
      }).catch((e) => logger.warn(`[WebNotification] Error duplicating broadcast: ${e.message}`));
    } catch (_) {}
  }

  if (!botInstance) return { sent: 0, failed: 0, blocked: 0, total: 0 };

  const { query } = await buildSegmentQuery(segment);
  const cursor = User.find(query)
    .select('telegramId language')
    .lean()
    .cursor();

  const signal = options?.signal || activeBroadcast?.abortController?.signal || null;

  const result = await runBroadcastQueue({
    items: cursor,
    signal,
    sendFn: async (user) => {
      const lang = user.language || 'ru';
      const { text, keyboard } = buildProductBroadcastMessage(product, stock, lang);

      await botInstance.telegram.sendMessage(user.telegramId, text, {
        parse_mode: 'HTML',
        reply_markup: keyboard,
      });
    },
    delayMs: 35,
  });

  return {
    sent: result.sent,
    failed: result.failed,
    blocked: result.blocked,
    total: result.total,
    aborted: result.aborted,
  };
};

// ─── Уведомление продавцу о новом заказе ─────────────────────────────────────
const notifySellerNewOrder = async (seller, order, product, buyer) => {
  if (!botInstance || !seller?.telegramId) return;

  const sellerUser = await User.findOne({ telegramId: seller.telegramId }).select('language').lean();
  const sellerLang = sellerUser?.language || 'ru';

  const buyerTag = buyer?.username ? `@${h(buyer.username)}` : `ID ${h(buyer?.telegramId)}`;

  const productName = order.qty > 1 ? `${h(product?.name, 'Товар')} (x${order.qty})` : h(product?.name, 'Товар');

  let msg = i18n.translate(sellerLang, 'seller_new_order_title', {
    icon: h(product?.icon || '📦'),
    productName: productName,
    orderId: order._id,
    buyerTag,
    payout: order.sellerPayout.toFixed(2)
  });

  const keyboard = {};
  if (order.status !== 'completed') {
    keyboard.reply_markup = {
      inline_keyboard: [
        [{ text: i18n.translate(sellerLang, 'seller_new_order_btn_complete'), callback_data: `seller:order:complete:${order._id}` }],
      ],
    };
  } else {
    msg += `\n\n<i>${sellerLang === 'en' ? '✅ Product issued automatically.' : '✅ Товар выдан автоматически.'}</i>`;
  }

  try {
    await botInstance.telegram.sendMessage(seller.telegramId, msg, {
      parse_mode: 'HTML',
      ...keyboard,
    });
  } catch (err) {
    logger.warn(`❌ Не удалось уведомить продавца ${seller.telegramId}: ${err.message}`);
  }
};

// ─── Уведомление продавцу о результате заявки на вывод ───────────────────────
const notifySellerWithdrawalResult = async (seller, withdrawal, result) => {
  if (!botInstance || !seller?.telegramId) return;

  const NETWORK_LABELS = { trc20: 'TRC-20 (Tron)', bep20: 'BEP-20 (BSC)' };
  const networkLabel = NETWORK_LABELS[withdrawal.network] || withdrawal.network;
  
  const sellerUser = await User.findOne({ telegramId: seller.telegramId }).select('language').lean();
  const lang = sellerUser?.language || 'ru';

  let msg;
  if (result === 'confirmed') {
    msg = i18n.translate(lang, 'seller_withdrawal_confirmed', {
      amount: withdrawal.amount.toFixed(2),
      network: networkLabel,
      wallet: h(withdrawal.walletAddress)
    });
  } else {
    msg = i18n.translate(lang, 'seller_withdrawal_rejected', {
      amount: withdrawal.amount.toFixed(2)
    });
  }

  try {
    await botInstance.telegram.sendMessage(seller.telegramId, msg, { parse_mode: 'HTML' });
  } catch (err) {
    logger.warn(`❌ Не удалось уведомить продавца ${seller.telegramId}: ${err.message}`);
  }
};

// ─── Уведомление всех администраторов о заявке продавца на вывод ─────────────
const notifyAdminSellerWithdrawal = async (seller, withdrawal) => {
  if (!botInstance) return;

  const NETWORK_LABELS = { trc20: '🔴 TRC-20 (Tron)', bep20: '🟡 BEP-20 (BSC)' };
  const networkLabel = NETWORK_LABELS[withdrawal.network] || withdrawal.network;

  const msg =
    `💸 <b>Запрос на вывод от продавца!</b>\n\n` +
    `👤 Продавец: @${h(seller?.username || '?')}\n` +
    `💰 Сумма: <b>${withdrawal.amount.toFixed(2)} USDT</b>\n` +
    `🌐 Сеть: ${networkLabel}\n` +
    `💳 Кошелёк:\n<code>${h(withdrawal.walletAddress)}</code>\n` +
    `📅 Дата: ${new Date().toLocaleString('ru-RU')}\n\n` +
    `✅ Зайдите в <b>/admin → 💸 Продавцы</b> для подтверждения`;

  await sendToAdmins(msg);
};

const notifyWaitlist = async (product) => {
  const Waitlist = require('../models/Waitlist');
  if (!botInstance) return;

  // .lean() + проекция: нужен только telegramId подписчиков
  const usersWaiting = await Waitlist.find({ productId: product._id })
    .populate('userId', 'telegramId')
    .lean();
  if (!usersWaiting.length) return;

  const validRecipients = usersWaiting.filter((w) => w.userId && w.userId.telegramId);

  await runBroadcastQueue({
    items: validRecipients,
    sendFn: async (wait) => {
      await botInstance.telegram.sendMessage(
        wait.userId.telegramId,
        `🎉 <b>Отличные новости!</b>\n\nТовар ${product.icon || '📦'} <b>${product.name}</b> снова в наличии!\n\nУспейте приобрести, пока не разобрали!`,
        {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: [[{ text: '🛒 Перейти к товару', callback_data: `shop:product:${product._id}` }]],
          },
        }
      );
    },
    delayMs: 35,
  });

  // Автовыдача предзаказов
  await fulfillPreorders(product);

  // Remove them from waitlist since they've been notified
  await Waitlist.deleteMany({ productId: product._id });
};

const fulfillPreorders = async (product) => {
  if (!product) return;

  const Order = require('../models/Order');
  const Key = require('../models/Key');
  const { buildKeyQueryForProduct } = require('./provider.service');
  const { formatDigitalItem, escapeHtml } = require('../bot/utils/ui');

  const pendingPreorders = await Order.find({
    productId: product._id,
    status: 'preorder_pending',
  }).sort({ createdAt: 1 }).populate('userId');

  if (!pendingPreorders.length) return;

  for (const preorder of pendingPreorders) {
    if (!preorder.userId) continue;

    if (product.type === 'manual') {
      const orderQty = preorder.qty || 1;

      // [SEC-CAT-01] Atomically claim preorder FIRST before decrementing manualStock
      const claimedPreorder = await Order.findOneAndUpdate(
        { _id: preorder._id, status: 'preorder_pending' },
        { $set: { status: 'pending' } },
        { new: true }
      );
      if (!claimedPreorder) continue;

      if (product.manualStock !== -1) {
        const Product = require('../models/Product');
        const stockRes = await Product.updateOne(
          { _id: product._id, manualStock: { $gte: orderQty } },
          { $inc: { manualStock: -orderQty } }
        );
        if (!stockRes.modifiedCount) {
          // Stock update failed: roll back order status from 'pending' to 'preorder_pending' and break
          await Order.updateOne(
            { _id: preorder._id, status: 'pending' },
            { $set: { status: 'preorder_pending' } }
          ).catch(() => {});
          break;
        }
      }

      const Waitlist = require('../models/Waitlist');
      await Waitlist.findOneAndDelete({ userId: preorder.userId._id, productId: product._id }).catch(() => {});

      if (botInstance?.telegram && preorder.userId.telegramId) {
        try {
          const userLang = preorder.userId.language || 'ru';
          const msgText = userLang === 'en'
            ? `🎉 <b>Your Pre-order #${preorder._id} is now being processed!</b>\n\n` +
              `📦 <b>Product:</b> ${escapeHtml(product.nameEn || product.name)}\n\n` +
              `<i>Operator will deliver the goods shortly!</i>`
            : `🎉 <b>Ваш предзаказ #${preorder._id} передан на выдачу!</b>\n\n` +
              `📦 <b>Товар:</b> ${escapeHtml(product.name)}\n\n` +
              `<i>Оператор скоро передаст вам данные.</i>`;

          await botInstance.telegram.sendMessage(preorder.userId.telegramId, msgText, {
            parse_mode: 'HTML',
            reply_markup: {
              inline_keyboard: [[{ text: '📋 Мои заказы', callback_data: `profile:order:detail:${preorder._id}` }]],
            },
          });
        } catch (e) {
          logger.warn(`❌ Не удалось отправить уведомление о ручном предзаказе: ${e.message}`);
        }
      }
      await new Promise((r) => setTimeout(r, 40));
      continue;
    }

    // [SEC-DROP-07] Dropshipping pre-orders auto-purchase
    if (isSupplierProvider(product.provider) || product.provider === 'jaha') {
      const supplierManager = require('./supplierManager.service');

      const claimedPreorder = await Order.findOneAndUpdate(
        { _id: preorder._id, status: 'preorder_pending' },
        { $set: { status: 'activating' } },
        { new: true }
      );
      if (!claimedPreorder) continue;

      const Waitlist = require('../models/Waitlist');
      await Waitlist.findOneAndDelete({ userId: preorder.userId._id, productId: product._id }).catch(() => {});

      const orderQty = preorder.qty || 1;
      const idempotencyKey = preorder.supplierIdempotencyKey || `ord-${preorder._id}`;

      let suppRes;
      try {
        suppRes = await supplierManager.fulfillSupplierOrder(
          product,
          orderQty,
          preorder.userId,
          { orderId: preorder._id, idempotencyKey }
        );
      } catch (err) {
        suppRes = { success: false, error: err.message };
      }

      if (suppRes && suppRes.success && suppRes.deliveryData) {
        await Order.updateOne(
          { _id: preorder._id },
          {
            $set: {
              status: 'completed',
              confirmedAt: new Date(),
              deliveryData: String(suppRes.deliveryData),
              supplierOrderId: String(suppRes.orderNumber || suppRes.orderId || ''),
              activationResult: 'Автовыдача через API поставщика (предзаказ) ⚡',
            },
          }
        );

        if (preorder.userId?._id) {
          const { grantReferralBonusForFirstCompletedOrder } = require('./referral.service');
          await grantReferralBonusForFirstCompletedOrder(preorder.userId._id).catch(() => {});
        }

        if (botInstance?.telegram && preorder.userId.telegramId) {
          try {
            const userLang = preorder.userId.language || 'ru';
            const formattedItem = formatDigitalItem(suppRes.deliveryData, userLang);
            const msgText = userLang === 'en'
              ? `🎉 <b>Your Pre-order #${preorder._id} has been fulfilled!</b>\n\n` +
                `📦 <b>Product:</b> ${escapeHtml(product.nameEn || product.name)}\n\n` +
                `🔑 <b>Your access data:</b>\n${formattedItem}\n\n` +
                `<i>Thank you for your order!</i>`
              : `🎉 <b>Ваш предзаказ #${preorder._id} выполнен!</b>\n\n` +
                `📦 <b>Товар:</b> ${escapeHtml(product.name)}\n\n` +
                `🔑 <b>Ваши данные для доступа:</b>\n${formattedItem}\n\n` +
                `<i>Спасибо за заказ!</i>`;

            const inlineKeyboard = [];
            if (has2FASecret(suppRes.deliveryData)) {
              inlineKeyboard.push([{ text: get2FAButtonLabel(userLang), callback_data: `profile:order:2fa:${preorder._id}` }]);
            }
            inlineKeyboard.push([{ text: '📋 Мои заказы', callback_data: `profile:order:detail:${preorder._id}` }]);

            await botInstance.telegram.sendMessage(preorder.userId.telegramId, msgText, {
              parse_mode: 'HTML',
              reply_markup: {
                inline_keyboard: inlineKeyboard,
              },
            });
          } catch (e) {
            logger.warn(`❌ Не удалось отправить предзаказанный товар пользователю: ${e.message}`);
          }
        }
      } else if (suppRes && suppRes.success) {
        await Order.updateOne(
          { _id: preorder._id },
          {
            $set: {
              status: 'activating',
              supplierOrderId: String(suppRes.orderNumber || suppRes.orderId || ''),
              notes: 'Предзаказ принят поставщиком, ожидается выдача товара',
            },
          }
        );
      } else {
        const isTransient = isTransientSupplierError(suppRes?.error);
        await Order.updateOne(
          { _id: preorder._id },
          {
            $set: {
              status: isTransient ? 'retry' : 'pending',
              nextRetryAt: isTransient ? new Date(Date.now() + 60 * 1000) : null,
              retryCount: 0,
              notes: `Ошибка API поставщика при предзаказе: ${suppRes?.error || 'неизвестно'}`,
            },
          }
        );
      }

      await new Promise((r) => setTimeout(r, 40));
      continue;
    }

    // Атомарный захват свободного ключа (isUsed:false в фильтре) - как при
    // обычной покупке. И ВАЖНО: поле называется usedByOrder, а не orderId -
    // раньше присвоение key.orderId молча отбрасывалось Mongoose (strict mode),
    // ключ оставался без привязки к заказу и мог быть продан повторно при откатах.
    const key = await Key.findOneAndUpdate(
      buildKeyQueryForProduct(product, { isUsed: false }),
      { $set: { isUsed: true, usedAt: new Date(), usedByOrder: preorder._id } },
      { new: true }
    );

    if (!key) {
      break;
    }

    // Атомарный захват предзаказа: если он параллельно отменён пользователем
    // (деньги возвращены) - НЕ выдаём товар, освобождаем ключ обратно.
    const claimedPreorder = await Order.findOneAndUpdate(
      { _id: preorder._id, status: 'preorder_pending' },
      { $set: { status: 'completed', keyId: key._id, deliveryData: key.value, confirmedAt: new Date() } },
      { new: true }
    );
    if (!claimedPreorder) {
      await Key.updateOne(
        { _id: key._id },
        { $set: { isUsed: false, usedAt: null, usedByOrder: null } }
      ).catch(() => {});
      continue;
    }

    const Waitlist = require('../models/Waitlist');
    await Waitlist.findOneAndDelete({ userId: preorder.userId._id, productId: product._id }).catch(() => {});

    try {
      const userLang = preorder.userId.language || 'ru';
      const formattedItem = formatDigitalItem(key.value, userLang);
      const msgText = userLang === 'en'
        ? `🎉 <b>Your Pre-order #${preorder._id} has been fulfilled!</b>\n\n` +
          `📦 <b>Product:</b> ${escapeHtml(product.nameEn || product.name)}\n\n` +
          `🔑 <b>Your access data:</b>\n${formattedItem}\n\n` +
          `<i>Thank you for your order!</i>`
        : `🎉 <b>Ваш предзаказ #${preorder._id} выполнен!</b>\n\n` +
          `📦 <b>Товар:</b> ${escapeHtml(product.name)}\n\n` +
          `🔑 <b>Ваши данные для доступа:</b>\n${formattedItem}\n\n` +
          `<i>Спасибо за заказ!</i>`;

      const inlineKeyboard = [];
      if (has2FASecret(key.value)) {
        inlineKeyboard.push([{ text: get2FAButtonLabel(userLang), callback_data: `profile:order:2fa:${preorder._id}` }]);
      }
      // Роут ожидает profile:order:detail:<id> - без ":detail" кнопка мёртвая
      inlineKeyboard.push([{ text: '📋 Мои заказы', callback_data: `profile:order:detail:${preorder._id}` }]);

      if (botInstance?.telegram && preorder.userId.telegramId) {
        await botInstance.telegram.sendMessage(preorder.userId.telegramId, msgText, {
          parse_mode: 'HTML',
          reply_markup: {
            inline_keyboard: inlineKeyboard,
          },
        });
      }
    } catch (e) {
      logger.warn(`❌ Не удалось отправить предзаказанный товар пользователю ${preorder.userId.telegramId}: ${e.message}`);
    }
    // Троттлинг между выдачами предзаказов (защита от лимита Telegram при
    // массовом пополнении склада)
    await new Promise((r) => setTimeout(r, 40));
  }
};

const sendMediaToAdmins = async (mediaType, mediaId, caption, extra = {}) => {
  if (!botInstance) return;
  const opts = { parse_mode: 'HTML', caption, ...extra };
  for (const adminId of ADMIN_IDS) {
    try {
      if (mediaType === 'photo') {
        await botInstance.telegram.sendPhoto(adminId, mediaId, opts);
      } else if (mediaType === 'video') {
        await botInstance.telegram.sendVideo(adminId, mediaId, opts);
      } else if (mediaType === 'document') {
        await botInstance.telegram.sendDocument(adminId, mediaId, opts);
      } else {
        await botInstance.telegram.sendMessage(adminId, caption, opts);
      }
    } catch (err) {
      logger.warn(`❌ Не удалось отправить медиа админу ${adminId}: ${err.message}`);
    }
  }
};

const notifyWarrantyClaim = async (order, user, product, reason, mediaId = null, mediaType = null) => {
  if (!botInstance) return;

  const buyerUsername = user.username ? `@${escapeHtml(user.username)}` : escapeHtml(user.firstName);
  const text =
    `🛡 <b>Заявка на замену по гарантии!</b>\n\n` +
    `📦 <b>Товар:</b> ${escapeHtml(product?.icon || '📦')} ${escapeHtml(product?.name || 'Товар')}\n` +
    `👤 <b>Покупатель:</b> ${buyerUsername} (ID: <code>${user.telegramId}</code>)\n` +
    `📋 <b>Заказ:</b> <code>${order._id}</code>\n\n` +
    `💬 <b>Описание проблемы:</b>\n<i>${escapeHtml(reason)}</i>`;

  const keyboard = Markup.inlineKeyboard([
    [Markup.button.callback('🔍 Посмотреть в админке', `admin:warranty:view:${order._id}`)],
    [Markup.button.callback('✅ Одобрить (Автовыдача)', `admin:warranty:approve:${order._id}`)],
    [Markup.button.callback('❌ Отклонить', `admin:warranty:reject:${order._id}`)],
  ]);

  if (mediaId && mediaType) {
    await sendMediaToAdmins(mediaType, mediaId, text, keyboard);
  } else {
    await sendToAdmins(text, keyboard);
  }

  if (product?.sellerId) {
    const Seller = require('../models/Seller');
    const seller = await Seller.findById(product.sellerId);
    if (seller && seller.telegramId) {
      const opts = { parse_mode: 'HTML', caption: text, ...keyboard };
      try {
        if (mediaType === 'photo') {
          await botInstance.telegram.sendPhoto(seller.telegramId, mediaId, opts);
        } else if (mediaType === 'video') {
          await botInstance.telegram.sendVideo(seller.telegramId, mediaId, opts);
        } else if (mediaType === 'document') {
          await botInstance.telegram.sendDocument(seller.telegramId, mediaId, opts);
        } else {
          await sendToUser(seller.telegramId, text, keyboard);
        }
      } catch (_) {}
    }
  }
};

// ─── Уведомления синхронизации внешних поставщиков ──────────────────────────
/**
 * Сводный отчёт администраторам о результатах синхронизации поставщика
 */
const notifyAdminSyncReport = async (supplier, stats = {}) => {
  if (!botInstance) return;

  const restocked = stats.restocked || [];
  const newlyImported = stats.newlyImported || [];
  const outOfStock = stats.outOfStock || [];

  // Если нет пополнений, новинок или закончившихся товаров — НЕ СПАМИМ администратору!
  if (restocked.length === 0 && newlyImported.length === 0 && outOfStock.length === 0) {
    return;
  }

  let text = `🔌 <b>Отчёт синхронизации: ${escapeHtml(supplier.title)}</b>\n\n`;

  if (restocked.length > 0) {
    text += `🆙 <b>Пополнились товары (${restocked.length} шт.):</b>\n`;
    const slice = restocked.slice(0, 10);
    slice.forEach((it) => {
      const icon = it.product?.icon || '📦';
      const name = escapeHtml(it.product?.name || 'Товар');
      text += ` • ${icon} <b>${name}</b>: ${it.oldStock} ➔ <b>${it.newStock} шт.</b> (+${it.addedStock}) | ${it.price} USDT\n`;
    });
    if (restocked.length > 10) {
      text += ` <i>... и ещё ${restocked.length - 10} поз.</i>\n`;
    }
    text += '\n';
  }

  if (newlyImported.length > 0) {
    text += `🆕 <b>Новые товары добавлены (${newlyImported.length} шт.):</b>\n`;
    const slice = newlyImported.slice(0, 10);
    slice.forEach((it) => {
      const icon = it.product?.icon || '📦';
      const name = escapeHtml(it.product?.name || 'Товар');
      text += ` • ${icon} <b>${name}</b>: ${it.stock} шт. | ${it.price} USDT\n`;
    });
    if (newlyImported.length > 10) {
      text += ` <i>... и ещё ${newlyImported.length - 10} поз.</i>\n`;
    }
    text += '\n';
  }

  if (outOfStock.length > 0) {
    text += `⚠️ <b>Закончились / Нет в наличии (${outOfStock.length} шт.):</b>\n`;
    const slice = outOfStock.slice(0, 10);
    slice.forEach((it) => {
      const name = escapeHtml(it.product?.name || 'Товар');
      text += ` • ❌ ${name} (0 шт.)\n`;
    });
    if (outOfStock.length > 10) {
      text += ` <i>... и ещё ${outOfStock.length - 10} поз.</i>\n`;
    }
    text += '\n';
  }

  text += `💰 Баланс на счёте: <b>${(supplier.cachedBalance || 0).toFixed(2)} USDT</b>\n` +
    `🕒 Время (МСК): ${new Date().toLocaleString('ru-RU', { timeZone: 'Europe/Moscow' })}`;

  await sendToAdmins(text);
};

/**
 * Публикация пополнений и новинок для клиентов (в Telegram-канал и/или рассылка)
 */
const notifyPublicRestockAndNew = async (supplier, { restocked = [], newlyImported = [] } = {}) => {
  if (!botInstance) return;

  const targetChannel = supplier.userNotificationChannel?.trim();
  const doBroadcast = Boolean(supplier.userNotificationBroadcast);

  if (!targetChannel && !doBroadcast) {
    return;
  }

  let botUsername = botInstance.botInfo?.username;
  if (!botUsername) {
    const me = await botInstance.telegram.getMe().catch(() => null);
    botUsername = me?.username || '';
  }

  const posts = [];

  // Пополненные товары: "🆙 Снова в наличии"
  for (const it of restocked) {
    const p = it.product;
    const pId = String(p._id);
    const link = botUsername ? `https://t.me/${botUsername}?start=p_${pId}` : '';
    const icon = p.icon || '📦';
    const name = escapeHtml(p.name);
    const titleLine = link ? `<a href="${link}">${name}</a>` : name;

    const msg =
      `🆙 <b>Снова в наличии</b>\n\n` +
      `${icon} <b>${titleLine}</b>\n\n` +
      `💲 <b>Цена:</b> $${it.price} USDT\n` +
      `📦 <b>В наличии:</b> ${it.newStock}\n` +
      `➕ <b>Добавлено:</b> ${it.addedStock}`;

    const keyboard = link
      ? Markup.inlineKeyboard([[Markup.button.url('🛍 Купить сейчас', link)]])
      : Markup.inlineKeyboard([[Markup.button.callback('🛍 Купить сейчас', `shop:product:${pId}`)]]);

    posts.push({ text: msg, keyboard, product: p });
  }

  // Новые товары: "🆕 Новый товар"
  for (const it of newlyImported) {
    const p = it.product;
    const pId = String(p._id);
    const link = botUsername ? `https://t.me/${botUsername}?start=p_${pId}` : '';
    const icon = p.icon || '📦';
    const name = escapeHtml(p.name);
    const titleLine = link ? `<a href="${link}">${name}</a>` : name;

    const msg =
      `🆕 <b>Новый товар</b>\n\n` +
      `${icon} <b>${titleLine}</b>\n\n` +
      `💲 <b>Цена:</b> $${it.price} USDT\n` +
      `📦 <b>В наличии:</b> ${it.stock}`;

    const keyboard = link
      ? Markup.inlineKeyboard([[Markup.button.url('🛍 Купить сейчас', link)]])
      : Markup.inlineKeyboard([[Markup.button.callback('🛍 Купить сейчас', `shop:product:${pId}`)]]);

    posts.push({ text: msg, keyboard, product: p });
  }

  // 1. Отправка в Telegram-канал
  if (targetChannel && posts.length > 0) {
    for (const post of posts) {
      try {
        await botInstance.telegram.sendMessage(targetChannel, post.text, {
          parse_mode: 'HTML',
          disable_web_page_preview: false,
          ...post.keyboard,
        });
        await new Promise((r) => setTimeout(r, 400)); // Защита от лимитов канала
      } catch (err) {
        logger.warn(`[SupplierNotif] Не удалось отправить пост в канал ${targetChannel}: ${err.message}`);
      }
    }
  }

  // 2. Рассылка клиентам в ЛС (если включена)
  if (doBroadcast && posts.length > 0) {
    for (const post of posts) {
      await runBroadcastQueue({
        items: User.find({ isBanned: false }).select('telegramId language').lean().cursor(),
        sendFn: async (user) => {
          await botInstance.telegram.sendMessage(user.telegramId, post.text, {
            parse_mode: 'HTML',
            ...post.keyboard,
          });
        },
        delayMs: 35,
      }).catch((e) => logger.warn(`[SupplierBroadcast] Ошибка рассылки: ${e.message}`));
    }
  }
};

module.exports = {
  setBot,
  getBotInstance,
  isBroadcastActive,
  acquireBroadcastLock,
  releaseBroadcastLock,
  cancelActiveBroadcast,
  getActiveBroadcastInfo,
  sendToAdmins,
  sendAdminAlertThrottled,
  sendToUser,
  notifyAdminNewOrder,
  notifyAdminTokenReceived,
  notifyAdminTopupRequest,
  notifyUserOrderCompleted,
  notifyUserOrderCancelled,
  notifyUserTopupConfirmed,
  notifyUserTopupRejected,
  notifyAdminLowStock,
  broadcastNewProduct,
  buildProductBroadcastMessage,
  sendTestBroadcast,
  // Seller-система
  notifySellerNewOrder,
  notifySellerWithdrawalResult,
  notifyAdminSellerWithdrawal,
  notifySellerWelcome,
  notifyWaitlist,
  notifyWarrantyClaim,
  fulfillPreorders,
  // Синхронизация поставщиков
  notifyAdminSyncReport,
  notifyPublicRestockAndNew,
  // №16 Сегментация
  buildSegmentQuery,
  countSegment,
  SEGMENTS,
};
