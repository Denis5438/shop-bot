const express = require('express');
const mongoose = require('mongoose');
const crypto = require('crypto');
const BybitInvoice = require('../../models/BybitInvoice');
const TopupRequest = require('../../models/TopupRequest');
const User = require('../../models/User');
const bybitUidService = require('../../services/bybitUidPayment.service');
const plategaService = require('../../services/platega.service');
const currencyService = require('../../services/currency.service');
const blockchainService = require('../../services/blockchain.service');
const settingsCache = require('../../services/settingsCache.service');
const notif = require('../../services/notification.service');
const { PREFIX, decryptSecret } = require('../../services/secretBox.service');
const { authenticateToken } = require('../middlewares/auth.middleware');
const topupScene = require('../../bot/scenes/topup.scene');
const logger = require('../../config/logger');

const router = express.Router();

const resolveSecret = (val) => {
  if (typeof val === 'string' && val.startsWith(PREFIX)) {
    try {
      return decryptSecret(val) || '';
    } catch (_) {
      return '';
    }
  }
  return val || '';
};

// Rate limiter для GET /card/details (максимум 15 запросов в минуту на пользователя)
const cardDetailsLimitMap = new Map();
const CARD_DETAILS_MAX_REQ = 15;
const CARD_DETAILS_WINDOW_MS = 60 * 1000;

const isCardDetailsRateLimited = (userId) => {
  const now = Date.now();
  const key = String(userId);
  let timestamps = cardDetailsLimitMap.get(key) || [];
  timestamps = timestamps.filter((t) => now - t < CARD_DETAILS_WINDOW_MS);
  if (timestamps.length >= CARD_DETAILS_MAX_REQ) {
    cardDetailsLimitMap.set(key, timestamps);
    return true;
  }
  timestamps.push(now);
  cardDetailsLimitMap.set(key, timestamps);
  return false;
};

// Валидация сигнатур файлов (Magic Bytes) - только PNG, JPEG, WEBP
const detectImageMagicBytes = (buf) => {
  if (!Buffer.isBuffer(buf) || buf.length < 4) return null;
  // PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return { mime: 'image/png', ext: 'png' };
  }
  // JPEG: FF D8 FF
  if (buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return { mime: 'image/jpeg', ext: 'jpg' };
  }
  // WEBP: RIFF (bytes 0-3) and WEBP (bytes 8-11: 0x57, 0x45, 0x42, 0x50)
  if (
    buf.length >= 12 &&
    buf[0] === 0x52 &&
    buf[1] === 0x49 &&
    buf[2] === 0x46 &&
    buf[3] === 0x46 &&
    buf[8] === 0x57 &&
    buf[9] === 0x45 &&
    buf[10] === 0x42 &&
    buf[11] === 0x50
  ) {
    return { mime: 'image/webp', ext: 'webp' };
  }
  return null;
};

const checkWebMaintenance = (settings, user) => {
  if (settings?.webMaintenanceMode === true && !['admin', 'superadmin'].includes(user?.role)) {
    return {
      blocked: true,
      status: 503,
      body: {
        success: false,
        error: 'MAINTENANCE_MODE',
        message: 'Сайт находится на техническом обслуживании. Пожалуйста, попробуйте позже.',
      },
    };
  }
  return { blocked: false };
};

// ─── 0. Публичный Webhook для Platega.io (БЕЗ JWT) ────────────────
router.post('/webhook/platega', async (req, res) => {
  try {
    const isValid = await plategaService.verifyWebhookHeaders(req.headers);
    if (!isValid) {
      logger.warn('[Platega Webhook] Неверные заголовки мерчанта');
      return res.status(401).json({ error: 'Unauthorized' });
    }

    const payload = req.body || {};
    logger.info(`[Platega Webhook API] Уведомление: id=${payload.id}, status=${payload.status}, amount=${payload.amount}`);

    const result = await topupScene.handlePlategaWebhook(payload);
    return res.status(200).json(result || { status: 'ok' });
  } catch (err) {
    logger.error(`[Platega Webhook API Error] ${err.message}`);
    return res.status(400).json({ error: err.message });
  }
});

// ─── 1. Доступные способы оплаты (Публичный, только web* настройки) ─
router.get('/methods', async (req, res) => {
  try {
    const settings = await settingsCache.getSettings();
    const plategaConfig = await plategaService.getPlategaConfig({ channel: 'web' });
    const rubRate = currencyService.getRate(settings);

    const cardNumber = resolveSecret(settings?.cardNumber);
    const cardHolder = resolveSecret(settings?.cardHolder);

    const methods = [
      {
        id: 'idbank_card',
        name: 'Банковская карта (IDBank)',
        icon: '💳',
        currency: 'RUB',
        rateRub: rubRate,
        minAmount: 1.0,
        fee: 0,
        speed: '1-10 минут (ручная проверка)',
        description: 'Перевод на карту IDBank в рублях. Ручная сверка чека оператором.',
        enabled: settings?.webCardEnabled !== false && Boolean(cardNumber && cardHolder),
      },
      {
        id: 'bybit_uid',
        name: 'Bybit UID (Внутренний перевод)',
        icon: '📊',
        currency: 'USDT',
        minAmount: 1.0,
        fee: 0,
        speed: 'Автоматически за 20 секунд',
        description: 'Без комиссии сети блокчейна. Перевод по UID внутри Bybit с точностью до 4 знаков.',
        enabled: settings?.webBybitUidEnabled !== false,
      },
      {
        id: 'platega_sbp',
        name: 'СБП (Система быстрых платежей Рубли)',
        icon: '💳',
        currency: 'RUB',
        minAmount: 1.0, // в USDT эквиваленте
        fee: 0,
        speed: 'Мгновенно по QR-коду',
        description: 'Оплата рублями через любое банковское приложение РФ по QR-коду СБП.',
        rateRub: rubRate,
        enabled: settings?.webPlategaEnabled !== false && plategaConfig?.enabled !== false,
      },
      {
        id: 'crypto_usdt_trc20',
        name: 'USDT (TRC-20)',
        icon: '💎',
        currency: 'USDT',
        network: 'TRC-20',
        minAmount: 5.0,
        speed: '1-3 минуты',
        description: 'Прямой перевод на адрес кошелька TRC-20 сети Tron.',
        enabled: settings?.webCryptoTrc20Enabled !== false && Boolean(settings?.bybitTrc20Address || settings?.topupWallet),
      },
      {
        id: 'crypto_usdt_bep20',
        name: 'USDT (BEP-20)',
        icon: '🟡',
        currency: 'USDT',
        network: 'BEP-20',
        minAmount: 5.0,
        speed: '1-2 минуты',
        description: 'Прямой перевод на адрес сети BNB Smart Chain.',
        enabled: settings?.webCryptoBep20Enabled !== false && Boolean(settings?.bybitBep20Address),
      },
      {
        id: 'crypto_ton',
        name: 'TON / USDT (TON)',
        icon: '💎',
        currency: 'TON',
        network: 'TON',
        minAmount: 1.0,
        speed: 'Мгновенно',
        description: 'Перевод через сеть The Open Network.',
        enabled: settings?.webCryptoTonEnabled !== false && Boolean(settings?.tonAddress),
      },
    ];

    return res.json({
      success: true,
      methods: methods.filter((m) => m.enabled),
      currentRateRub: rubRate,
      webMaintenanceMode: Boolean(settings?.webMaintenanceMode),
    });
  } catch (err) {
    logger.error(`[PaymentsAPI] Ошибка получения методов оплаты: ${err.message}`);
    return res.status(500).json({ success: false, error: 'SERVER_ERROR' });
  }
});

// ─── Все последующие эндпоинты требуют JWT-аутентификации ──────────
router.use(authenticateToken);

// ─── 1.1 Карта IDBank: Получение защищённых реквизитов ─────────────
router.get('/card/details', async (req, res) => {
  try {
    const settings = await settingsCache.getSettings();
    const maint = checkWebMaintenance(settings, req.user);
    if (maint.blocked) {
      return res.status(maint.status).json(maint.body);
    }

    if (settings?.webCardEnabled === false) {
      return res.status(403).json({
        success: false,
        error: 'PAYMENT_METHOD_DISABLED',
        message: 'Оплата картой временно отключена на сайте',
      });
    }

    if (isCardDetailsRateLimited(req.user._id)) {
      return res.status(429).json({
        success: false,
        error: 'TOO_MANY_REQUESTS',
        message: 'Превышен лимит запросов реквизитов карты (максимум 15 в минуту)',
      });
    }

    const cardNumber = resolveSecret(settings?.cardNumber);
    const cardHolder = resolveSecret(settings?.cardHolder);

    if (!cardNumber || !cardHolder) {
      return res.status(400).json({
        success: false,
        error: 'CARD_DETAILS_NOT_CONFIGURED',
        message: 'Реквизиты карты временно не настроены',
      });
    }

    const rubRate = currencyService.getRate(settings);

    return res.json({
      success: true,
      cardNumber,
      cardHolder,
      rateRub: rubRate,
      minAmountUsdt: 1.0,
      maxAmountUsdt: 5000,
    });
  } catch (err) {
    logger.error(`[PaymentsAPI] Ошибка получения реквизитов карты: ${err.message}`);
    return res.status(500).json({ success: false, error: 'SERVER_ERROR' });
  }
});

// ─── 1.2 Карта IDBank: Отправка заявки и чека на проверку ──────────
router.post('/card/submit', async (req, res) => {
  try {
    const settings = await settingsCache.getSettings();
    const maint = checkWebMaintenance(settings, req.user);
    if (maint.blocked) {
      return res.status(maint.status).json(maint.body);
    }

    if (settings?.webCardEnabled === false) {
      return res.status(403).json({
        success: false,
        error: 'PAYMENT_METHOD_DISABLED',
        message: 'Оплата картой временно отключена на сайте',
      });
    }

    const rawAmount = req.body?.amount !== undefined ? req.body.amount : req.body?.amountUsdt;
    const amount = Number(rawAmount);
    if (!Number.isFinite(amount) || amount < 1.0 || amount > 5000.0) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_AMOUNT',
        message: 'Сумма должна быть от 1.0 до 5000 USDT',
      });
    }

    const { receiptDataUrl: rawReceiptDataUrl, comment } = req.body || {};
    if (!rawReceiptDataUrl || typeof rawReceiptDataUrl !== 'string') {
      return res.status(400).json({
        success: false,
        error: 'INVALID_IMAGE',
        message: 'Чек обязателен для создания заявки',
      });
    }

    // Проверяем префикс Data URL со строгой валидацией base64
    const trimmedDataUrl = rawReceiptDataUrl.trim();
    const dataUrlMatch = trimmedDataUrl.match(/^data:image\/(png|jpeg|jpg|webp);base64,([A-Za-z0-9+/=\r\n]+)$/i);
    if (!dataUrlMatch) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_IMAGE',
        message: 'Допустимы только изображения в формате PNG, JPEG или WEBP',
      });
    }

    const base64Data = dataUrlMatch[2].replace(/\s+/g, '');
    let buf;
    try {
      buf = Buffer.from(base64Data, 'base64');
    } catch (_) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_IMAGE',
        message: 'Некорректные данные base64 изображения',
      });
    }

    if (!buf || buf.length === 0) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_IMAGE',
        message: 'Файл чека пуст',
      });
    }

    // Проверка размера файла (<= 700KB)
    if (buf.length > 700 * 1024) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_IMAGE',
        message: 'Размер файла чека не должен превышать 700 КБ',
      });
    }

    // Проверка сигнатуры magic bytes (отказ SVG, HTML, polyglot) и определение реального MIME
    const detected = detectImageMagicBytes(buf);
    if (!detected) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_IMAGE',
        message: 'Содержимое файла не является допустимым изображением (PNG/JPEG/WEBP)',
      });
    }

    // Сохраняем строго нормализованный Data URL с реальным MIME
    const receiptDataUrl = `data:${detected.mime};base64,${buf.toString('base64')}`;

    // Опциональный комментарий <= 300 символов
    const cleanComment = typeof comment === 'string' && comment.trim() ? comment.trim() : null;
    if (cleanComment && cleanComment.length > 300) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_COMMENT',
        message: 'Длина комментария не должна превышать 300 символов',
      });
    }

    // Хеш чека: sha256(buf)
    const receiptHash = crypto.createHash('sha256').update(buf).digest('hex');

    // 1. Проверка на дубль чека в pending или confirmed
    const duplicateReceipt = await TopupRequest.findOne({
      receiptHash,
      status: { $in: ['pending', 'confirmed'] },
    });
    if (duplicateReceipt) {
      return res.status(409).json({
        success: false,
        error: 'DUPLICATE_RECEIPT',
        message: 'Данный чек уже был отправлен ранее',
      });
    }

    // 2. Блокировка >= 2 активных pending заявок card у юзера
    const pendingCardCount = await TopupRequest.countDocuments({
      userId: req.user._id,
      method: 'card',
      status: 'pending',
    });
    if (pendingCardCount >= 2) {
      return res.status(429).json({
        success: false,
        error: 'TOO_MANY_PENDING_REQUESTS',
        message: 'У вас уже есть 2 активные заявки по карте на проверке. Дождитесь их обработки.',
      });
    }

    // 3. Блокировка дубля суммы ±1% за 24ч
    const since24h = new Date(Date.now() - 24 * 60 * 60 * 1000);
    const minRange = amount * 0.99;
    const maxRange = amount * 1.01;
    const duplicateAmount = await TopupRequest.findOne({
      userId: req.user._id,
      method: 'card',
      status: { $in: ['pending', 'confirmed'] },
      createdAt: { $gte: since24h },
      amount: { $gte: minRange, $lte: maxRange },
    });
    if (duplicateAmount) {
      return res.status(409).json({
        success: false,
        error: 'DUPLICATE_AMOUNT',
        message: 'Заявка с похожей суммой (±1%) уже создана за последние 24 часа',
      });
    }

    const rubRate = currencyService.getRate(settings);
    const amountRub = Math.round(amount * rubRate);

    // Создаем TopupRequest
    const request = new TopupRequest({
      userId: req.user._id,
      amount,
      amountRub,
      method: 'card',
      receiptDataUrl,
      receiptHash,
      proofText: cleanComment,
      status: 'pending',
    });
    await request.save();

    // Отправляем уведомление админам
    const dbUser = await User.findById(req.user._id).lean().catch(() => null);
    await notif.notifyAdminTopupRequest(
      request,
      dbUser || req.user,
      'card',
      null,
      {
        amountUSDT: amount,
        amountRUB: amountRub,
        rate: rubRate,
      }
    ).catch((err) => {
      logger.warn(`[PaymentsAPI] Не удалось уведомить админов о заявке по карте: ${err.message}`);
    });

    return res.json({
      success: true,
      message: 'Заявка на пополнение принята и отправлена на проверку оператору',
      requestId: request._id,
      status: 'pending',
      amount,
      amountRub,
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({
        success: false,
        error: 'DUPLICATE_RECEIPT',
        message: 'Данный чек уже был отправлен ранее',
      });
    }
    logger.error(`[PaymentsAPI] Ошибка создания заявки по карте: ${err.message}`);
    return res.status(500).json({ success: false, error: 'SERVER_ERROR' });
  }
});

// ─── 2. Bybit UID: Создание счёта ─────────────────────────────────
router.post('/bybit-uid/create', async (req, res) => {
  try {
    const settings = await settingsCache.getSettings();
    const maint = checkWebMaintenance(settings, req.user);
    if (maint.blocked) {
      return res.status(maint.status).json(maint.body);
    }

    if (settings?.webBybitUidEnabled === false) {
      return res.status(403).json({
        success: false,
        error: 'PAYMENT_METHOD_DISABLED',
        message: 'Оплата через Bybit UID временно отключена на сайте',
      });
    }

    const { amount, orderId } = req.body;
    const baseAmount = Number(amount);

    if (!Number.isFinite(baseAmount) || baseAmount < 1.0) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_AMOUNT',
        message: 'Минимальная сумма пополнения — 1.0 USDT',
      });
    }

    if (orderId && !mongoose.isValidObjectId(orderId)) {
      return res.status(400).json({ success: false, error: 'INVALID_ORDER_ID' });
    }

    const invoice = await bybitUidService.createInvoice({
      userId: req.user._id,
      orderId: orderId || null,
      baseAmount,
    });

    return res.json({
      success: true,
      invoice: {
        id: invoice._id,
        invoiceNumber: invoice.invoiceNumber,
        baseAmount: invoice.baseAmount,
        exactAmount: invoice.exactAmount,
        adminUid: invoice.adminUid,
        status: invoice.status,
        expiresAt: invoice.expiresAt,
        createdAt: invoice.createdAt,
      },
    });
  } catch (err) {
    logger.error(`[PaymentsAPI] Ошибка создания счета Bybit UID: ${err.message}`);
    return res.status(500).json({ success: false, error: 'SERVER_ERROR', message: err.message });
  }
});

// ─── 3. Bybit UID: Polling статуса (только из MongoDB) ─────────────
router.get('/bybit-uid/status/:invoiceId', async (req, res) => {
  try {
    const { invoiceId } = req.params;
    if (!mongoose.isValidObjectId(invoiceId)) {
      return res.status(400).json({ success: false, error: 'INVALID_INVOICE_ID' });
    }

    const invoice = await BybitInvoice.findById(invoiceId).lean();
    if (!invoice) {
      return res.status(404).json({ success: false, error: 'INVOICE_NOT_FOUND' });
    }

    // IDOR защита
    if (invoice.userId.toString() !== req.user._id.toString() && !['admin', 'superadmin'].includes(req.user.role)) {
      return res.status(403).json({ success: false, error: 'FORBIDDEN' });
    }

    return res.json({
      success: true,
      status: invoice.status,
      baseAmount: invoice.baseAmount,
      exactAmount: invoice.exactAmount,
      txId: invoice.txId || null,
      expiresAt: invoice.expiresAt,
      isExpired: new Date() > new Date(invoice.expiresAt) && invoice.status === 'pending',
    });
  } catch (err) {
    logger.error(`[PaymentsAPI] Ошибка статуса Bybit счета: ${err.message}`);
    return res.status(500).json({ success: false, error: 'SERVER_ERROR' });
  }
});

// ─── 4. Bybit UID: Принудительная ручная проверка (1 req/min) ──────
router.post('/bybit-uid/check/:invoiceId', async (req, res) => {
  try {
    const { invoiceId } = req.params;
    if (!mongoose.isValidObjectId(invoiceId)) {
      return res.status(400).json({ success: false, error: 'INVALID_INVOICE_ID' });
    }

    const invoice = await BybitInvoice.findById(invoiceId);
    if (!invoice) {
      return res.status(404).json({ success: false, error: 'INVOICE_NOT_FOUND' });
    }

    if (invoice.userId.toString() !== req.user._id.toString() && !['admin', 'superadmin'].includes(req.user.role)) {
      return res.status(403).json({ success: false, error: 'FORBIDDEN' });
    }

    if (invoice.status === 'completed') {
      return res.json({ success: true, status: 'completed', alreadyCompleted: true });
    }

    // Вызов сервиса проверки
    const checkRes = await bybitUidService.checkInvoice(invoice._id, { dryRun: false });
    const freshInvoice = await BybitInvoice.findById(invoiceId).lean();

    return res.json({
      success: true,
      status: freshInvoice.status,
      result: checkRes,
    });
  } catch (err) {
    logger.error(`[PaymentsAPI] Ошибка ручной проверки Bybit счета: ${err.message}`);
    return res.status(500).json({ success: false, error: 'SERVER_ERROR', message: err.message });
  }
});

// ─── 5. Bybit UID: Отмена счёта (только при pending) ───────────────
router.post('/bybit-uid/cancel/:invoiceId', async (req, res) => {
  try {
    const { invoiceId } = req.params;
    if (!mongoose.isValidObjectId(invoiceId)) {
      return res.status(400).json({ success: false, error: 'INVALID_INVOICE_ID' });
    }

    const invoice = await BybitInvoice.findById(invoiceId);
    if (!invoice) {
      return res.status(404).json({ success: false, error: 'INVOICE_NOT_FOUND' });
    }

    if (invoice.userId.toString() !== req.user._id.toString() && !['admin', 'superadmin'].includes(req.user.role)) {
      return res.status(403).json({ success: false, error: 'FORBIDDEN' });
    }

    if (invoice.status !== 'pending') {
      return res.status(400).json({
        success: false,
        error: 'CANNOT_CANCEL',
        message: 'Можно отменить только счёт в статусе ожидания перевода (pending)',
      });
    }

    await bybitUidService.cancelInvoice(invoice._id, req.user._id);

    return res.json({ success: true, message: 'Счёт успешно отменён' });
  } catch (err) {
    logger.error(`[PaymentsAPI] Ошибка отмены Bybit счета: ${err.message}`);
    return res.status(500).json({ success: false, error: 'SERVER_ERROR', message: err.message });
  }
});

// ─── 6. Platega СБП: Создание платежа ─────────────────────────────
router.post('/platega/create', async (req, res) => {
  try {
    const settings = await settingsCache.getSettings();
    const maint = checkWebMaintenance(settings, req.user);
    if (maint.blocked) {
      return res.status(maint.status).json(maint.body);
    }

    const plategaConfig = await plategaService.getPlategaConfig({ channel: 'web' });
    if (settings?.webPlategaEnabled === false || plategaConfig?.enabled === false) {
      return res.status(403).json({
        success: false,
        error: 'PAYMENT_METHOD_DISABLED',
        message: 'Оплата через СБП временно отключена на сайте',
      });
    }

    const { amountUsdt, returnUrl } = req.body;
    const amountNum = Number(amountUsdt);

    if (!Number.isFinite(amountNum) || amountNum < 1.0) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_AMOUNT',
        message: 'Минимальная сумма пополнения — 1.0 USDT',
      });
    }

    const amountRub = currencyService.toRub(amountNum, settings);
    const tempRequestId = new mongoose.Types.ObjectId();

    // Сначала вызываем API Platega
    let paymentResult;
    try {
      paymentResult = await plategaService.createPayment({
        amountRub,
        description: `Пополнение баланса #${req.user.telegramId}`,
        payload: tempRequestId.toString(),
        userId: req.user.telegramId,
        userName: req.user.username,
        returnUrl: returnUrl || undefined,
        channel: 'web',
      });
    } catch (plategaErr) {
      logger.error(`[PaymentsAPI] Ошибка API Platega: ${plategaErr.message}`);
      return res.status(502).json({
        success: false,
        error: 'GATEWAY_ERROR',
        message: 'Платёжный шлюз СБП временно недоступен. Пожалуйста, выберите другой способ оплаты.',
      });
    }

    // Сохраняем заявку в БД только после успешного ответа платёжного шлюза
    const request = new TopupRequest({
      _id: tempRequestId,
      userId: req.user._id,
      amount: amountNum,
      amountRub,
      method: 'platega',
      paymentId: paymentResult.transactionId,
      payUrl: paymentResult.payUrl,
      status: 'pending',
    });
    await request.save();

    return res.json({
      success: true,
      requestId: request._id,
      amountRub,
      amountUsdt: amountNum,
      payUrl: paymentResult.payUrl,
      transactionId: paymentResult.transactionId,
    });
  } catch (err) {
    logger.error(`[PaymentsAPI] Ошибка инициализации Platega: ${err.message}`);
    return res.status(500).json({ success: false, error: 'SERVER_ERROR' });
  }
});

// ─── 7. Platega СБП: Статус платежа ───────────────────────────────
router.get('/platega/status/:requestId', async (req, res) => {
  try {
    const { requestId } = req.params;
    if (!mongoose.isValidObjectId(requestId)) {
      return res.status(400).json({ success: false, error: 'INVALID_REQUEST_ID' });
    }

    const request = await TopupRequest.findById(requestId).lean();
    if (!request) {
      return res.status(404).json({ success: false, error: 'REQUEST_NOT_FOUND' });
    }

    if (request.userId && request.userId.toString() !== req.user._id.toString() && !['admin', 'superadmin'].includes(req.user.role)) {
      return res.status(403).json({ success: false, error: 'FORBIDDEN' });
    }

    return res.json({
      success: true,
      status: request.status,
      amountUsdt: request.amount,
      amountRub: request.amountRub,
      payUrl: request.payUrl,
      processedAt: request.processedAt,
    });
  } catch (err) {
    logger.error(`[PaymentsAPI] Ошибка статуса Platega: ${err.message}`);
    return res.status(500).json({ success: false, error: 'SERVER_ERROR' });
  }
});

// ─── 8. Crypto: Адреса кошельков для пополнения ───────────────────
router.get('/crypto/addresses', async (req, res) => {
  try {
    const settings = await settingsCache.getSettings();

    return res.json({
      success: true,
      wallets: {
        trc20: settings?.webCryptoTrc20Enabled !== false
          ? (settings?.bybitTrc20Address || settings?.topupWallet || null)
          : null,
        bep20: settings?.webCryptoBep20Enabled !== false
          ? (settings?.bybitBep20Address || null)
          : null,
        ton: settings?.webCryptoTonEnabled !== false
          ? (settings?.tonAddress || null)
          : null,
      },
      minDepositUsdt: 5.0,
      instructions: 'Отправляйте только точную валюту в выбранной сети. Зачисление после подтверждений сети.',
    });
  } catch (err) {
    logger.error(`[PaymentsAPI] Ошибка получения крипто адресов: ${err.message}`);
    return res.status(500).json({ success: false, error: 'SERVER_ERROR' });
  }
});

// ─── 9. Crypto: Отправка TXID на проверку ─────────────────────────
router.post('/crypto/submit', async (req, res) => {
  try {
    const settings = await settingsCache.getSettings();
    const maint = checkWebMaintenance(settings, req.user);
    if (maint.blocked) {
      return res.status(maint.status).json(maint.body);
    }

    const { network, amount, txid } = req.body;

    const netLower = String(network || '').toLowerCase().trim();
    if (!['trc20', 'bep20', 'ton'].includes(netLower)) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_NETWORK',
        message: 'Поддерживаются сети: TRC20, BEP20, TON',
      });
    }

    const networkEnabled = {
      trc20: settings?.webCryptoTrc20Enabled !== false,
      bep20: settings?.webCryptoBep20Enabled !== false,
      ton: settings?.webCryptoTonEnabled !== false,
    };
    if (!networkEnabled[netLower]) {
      return res.status(403).json({
        success: false,
        error: 'PAYMENT_METHOD_DISABLED',
        message: `Пополнение через сеть ${netLower.toUpperCase()} временно отключено на сайте`,
      });
    }

    const amountNum = Number(amount);
    if (!Number.isFinite(amountNum) || amountNum < 1.0) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_AMOUNT',
        message: 'Минимальная сумма — 1.0 USDT',
      });
    }

    const normalized = blockchainService.normalizeTxid(txid, netLower);
    if (!normalized.ok || !normalized.txid) {
      return res.status(400).json({
        success: false,
        error: 'INVALID_TXID_FORMAT',
        message: 'Некорректный формат хеша транзакции (txid)',
      });
    }

    const cleanTxid = normalized.txid;

    // Pre-check на повторную отправку того же txid
    const existingReq = await TopupRequest.findOne({ txid: cleanTxid });
    if (existingReq) {
      return res.status(409).json({
        success: false,
        error: 'TXID_ALREADY_SUBMITTED',
        message: 'Данная транзакция уже была отправлена на проверку ранее',
      });
    }

    const existingBybit = await BybitInvoice.findOne({ txId: cleanTxid });
    if (existingBybit) {
      return res.status(409).json({
        success: false,
        error: 'TXID_ALREADY_SUBMITTED',
        message: 'Данная транзакция уже зачислена через систему Bybit',
      });
    }

    // Создаем заявку в статусе pending для асинхронной верификации
    const request = new TopupRequest({
      userId: req.user._id,
      amount: amountNum,
      method: `bybit_${netLower}`,
      network: netLower.toUpperCase(),
      txid: cleanTxid,
      status: 'pending',
    });
    await request.save();

    return res.json({
      success: true,
      message: 'Транзакция принята на проверку. Зачисление произойдёт после подтверждения блокчейна.',
      requestId: request._id,
      status: 'pending',
    });
  } catch (err) {
    if (err.code === 11000) {
      return res.status(409).json({
        success: false,
        error: 'TXID_ALREADY_SUBMITTED',
        message: 'Данная транзакция уже была отправлена на проверку',
      });
    }
    logger.error(`[PaymentsAPI] Ошибка отправки TXID: ${err.message}`);
    return res.status(500).json({ success: false, error: 'SERVER_ERROR' });
  }
});

module.exports = { paymentsRouter: router };
