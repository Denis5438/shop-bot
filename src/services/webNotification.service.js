const WebNotification = require('../models/WebNotification');
const User = require('../models/User');
const Order = require('../models/Order');
const { runBroadcastQueue } = require('./rateLimiter.service');
const logger = require('../config/logger');

const MAX_IMAGE_SIZE_BYTES = 700 * 1024; // 700KB

const escapeHtml = (value) => {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
};

/**
 * Проверяет безопасность URL-ссылки.
 * Разрешает только относительные пути /... (но не // или /\)
 * или абсолютные ссылки с протоколом http:// или https://.
 * Блокирует javascript:, data:, vbscript: и управляющие символы.
 */
const isSafeLinkUrl = (url) => {
  if (!url || typeof url !== 'string') return false;
  const trimmed = url.trim();
  if (!trimmed) return false;

  // Запрещаем пробелы, переводы строк и опасные для разметки символы
  if (/[\s<>"']/.test(trimmed)) return false;

  // Относительный путь: строго начинается с / но не с // или /\
  if (trimmed.startsWith('/')) {
    if (trimmed.startsWith('//') || trimmed.startsWith('/\\')) {
      return false;
    }
    return true;
  }

  // Абсолютный URL: только https: или http:
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol === 'https:' || parsed.protocol === 'http:') {
      return true;
    }
  } catch (_) {
    return false;
  }

  return false;
};

/**
 * Определяет MIME-тип по magic bytes буфера изображения.
 * Поддерживает только PNG, JPEG, WEBP (с байтом 'E' / 0x45).
 * Исключает SVG, XML, HTML и любые исполняемые файлы.
 */
const detectImageMimeFromBuffer = (buffer) => {
  if (!Buffer.isBuffer(buffer) || buffer.length < 12) return null;

  // Отказ от SVG / HTML / XML (первый байт '<' = 0x3C)
  if (buffer[0] === 0x3c) return null;

  // 1. PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buffer[0] === 0x89 &&
    buffer[1] === 0x50 &&
    buffer[2] === 0x4e &&
    buffer[3] === 0x47 &&
    buffer[4] === 0x0d &&
    buffer[5] === 0x0a &&
    buffer[6] === 0x1a &&
    buffer[7] === 0x0a
  ) {
    return 'image/png';
  }

  // 2. JPEG: FF D8 FF
  if (
    buffer[0] === 0xff &&
    buffer[1] === 0xd8 &&
    buffer[2] === 0xff
  ) {
    return 'image/jpeg';
  }

  // 3. WEBP: RIFF....WEBP (offset 9 is 0x45 'E')
  if (
    buffer[0] === 0x52 && // R
    buffer[1] === 0x49 && // I
    buffer[2] === 0x46 && // F
    buffer[3] === 0x46 && // F
    buffer[8] === 0x57 && // W
    buffer[9] === 0x45 && // E (0x45)
    buffer[10] === 0x42 && // B
    buffer[11] === 0x50    // P
  ) {
    return 'image/webp';
  }

  return null;
};

/**
 * Валидирует и нормализует строку Data URL изображения.
 * Проверяет строгий base64, размер <= 700KB и magic bytes (PNG, JPEG, WEBP).
 * Возвращает каноническую строку 'data:${mime};base64,...' или null при невалидности.
 */
const parseAndNormalizeImageDataUrl = (raw) => {
  if (!raw || typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;

  let base64Payload = trimmed;
  if (trimmed.startsWith('data:')) {
    const commaIndex = trimmed.indexOf(',');
    if (commaIndex === -1) return null;
    const header = trimmed.slice(0, commaIndex);
    if (!/^data:image\/(png|jpeg|jpg|webp);base64$/i.test(header)) {
      return null;
    }
    base64Payload = trimmed.slice(commaIndex + 1);
  }

  // Строгая проверка base64 алфавита
  if (!/^[A-Za-z0-9+/=\r\n]+$/.test(base64Payload)) {
    return null;
  }

  const cleanB64 = base64Payload.replace(/[\r\n\s]/g, '');
  if (!cleanB64 || cleanB64.length % 4 !== 0) {
    return null;
  }

  let buffer;
  try {
    buffer = Buffer.from(cleanB64, 'base64');
  } catch (_) {
    return null;
  }

  if (buffer.length === 0 || buffer.length > MAX_IMAGE_SIZE_BYTES) {
    return null;
  }

  const mime = detectImageMimeFromBuffer(buffer);
  if (!mime) {
    return null;
  }

  return `data:${mime};base64,${cleanB64}`;
};

/**
 * Создаёт запись уведомления в БД WebNotification.
 */
const createWebNotification = async ({
  title = null,
  message,
  type = 'broadcast',
  target = 'all',
  recipientId = null,
  channel = 'web',
  linkUrl = null,
  linkLabel = null,
  imageDataUrl = null,
  createdBy = null,
  stats = { sent: 0, failed: 0, blocked: 0 },
  isActive = true,
}) => {
  if (!message || typeof message !== 'string') {
    throw new Error('Message is required');
  }

  const cleanMessage = message.trim();
  if (!cleanMessage || cleanMessage.length > 2000) {
    throw new Error('Message must be between 1 and 2000 characters');
  }

  let cleanTitle = null;
  if (title && typeof title === 'string') {
    cleanTitle = title.trim().slice(0, 140) || null;
  }

  const allowedTypes = ['broadcast', 'promo', 'flash_sale', 'system'];
  const finalType = allowedTypes.includes(type) ? type : 'broadcast';

  const allowedTargets = ['all', 'buyers', 'user'];
  const finalTarget = allowedTargets.includes(target) ? target : 'all';

  const allowedChannels = ['web', 'bot', 'both'];
  const finalChannel = allowedChannels.includes(channel) ? channel : 'web';

  const safeLink = linkUrl && isSafeLinkUrl(linkUrl) ? linkUrl.trim() : null;
  const safeLabel = linkLabel && typeof linkLabel === 'string' ? linkLabel.trim().slice(0, 100) : null;
  const safeImage = imageDataUrl ? parseAndNormalizeImageDataUrl(imageDataUrl) : null;

  const notif = new WebNotification({
    title: cleanTitle,
    message: cleanMessage,
    type: finalType,
    target: finalTarget,
    recipientId: finalTarget === 'user' ? recipientId : null,
    channel: finalChannel,
    linkUrl: safeLink,
    linkLabel: safeLabel,
    imageDataUrl: safeImage,
    createdBy: createdBy || null,
    stats: {
      sent: Number(stats?.sent) || 0,
      failed: Number(stats?.failed) || 0,
      blocked: Number(stats?.blocked) || 0,
    },
    isActive: typeof isActive === 'boolean' ? isActive : true,
    createdAt: new Date(),
  });

  await notif.save();
  return notif;
};

/**
 * Отправляет персональное системное веб-уведомление пользователю.
 */
const notifyUserWeb = async (userId, {
  title = null,
  message,
  type = 'system',
  linkUrl = null,
  linkLabel = null,
  imageDataUrl = null,
} = {}) => {
  if (!userId) return null;
  return createWebNotification({
    title,
    message,
    type,
    target: 'user',
    recipientId: userId,
    channel: 'web',
    linkUrl,
    linkLabel,
    imageDataUrl,
  });
};

/**
 * Отправляет массовую рассылку в Telegram через Telegraf botInstance с защитой rate limit.
 */
const sendBroadcastToTelegram = async ({
  title = null,
  message,
  target = 'all',
  linkUrl = null,
  linkLabel = null,
  imageDataUrl = null,
  signal = null,
} = {}) => {
  const notifService = require('./notification.service');
  const bot = notifService.getBotInstance();
  if (!bot) {
    logger.warn('[WebNotification] Bot instance is not initialized, Telegram broadcast skipped');
    return { sent: 0, failed: 0, blocked: 0, total: 0 };
  }

  let query = { isBanned: false, telegramId: { $ne: null } };
  if (target === 'buyers') {
    const buyerIds = await Order.distinct('userId');
    query._id = { $in: buyerIds };
  }

  const cursor = User.find(query).select('telegramId language').lean().cursor();

  const formattedText = title
    ? `<b>${escapeHtml(title)}</b>\n\n${escapeHtml(message)}`
    : escapeHtml(message);

  let replyMarkup = null;
  if (linkUrl && isSafeLinkUrl(linkUrl)) {
    let fullUrl = linkUrl.trim();
    if (!fullUrl.startsWith('http://') && !fullUrl.startsWith('https://')) {
      const base = (process.env.APP_URL || process.env.SITE_URL || '').replace(/\/+$/, '');
      if (base) {
        fullUrl = `${base}${fullUrl.startsWith('/') ? '' : '/'}${fullUrl}`;
      } else {
        fullUrl = null;
      }
    }
    if (fullUrl) {
      replyMarkup = {
        inline_keyboard: [[{ text: linkLabel || 'Перейти', url: fullUrl }]],
      };
    }
  }

  let imageBuffer = null;
  if (imageDataUrl) {
    const normalized = parseAndNormalizeImageDataUrl(imageDataUrl);
    if (normalized) {
      const commaIdx = normalized.indexOf(',');
      imageBuffer = Buffer.from(normalized.slice(commaIdx + 1), 'base64');
    }
  }

  const sendFn = async (user) => {
    if (!user.telegramId) return;

    if (imageBuffer) {
      if (formattedText.length <= 1024) {
        await bot.telegram.sendPhoto(user.telegramId, { source: imageBuffer }, {
          caption: formattedText,
          parse_mode: 'HTML',
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
      } else {
        await bot.telegram.sendPhoto(user.telegramId, { source: imageBuffer });
        await bot.telegram.sendMessage(user.telegramId, formattedText, {
          parse_mode: 'HTML',
          ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
        });
      }
    } else {
      await bot.telegram.sendMessage(user.telegramId, formattedText, {
        parse_mode: 'HTML',
        ...(replyMarkup ? { reply_markup: replyMarkup } : {}),
      });
    }
  };

  const result = await runBroadcastQueue({
    items: cursor,
    sendFn,
    delayMs: 35,
    signal,
  });

  return {
    sent: result.sent,
    failed: result.failed,
    blocked: result.blocked,
    total: result.total,
    aborted: result.aborted,
  };
};

module.exports = {
  isSafeLinkUrl,
  detectImageMimeFromBuffer,
  parseAndNormalizeImageDataUrl,
  createWebNotification,
  notifyUserWeb,
  sendBroadcastToTelegram,
};
