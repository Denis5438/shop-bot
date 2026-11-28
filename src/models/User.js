const mongoose = require('mongoose');
const crypto = require('crypto');

const userSchema = new mongoose.Schema({
  telegramId: { type: Number, required: true, unique: true },
  username: { type: String, default: null },
  firstName: { type: String, default: '' },
  lastName: { type: String, default: '' },
  language: { type: String, enum: ['ru', 'en'], default: 'ru' },
  balance: { type: Number, default: 0 },
  role: { type: String, enum: ['user', 'support', 'moderator', 'admin', 'superadmin'], default: 'user' },
  promotedBy: { type: Number, default: null },
  supportOnDuty: { type: Boolean, default: true },
  supportLastActiveAt: { type: Date, default: null },
  roleChangedAt: { type: Date, default: null },
  roleChangedBy: { type: Number, default: null },
  referralCode: { type: String, unique: true },
  referredBy: { type: mongoose.Schema.Types.ObjectId, ref: 'User', default: null },
  referralBonusGrantedAt: { type: Date, default: null },
  totalSpent: { type: Number, default: 0 },
  isBanned: { type: Boolean, default: false },
  takeoverBy: { type: Number, default: null },
  takeoverAt: { type: Date, default: null },
  // ToS-гейт: пользователь должен принять Политику конфиденциальности и
  // Пользовательское соглашение перед использованием бота. Без согласия
  // tosMiddleware блокирует все действия кроме /start и tos:* колбэков.
  acceptedToS: { type: Boolean, default: false },
  acceptedToSAt: { type: Date, default: null },
  btnStyle: { type: String, enum: ['colored', 'classic'], default: 'colored' },
  buttonLayout: { type: String, enum: ['rich', 'classic'], default: 'rich' },
  activePromoCode: { type: mongoose.Schema.Types.ObjectId, ref: 'PromoCode', default: null },
  // Changes on every cart mutation. Checkout uses it to reject a stale or
  // double-clicked cart snapshot inside the same MongoDB transaction.
  cartVersion: { type: Number, default: 0 },
  cart: [{
    productId: { type: mongoose.Schema.Types.ObjectId, ref: 'Product', required: true },
    qty: { type: Number, default: 1, min: 1 },
    addedAt: { type: Date, default: Date.now },
  }],
  createdAt: { type: Date, default: Date.now },

  // №20 Достижения: массив ID разблокированных ачивок и дата получения.
  // Ключ ачивки - строковый код из achievements.service.js (например "first_purchase").
  // Денормализуем как массив объектов, чтобы иметь дату получения без отдельной коллекции.
  achievements: [{
    code: { type: String, required: true },
    unlockedAt: { type: Date, default: Date.now },
    _id: false,
  }],

  // Привязка Bybit UID к конкретному аккаунту (защита от impersonation):
  // первый успешный топап по UID закрепляет UID за юзером. Последующие
  // попытки заявить тот же UID от другого аккаунта блокируются на уровне
  // приложения + sparse unique index ниже.
  bybitUid: {
    type: String,
    default: undefined,
    set: (v) => (typeof v === 'string' && v.trim() ? v.trim() : undefined),
  },
  // Одноразовый код авторизации на веб-сайте (/code в боте)
  webAuthCodeHash: { type: String, default: null },
  webAuthCodeExpiresAt: { type: Date, default: null },
  // Отметка времени прочтения всех уведомлений на сайте
  notificationsReadAt: { type: Date, default: null },
});

// Sparse unique: null/undefined допускают много юзеров без UID, но если
// UID задан - он уникален на всю коллекцию.
userSchema.index(
  { bybitUid: 1 },
  {
    unique: true,
    partialFilterExpression: { bybitUid: { $type: 'string' } },
    name: 'bybitUid_string_unique',
  }
);

// Реферальный крон каждую минуту ищет {referredBy≠null, referralBonusGrantedAt:null},
// плюс подсчёты рефералов в профиле/ачивках - без индекса это COLLSCAN users
userSchema.index({ referredBy: 1, referralBonusGrantedAt: 1 });
// Сегменты рассылок и статистика: новые за сутки, "киты" по totalSpent, баны
userSchema.index({ createdAt: -1 });
userSchema.index({ isBanned: 1, totalSpent: -1 });
// Поиск дежурных саппортов и персонала по роли
userSchema.index({ role: 1, supportOnDuty: 1 });

userSchema.pre('save', function (next) {
  if (!this.referralCode) {
    this.referralCode = crypto.randomBytes(4).toString('hex').toUpperCase();
  }
  next();
});

module.exports = mongoose.model('User', userSchema);
