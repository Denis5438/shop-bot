const mongoose = require('mongoose');

const webNotificationSchema = new mongoose.Schema({
  title: {
    type: String,
    maxlength: 140,
    default: null,
  },
  message: {
    type: String,
    required: true,
    maxlength: 2000,
  },
  type: {
    type: String,
    enum: ['broadcast', 'promo', 'flash_sale', 'system'],
    default: 'broadcast',
  },
  target: {
    type: String,
    enum: ['all', 'buyers', 'user'],
    default: 'all',
  },
  recipientId: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
  },
  channel: {
    type: String,
    enum: ['web', 'bot', 'both'],
    default: 'web',
  },
  linkUrl: {
    type: String,
    default: null,
  },
  linkLabel: {
    type: String,
    default: null,
  },
  imageDataUrl: {
    type: String,
    default: null,
  },
  createdBy: {
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
    default: null,
  },
  readBy: [{
    type: mongoose.Schema.Types.ObjectId,
    ref: 'User',
  }],
  stats: {
    sent: { type: Number, default: 0 },
    failed: { type: Number, default: 0 },
    blocked: { type: Number, default: 0 },
  },
  isActive: {
    type: Boolean,
    default: true,
  },
  createdAt: {
    type: Date,
    default: Date.now,
  },
});

webNotificationSchema.index({ isActive: 1, createdAt: -1 });
webNotificationSchema.index({ recipientId: 1, createdAt: -1 });

module.exports = mongoose.model('WebNotification', webNotificationSchema);
