const express = require('express');
const mongoose = require('mongoose');
const WebNotification = require('../../models/WebNotification');
const Order = require('../../models/Order');
const User = require('../../models/User');
const { authenticateToken, optionalAuth } = require('../middlewares/auth.middleware');
const logger = require('../../config/logger');

const router = express.Router();

/**
 * Проверяет, совершал ли пользователь хотя бы один заказ.
 */
const checkUserIsBuyer = async (userId) => {
  if (!userId) return false;
  return Boolean(await Order.exists({ userId }));
};

/**
 * GET /api/v1/notifications
 * Список уведомлений для текущего пользователя или гостя.
 * Не отдаёт imageDataUrl и readBy наружу, формирует hasImage и imageUrl.
 */
router.get('/', optionalAuth, async (req, res) => {
  try {
    const limit = Math.min(100, Math.max(1, parseInt(req.query.limit, 10) || 50));
    const page = Math.max(1, parseInt(req.query.page, 10) || 1);
    const skip = (page - 1) * limit;

    let query = { isActive: true };

    if (req.user) {
      const isBuyer = await checkUserIsBuyer(req.user._id);
      const orConditions = [
        { target: 'all' },
        { target: 'user', recipientId: req.user._id },
      ];
      if (isBuyer) {
        orConditions.push({ target: 'buyers' });
      }
      query.$or = orConditions;
    } else {
      query.target = 'all';
    }

    const [items, totalCount] = await Promise.all([
      WebNotification.find(query)
        .select('_id title message type target channel linkUrl linkLabel imageDataUrl createdAt readBy')
        .sort({ createdAt: -1 })
        .skip(skip)
        .limit(limit)
        .lean(),
      WebNotification.countDocuments(query),
    ]);

    let unreadCount = 0;
    if (req.user) {
      const unreadQuery = {
        ...query,
        readBy: { $ne: req.user._id },
      };
      if (req.user.notificationsReadAt) {
        unreadQuery.createdAt = { $gt: req.user.notificationsReadAt };
      }
      unreadCount = await WebNotification.countDocuments(unreadQuery);
    }

    const notifications = items.map((n) => {
      let isRead = false;
      if (req.user) {
        const isReadByDate = Boolean(
          req.user.notificationsReadAt &&
          new Date(n.createdAt) <= new Date(req.user.notificationsReadAt)
        );
        const isReadById = Boolean(
          Array.isArray(n.readBy) &&
          n.readBy.some((id) => id.toString() === req.user._id.toString())
        );
        isRead = isReadByDate || isReadById;
      }

      return {
        _id: n._id,
        title: n.title,
        message: n.message,
        type: n.type,
        target: n.target,
        channel: n.channel,
        linkUrl: n.linkUrl,
        linkLabel: n.linkLabel,
        hasImage: Boolean(n.imageDataUrl),
        imageUrl: n.imageDataUrl ? `/api/v1/notifications/${n._id}/image` : null,
        createdAt: n.createdAt,
        isRead,
      };
    });

    return res.json({
      success: true,
      notifications,
      unreadCount,
      total: totalCount,
      page,
      limit,
    });
  } catch (err) {
    logger.error(`[NotificationsAPI] Ошибка получения списка уведомлений: ${err.message}`);
    return res.status(500).json({ success: false, error: 'SERVER_ERROR' });
  }
});

/**
 * GET /api/v1/notifications/:id/image
 * Отдаёт бинарные данные прикреплённого изображения с проверкой видимости.
 */
router.get('/:id/image', optionalAuth, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    }

    const notif = await WebNotification.findOne({
      _id: req.params.id,
      isActive: true,
    }).select('target recipientId imageDataUrl').lean();

    if (!notif || !notif.imageDataUrl) {
      return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    }

    // Проверка видимости:
    // Гостю разрешён только target: 'all'
    if (!req.user) {
      if (notif.target !== 'all') {
        return res.status(404).json({ success: false, error: 'NOT_FOUND' });
      }
    } else {
      // Пользователю запрещены чужие recipientId
      if (notif.target === 'user') {
        if (!notif.recipientId || notif.recipientId.toString() !== req.user._id.toString()) {
          return res.status(404).json({ success: false, error: 'NOT_FOUND' });
        }
      } else if (notif.target === 'buyers') {
        const isBuyer = await checkUserIsBuyer(req.user._id);
        if (!isBuyer) {
          return res.status(404).json({ success: false, error: 'NOT_FOUND' });
        }
      }
    }

    const commaIndex = notif.imageDataUrl.indexOf(',');
    if (commaIndex === -1) {
      return res.status(404).json({ success: false, error: 'INVALID_IMAGE' });
    }

    const header = notif.imageDataUrl.slice(0, commaIndex);
    const mimeMatch = header.match(/^data:([^;]+);base64$/i);
    const rawMime = mimeMatch ? mimeMatch[1].toLowerCase() : '';
    const ALLOWED_MIMES = ['image/png', 'image/jpeg', 'image/webp'];
    const mime = ALLOWED_MIMES.includes(rawMime) ? rawMime : 'image/png';
    const imageBuffer = Buffer.from(notif.imageDataUrl.slice(commaIndex + 1), 'base64');

    const isPublic = notif.target === 'all';
    res.setHeader('Content-Type', mime);
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('Cache-Control', isPublic ? 'public, max-age=86400' : 'private, no-store');
    return res.send(imageBuffer);
  } catch (err) {
    logger.error(`[NotificationsAPI] Ошибка отдачи изображения ${req.params.id}: ${err.message}`);
    return res.status(500).json({ success: false, error: 'SERVER_ERROR' });
  }
});

/**
 * POST /api/v1/notifications/:id/read
 * Отмечает конкретное уведомление прочитанным текущим пользователем.
 */
router.post('/:id/read', authenticateToken, async (req, res) => {
  try {
    if (!mongoose.isValidObjectId(req.params.id)) {
      return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    }

    const notif = await WebNotification.findOne({
      _id: req.params.id,
      isActive: true,
    }).select('target recipientId');

    if (!notif) {
      return res.status(404).json({ success: false, error: 'NOT_FOUND' });
    }

    // Проверка видимости для авторизованного пользователя
    if (notif.target === 'user') {
      if (!notif.recipientId || notif.recipientId.toString() !== req.user._id.toString()) {
        return res.status(404).json({ success: false, error: 'NOT_FOUND' });
      }
    } else if (notif.target === 'buyers') {
      const isBuyer = await checkUserIsBuyer(req.user._id);
      if (!isBuyer) {
        return res.status(404).json({ success: false, error: 'NOT_FOUND' });
      }
    }

    await WebNotification.updateOne(
      { _id: notif._id },
      { $addToSet: { readBy: req.user._id } }
    );

    return res.json({ success: true, message: 'Уведомление отмечено как прочитанное' });
  } catch (err) {
    logger.error(`[NotificationsAPI] Ошибка прочтения уведомления ${req.params.id}: ${err.message}`);
    return res.status(500).json({ success: false, error: 'SERVER_ERROR' });
  }
});

/**
 * POST /api/v1/notifications/read-all
 * Отмечает все уведомления прочитанными через обновление notificationsReadAt у пользователя.
 */
router.post('/read-all', authenticateToken, async (req, res) => {
  try {
    const now = new Date();
    await User.updateOne(
      { _id: req.user._id },
      { $set: { notificationsReadAt: now } }
    );
    req.user.notificationsReadAt = now;

    return res.json({ success: true, message: 'Все уведомления отмечены как прочитанные' });
  } catch (err) {
    logger.error(`[NotificationsAPI] Ошибка массового прочтения уведомлений: ${err.message}`);
    return res.status(500).json({ success: false, error: 'SERVER_ERROR' });
  }
});

module.exports = { notificationsRouter: router };
