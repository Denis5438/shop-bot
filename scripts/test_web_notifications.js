/**
 * scripts/test_web_notifications.js
 *
 * Comprehensive verification suite for Web Notifications & Broadcasts:
 * 1. GET /api/v1/notifications for guest (target: 'all' only, no buyers/user leak, no imageDataUrl/readBy leak).
 * 2. GET /api/v1/notifications for authenticated user (IDOR protection: private notifs hidden from other users,
 *    buyers target visible only to actual buyers).
 * 3. POST /:id/read (cross-user personal notif -> 404/403 IDOR blocked) and POST /read-all (unreadCount === 0).
 * 4. GET /:id/image: X-Content-Type-Options: nosniff, cache headers, IDOR blocking of private images.
 * 5. POST /api/v1/admin/notifications/broadcast: requireAdmin RBAC (user/support/mod -> 403),
 *    javascript:/data: rejection in linkUrl, SVG/HTML/corrupted image rejection (400),
 *    valid PNG/WEBP acceptance, web/bot/both channels, DELETE /admin/notifications/:id.
 * 6. Service hooks: notification.service (notifyUserTopupConfirmed, broadcastNewProduct) &
 *    supportNotify.service (notifyBuyerStaffReply) -> WebNotification creation.
 */

/* eslint-disable no-console */
'use strict';

process.env.NODE_ENV = 'test';
process.env.BOT_TOKEN = 'secret_test_bot_token_123456:ABCDEF';
process.env.SUPERADMIN_IDS = '900001';
process.env.ADMIN_IDS = '900002';

const http = require('http');
const { Duplex, PassThrough } = require('stream');
const mongoose = require('mongoose');

// Models
const WebNotification = require('../src/models/WebNotification');
const User = require('../src/models/User');
const Order = require('../src/models/Order');
const Settings = require('../src/models/Settings');

// Services & Middlewares
const settingsCache = require('../src/services/settingsCache.service');
const notif = require('../src/services/notification.service');
const supportNotify = require('../src/services/supportNotify.service');
const { signUserToken } = require('../src/api/middlewares/auth.middleware');

// Express App
const app = require('../src/api/index');

let passed = 0;
let failed = 0;

const check = (cond, msg) => {
  if (cond) {
    console.log(`  [PASS] ${msg}`);
    passed += 1;
  } else {
    console.error(`  [FAIL] ${msg}`);
    failed += 1;
  }
};

// ─── In-memory Data Stores ───────────────────────────────────────────────────
const stores = {
  users: [],
  orders: [],
  notifications: [],
  settingsDoc: {
    webMaintenanceMode: false,
  },
};

const toPlain = (doc) => {
  if (!doc || typeof doc !== 'object') return doc;
  return typeof doc.toObject === 'function' ? doc.toObject({ getters: true }) : { ...doc };
};

const toDoc = (item) => {
  if (!item) return null;
  const doc = {
    ...item,
    toObject() {
      const copy = { ...this };
      delete copy.toObject;
      delete copy.save;
      return copy;
    },
    async save() {
      const idx = stores.notifications.findIndex((x) => String(x._id) === String(this._id));
      const plain = this.toObject ? this.toObject() : { ...this };
      if (idx >= 0) {
        stores.notifications[idx] = { ...stores.notifications[idx], ...plain };
      } else {
        stores.notifications.push(plain);
      }
      return this;
    },
  };
  return doc;
};

const matchSingleCond = (val, cond) => {
  if (cond && typeof cond === 'object' && !Array.isArray(cond) && !(cond instanceof Date) && !(cond instanceof mongoose.Types.ObjectId)) {
    if ('$in' in cond) {
      if (Array.isArray(val)) {
        return val.some((x) => cond.$in.some((c) => String(c) === String(x)));
      }
      return cond.$in.some((x) => String(x) === String(val));
    }
    if ('$ne' in cond) {
      if (Array.isArray(val)) {
        return !val.some((x) => String(x) === String(cond.$ne));
      }
      return String(val) !== String(cond.$ne);
    }
    if ('$gt' in cond) {
      if (val == null) return false;
      return cond.$gt instanceof Date || !isNaN(Date.parse(cond.$gt))
        ? new Date(val).getTime() > new Date(cond.$gt).getTime()
        : Number(val) > Number(cond.$gt);
    }
    if ('$gte' in cond) {
      if (val == null) return false;
      return cond.$gte instanceof Date || !isNaN(Date.parse(cond.$gte))
        ? new Date(val).getTime() >= new Date(cond.$gte).getTime()
        : Number(val) >= Number(cond.$gte);
    }
    if ('$lt' in cond) {
      if (val == null) return false;
      return cond.$lt instanceof Date || !isNaN(Date.parse(cond.$lt))
        ? new Date(val).getTime() < new Date(cond.$lt).getTime()
        : Number(val) < Number(cond.$lt);
    }
    if ('$lte' in cond) {
      if (val == null) return false;
      return cond.$lte instanceof Date || !isNaN(Date.parse(cond.$lte))
        ? new Date(val).getTime() <= new Date(cond.$lte).getTime()
        : Number(val) <= Number(cond.$lte);
    }
  }
  if (cond === null) return val === null || val === undefined;
  if (val instanceof mongoose.Types.ObjectId || cond instanceof mongoose.Types.ObjectId) {
    return String(val) === String(cond);
  }
  return String(val) === String(cond);
};

const matchesFilter = (doc, filter = {}) => {
  if (!filter || Object.keys(filter).length === 0) return true;
  for (const [k, v] of Object.entries(filter)) {
    if (k === '$and') {
      if (!Array.isArray(v) || !v.every((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    if (k === '$or') {
      if (!Array.isArray(v) || !v.some((sub) => matchesFilter(doc, sub))) return false;
      continue;
    }
    const val = doc[k];
    if (!matchSingleCond(val, v)) return false;
  }
  return true;
};

const applySort = (rows, sortSpec) => {
  if (!sortSpec) return rows;
  const entries = Object.entries(sortSpec);
  return [...rows].sort((a, b) => {
    for (const [k, dir] of entries) {
      const va = a[k];
      const vb = b[k];
      if (va === vb) continue;
      if (va instanceof Date || vb instanceof Date) {
        const da = new Date(va).getTime();
        const db = new Date(vb).getTime();
        if (da !== db) return dir < 0 ? db - da : da - db;
      }
      if (va > vb) return dir < 0 ? -1 : 1;
      if (va < vb) return dir < 0 ? 1 : -1;
    }
    return 0;
  });
};

const makeChainQuery = (getListFn, single = false) => {
  const state = {
    sortSpec: null,
    skipN: 0,
    limitN: null,
  };

  const execute = async () => {
    let rows = getListFn().map((d) => toPlain(d));
    if (state.sortSpec) rows = applySort(rows, state.sortSpec);
    if (state.skipN) rows = rows.slice(state.skipN);
    if (state.limitN != null) rows = rows.slice(0, state.limitN);
    return single ? (rows[0] ? toDoc(rows[0]) : null) : rows.map(toDoc);
  };

  const q = {
    select() { return q; },
    sort(s) { state.sortSpec = s; return q; },
    skip(n) { state.skipN = n || 0; return q; },
    limit(n) { state.limitN = n; return q; },
    lean() {
      return {
        then(resolve, reject) {
          execute().then((res) => {
            if (single) {
              resolve(res ? toPlain(res) : null);
            } else {
              resolve(res.map(toPlain));
            }
          }, reject);
        },
        cursor() {
          const rows = getListFn().map((d) => toPlain(d));
          async function* makeCursor() {
            for (const r of rows) {
              yield r;
            }
          }
          return makeCursor();
        },
      };
    },
    cursor() {
      const rows = getListFn().map((d) => toPlain(d));
      async function* makeCursor() {
        for (const r of rows) {
          yield r;
        }
      }
      return makeCursor();
    },
    then(resolve, reject) { return execute().then(resolve, reject); },
  };
  return q;
};

// ─── Install Model Stubs ────────────────────────────────────────────────────
WebNotification.find = (filter = {}) => makeChainQuery(() => stores.notifications.filter((n) => matchesFilter(n, filter)), false);
WebNotification.findOne = (filter = {}) => makeChainQuery(() => stores.notifications.filter((n) => matchesFilter(n, filter)), true);
WebNotification.findById = (id) => makeChainQuery(() => stores.notifications.filter((n) => String(n._id) === String(id)), true);
WebNotification.countDocuments = async (filter = {}) => stores.notifications.filter((n) => matchesFilter(n, filter)).length;

WebNotification.updateOne = async (filter, update) => {
  const n = stores.notifications.find((x) => matchesFilter(x, filter));
  if (n) {
    if (update?.$set) Object.assign(n, update.$set);
    if (update?.$addToSet) {
      for (const [k, v] of Object.entries(update.$addToSet)) {
        if (!Array.isArray(n[k])) n[k] = [];
        if (!n[k].some((x) => String(x) === String(v))) {
          n[k].push(v);
        }
      }
    }
    return { modifiedCount: 1 };
  }
  return { modifiedCount: 0 };
};

WebNotification.findByIdAndDelete = async (id) => {
  const idx = stores.notifications.findIndex((x) => String(x._id) === String(id));
  if (idx >= 0) {
    const removed = stores.notifications.splice(idx, 1)[0];
    return removed;
  }
  return null;
};

WebNotification.prototype.save = async function () {
  if (!this._id) {
    this._id = new mongoose.Types.ObjectId();
  }
  const plain = {
    _id: this._id,
    title: this.title || null,
    message: this.message,
    type: this.type || 'broadcast',
    target: this.target || 'all',
    recipientId: this.recipientId || null,
    channel: this.channel || 'web',
    linkUrl: this.linkUrl || null,
    linkLabel: this.linkLabel || null,
    imageDataUrl: this.imageDataUrl || null,
    createdBy: this.createdBy || null,
    readBy: Array.isArray(this.readBy) ? [...this.readBy] : [],
    stats: this.stats || { sent: 0, failed: 0, blocked: 0 },
    isActive: typeof this.isActive === 'boolean' ? this.isActive : true,
    createdAt: this.createdAt || new Date(),
  };
  const idx = stores.notifications.findIndex((x) => String(x._id) === String(this._id));
  if (idx >= 0) {
    stores.notifications[idx] = { ...stores.notifications[idx], ...plain };
  } else {
    stores.notifications.push(plain);
  }
  return this;
};

User.findOne = (filter = {}) => makeChainQuery(() => stores.users.filter((u) => matchesFilter(u, filter)), true);
User.findById = (id) => makeChainQuery(() => stores.users.filter((u) => String(u._id) === String(id)), true);
User.find = (filter = {}) => makeChainQuery(() => stores.users.filter((u) => matchesFilter(u, filter)), false);
User.countDocuments = async (filter = {}) => stores.users.filter((u) => matchesFilter(u, filter)).length;

User.updateOne = async (filter, update) => {
  const u = stores.users.find((x) => matchesFilter(x, filter));
  if (u && update?.$set) {
    Object.assign(u, update.$set);
    return { modifiedCount: 1 };
  }
  return { modifiedCount: 0 };
};

Order.exists = async (filter) => {
  const o = stores.orders.find((x) => matchesFilter(x, filter));
  return o ? { _id: o._id } : null;
};
Order.distinct = async (field) => {
  const vals = new Set();
  for (const o of stores.orders) {
    if (o[field]) vals.add(String(o[field]));
  }
  return Array.from(vals);
};

Settings.findOne = async () => ({ ...stores.settingsDoc });
settingsCache.getSettings = async () => ({ ...stores.settingsDoc });

// ─── Fake Telegram Bot Stub ─────────────────────────────────────────────────
const botCalls = {
  sendMessage: [],
  sendPhoto: [],
};

const fakeBot = {
  telegram: {
    sendMessage: async (chatId, text, extra) => {
      botCalls.sendMessage.push({ chatId, text, extra });
      return { message_id: 100 + botCalls.sendMessage.length };
    },
    sendPhoto: async (chatId, photo, extra) => {
      botCalls.sendPhoto.push({ chatId, photo, extra });
      return { message_id: 200 + botCalls.sendPhoto.length };
    },
  },
};

notif.setBot(fakeBot);
notif.getBotInstance = () => fakeBot;
supportNotify.setBot(fakeBot);

// ─── Image Buffers ──────────────────────────────────────────────────────────
// Valid 1x1 PNG Buffer
const VALID_PNG_BUF = Buffer.from(
  '89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2db40000000049454e44ae426082',
  'hex'
);
const VALID_PNG_DATA_URL = `data:image/png;base64,${VALID_PNG_BUF.toString('base64')}`;

// Valid 1x1 VP8 WEBP Buffer (offset 0..3: RIFF, offset 8..11: WEBP with 'E' 0x45 at offset 9)
const VALID_WEBP_BUF = Buffer.from(
  '524946461a00000057454250565038200e0000003001009d012a010001000020',
  'hex'
);
const VALID_WEBP_DATA_URL = `data:image/webp;base64,${VALID_WEBP_BUF.toString('base64')}`;

// Malicious / Invalid Images
const SVG_DATA_URL = `data:image/svg+xml;base64,${Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64')}`;
const SVG_SPOOFED_PNG_DATA_URL = `data:image/png;base64,${Buffer.from('<svg viewBox="0 0 100 100"></svg>').toString('base64')}`;
const HTML_SPOOFED_PNG_DATA_URL = `data:image/png;base64,${Buffer.from('<html><head></head><body><h1>Hacked</h1></body></html>').toString('base64')}`;

// ─── HTTP Request Helper ────────────────────────────────────────────────────
const requestApp = (method, pathUrl, { token = null, body = null, headers = {} } = {}) => {
  return new Promise((resolve) => {
    const sock = new Duplex({
      autoDestroy: false,
      read() {},
      write(_chunk, _enc, cb) { cb(); },
    });

    const req = new PassThrough({ autoDestroy: false });
    req.method = method.toUpperCase();
    req.url = pathUrl;
    req.httpVersion = '1.1';
    req.httpVersionMajor = 1;
    req.httpVersionMinor = 1;
    req.socket = sock;
    req.connection = sock;
    req.headers = { host: '127.0.0.1' };
    for (const [k, v] of Object.entries(headers)) {
      req.headers[k.toLowerCase()] = v;
    }
    if (token) {
      req.headers.authorization = `Bearer ${token}`;
    }

    let payloadBuf = null;
    if (body !== null && body !== undefined) {
      payloadBuf = Buffer.from(JSON.stringify(body), 'utf8');
      req.headers['content-type'] = 'application/json';
      req.headers['content-length'] = String(payloadBuf.length);
    }

    const res = new http.ServerResponse(req);
    res.assignSocket(sock);

    const bodyChunks = [];
    const origWrite = res.write.bind(res);
    const origEnd = res.end.bind(res);

    res.write = (chunk, encoding, cb) => {
      if (chunk) {
        bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8'));
      }
      return origWrite(chunk, encoding, cb);
    };

    res.end = (chunk, encoding, cb) => {
      if (chunk && typeof chunk !== 'function') {
        bodyChunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk, typeof encoding === 'string' ? encoding : 'utf8'));
      }
      return origEnd(chunk, encoding, cb);
    };

    res.on('finish', () => {
      const buf = Buffer.concat(bodyChunks);
      const resHeaders = {};
      for (const [k, v] of Object.entries(res.getHeaders())) {
        resHeaders[k.toLowerCase()] = Array.isArray(v) ? v.join(', ') : String(v);
      }
      const ct = resHeaders['content-type'] || '';
      let json = null;
      if (ct.includes('application/json')) {
        try {
          json = JSON.parse(buf.toString('utf8'));
        } catch (_) {}
      }
      resolve({
        status: res.statusCode,
        headers: resHeaders,
        body: json,
        raw: buf,
        text: buf.toString('utf8'),
      });
    });

    if (payloadBuf) req.end(payloadBuf);
    else req.end();
    app(req, res);
  });
};

// ─── Test Suite Execution ───────────────────────────────────────────────────
async function runTests() {
  console.log('=== Запуск тестов Web Notifications & Broadcasts API ===\n');

  // 1. Setup Test Users & Tokens
  const buyer1 = {
    _id: new mongoose.Types.ObjectId(),
    telegramId: 10001,
    username: 'buyer_one',
    role: 'user',
    balance: 150.0,
    isBanned: false,
    notificationsReadAt: null,
  };

  const user2 = {
    _id: new mongoose.Types.ObjectId(),
    telegramId: 10002,
    username: 'user_two',
    role: 'user',
    balance: 0.0,
    isBanned: false,
    notificationsReadAt: null,
  };

  const user3 = {
    _id: new mongoose.Types.ObjectId(),
    telegramId: 10003,
    username: 'user_three',
    role: 'user',
    balance: 0.0,
    isBanned: false,
    notificationsReadAt: null,
  };

  const supportStaff = {
    _id: new mongoose.Types.ObjectId(),
    telegramId: 20001,
    username: 'support_guy',
    role: 'support',
    isBanned: false,
  };

  const moderatorStaff = {
    _id: new mongoose.Types.ObjectId(),
    telegramId: 30001,
    username: 'mod_guy',
    role: 'moderator',
    isBanned: false,
  };

  const adminStaff = {
    _id: new mongoose.Types.ObjectId(),
    telegramId: 40001,
    username: 'admin_boss',
    role: 'admin',
    isBanned: false,
  };

  const superAdminStaff = {
    _id: new mongoose.Types.ObjectId(),
    telegramId: 900001,
    username: 'super_boss',
    role: 'superadmin',
    isBanned: false,
  };

  stores.users.push(buyer1, user2, user3, supportStaff, moderatorStaff, adminStaff, superAdminStaff);

  // buyer1 has completed order -> checkUserIsBuyer returns true
  stores.orders.push({
    _id: new mongoose.Types.ObjectId(),
    userId: buyer1._id,
    status: 'completed',
    amount: 25.0,
  });

  const tokens = {
    buyer1: signUserToken(buyer1),
    user2: signUserToken(user2),
    user3: signUserToken(user3),
    support: signUserToken(supportStaff),
    moderator: signUserToken(moderatorStaff),
    admin: signUserToken(adminStaff),
    superadmin: signUserToken(superAdminStaff),
  };

  // ── 1. GET /api/v1/notifications for Guest ────────────────────────────────
  console.log('1. Testing GET /api/v1/notifications for Guest:');

  const notifAll1 = {
    _id: new mongoose.Types.ObjectId(),
    title: 'Обновление маркета',
    message: 'Мы обновили каталог и добавили новые позиции!',
    type: 'broadcast',
    target: 'all',
    recipientId: null,
    channel: 'web',
    linkUrl: '/catalog',
    linkLabel: 'В каталог',
    imageDataUrl: VALID_PNG_DATA_URL,
    createdBy: adminStaff._id,
    readBy: [],
    isActive: true,
    createdAt: new Date(Date.now() - 50000),
  };

  const notifAll2 = {
    _id: new mongoose.Types.ObjectId(),
    title: 'Технические работы',
    message: 'Плановое обслуживание завершено.',
    type: 'system',
    target: 'all',
    recipientId: null,
    channel: 'web',
    linkUrl: null,
    linkLabel: null,
    imageDataUrl: null,
    createdBy: adminStaff._id,
    readBy: [],
    isActive: true,
    createdAt: new Date(Date.now() - 40000),
  };

  const notifBuyers = {
    _id: new mongoose.Types.ObjectId(),
    title: 'Эксклюзивная скидка для покупателей',
    message: 'Специальный промокод только для тех, кто уже совершал покупки!',
    type: 'promo',
    target: 'buyers',
    recipientId: null,
    channel: 'web',
    linkUrl: '/orders',
    linkLabel: 'Мои заказы',
    imageDataUrl: VALID_PNG_DATA_URL,
    createdBy: adminStaff._id,
    readBy: [],
    isActive: true,
    createdAt: new Date(Date.now() - 30000),
  };

  const notifUser1 = {
    _id: new mongoose.Types.ObjectId(),
    title: 'Авторизация в системе',
    message: 'Вы успешно вошли в аккаунт через Telegram WebApp',
    type: 'system',
    target: 'user',
    recipientId: buyer1._id,
    channel: 'web',
    linkUrl: '/orders',
    linkLabel: 'Заказы',
    imageDataUrl: VALID_PNG_DATA_URL,
    createdBy: null,
    readBy: [],
    isActive: true,
    createdAt: new Date(Date.now() - 20000),
  };

  const notifUser2 = {
    _id: new mongoose.Types.ObjectId(),
    title: 'Ответ поддержки',
    message: 'Оператор ответил на ваш тикет #102',
    type: 'system',
    target: 'user',
    recipientId: user2._id,
    channel: 'web',
    linkUrl: '/support',
    linkLabel: 'Тикет',
    imageDataUrl: null,
    createdBy: null,
    readBy: [],
    isActive: true,
    createdAt: new Date(Date.now() - 10000),
  };

  const notifInactive = {
    _id: new mongoose.Types.ObjectId(),
    title: 'Устаревшая акция',
    message: 'Эта новость отключена',
    type: 'promo',
    target: 'all',
    recipientId: null,
    channel: 'web',
    linkUrl: null,
    linkLabel: null,
    imageDataUrl: null,
    createdBy: adminStaff._id,
    readBy: [],
    isActive: false,
    createdAt: new Date(Date.now() - 60000),
  };

  stores.notifications.push(notifAll1, notifAll2, notifBuyers, notifUser1, notifUser2, notifInactive);

  const guestRes = await requestApp('GET', '/api/v1/notifications');
  check(guestRes.status === 200, 'GET /notifications for guest returns 200');
  check(guestRes.body?.success === true, 'Response has success: true');
  check(Array.isArray(guestRes.body?.notifications), 'Notifications is an array');
  check(guestRes.body.notifications.length === 2, `Guest receives only 2 public items (got ${guestRes.body?.notifications?.length})`);

  // Target 'all' only
  const allTargetsMatch = guestRes.body.notifications.every((n) => n.target === 'all');
  check(allTargetsMatch, 'Guest notifications strictly have target: "all"');

  // Verify NO buyers, NO user, NO inactive
  const containsBuyers = guestRes.body.notifications.some((n) => n.target === 'buyers');
  const containsUser = guestRes.body.notifications.some((n) => n.target === 'user');
  const containsInactive = guestRes.body.notifications.some((n) => String(n._id) === String(notifInactive._id));
  check(!containsBuyers, 'Guest receives NO notifications for buyers');
  check(!containsUser, 'Guest receives NO personal user notifications');
  check(!containsInactive, 'Guest receives NO deactivated (isActive: false) notifications');

  // Zero leaks of imageDataUrl and readBy
  const hasImageDataUrlLeak = guestRes.body.notifications.some((n) => 'imageDataUrl' in n);
  const hasReadByLeak = guestRes.body.notifications.some((n) => 'readBy' in n);
  const rawContainsBase64 = guestRes.text.includes('data:image/');
  check(!hasImageDataUrlLeak, 'Notifications list contains NO "imageDataUrl" field');
  check(!hasReadByLeak, 'Notifications list contains NO "readBy" field');
  check(!rawContainsBase64, 'Raw JSON response does not leak Base64 image payload');

  // hasImage and imageUrl presence
  const itemWithImage = guestRes.body.notifications.find((n) => String(n._id) === String(notifAll1._id));
  const itemWithoutImage = guestRes.body.notifications.find((n) => String(n._id) === String(notifAll2._id));
  check(itemWithImage?.hasImage === true, 'Notification with image has hasImage: true');
  check(itemWithImage?.imageUrl === `/api/v1/notifications/${notifAll1._id}/image`, 'Notification with image has valid imageUrl path');
  check(itemWithoutImage?.hasImage === false, 'Notification without image has hasImage: false');
  check(itemWithoutImage?.imageUrl === null, 'Notification without image has imageUrl: null');
  check(guestRes.body.unreadCount === 0, 'Guest unreadCount is 0');

  // ── 2. GET /api/v1/notifications for Authenticated Users (IDOR & Audience) ─
  console.log('\n2. Testing GET /api/v1/notifications for Authenticated Users:');

  // Buyer1: should see all (2) + buyers (1) + user1 personal (1) = 4 items. NOT user2 personal!
  const buyer1Res = await requestApp('GET', '/api/v1/notifications', { token: tokens.buyer1 });
  check(buyer1Res.status === 200, 'GET /notifications for buyer1 returns 200');
  check(buyer1Res.body?.notifications?.length === 4, `Buyer1 receives 4 notifications (got ${buyer1Res.body?.notifications?.length})`);

  const buyer1Ids = buyer1Res.body.notifications.map((n) => String(n._id));
  check(buyer1Ids.includes(String(notifAll1._id)), 'Buyer1 receives notifAll1');
  check(buyer1Ids.includes(String(notifAll2._id)), 'Buyer1 receives notifAll2');
  check(buyer1Ids.includes(String(notifBuyers._id)), 'Buyer1 receives notifBuyers (buyer audience)');
  check(buyer1Ids.includes(String(notifUser1._id)), 'Buyer1 receives own personal notifUser1');
  check(!buyer1Ids.includes(String(notifUser2._id)), 'Buyer1 CANNOT see User2 personal notification (IDOR Protection)');
  check(!buyer1Ids.includes(String(notifInactive._id)), 'Buyer1 CANNOT see deactivated notification');
  check(buyer1Res.body.unreadCount === 4, `Buyer1 initial unreadCount is 4 (got ${buyer1Res.body.unreadCount})`);
  check(buyer1Res.body.notifications.every((n) => n.isRead === false), 'All Buyer1 notifications have isRead: false initially');

  // User2 (non-buyer): should see all (2) + user2 personal (1) = 3 items. NOT buyers and NOT user1!
  const user2Res = await requestApp('GET', '/api/v1/notifications', { token: tokens.user2 });
  check(user2Res.status === 200, 'GET /notifications for user2 returns 200');
  check(user2Res.body?.notifications?.length === 3, `User2 receives 3 notifications (got ${user2Res.body?.notifications?.length})`);

  const user2Ids = user2Res.body.notifications.map((n) => String(n._id));
  check(user2Ids.includes(String(notifAll1._id)), 'User2 receives notifAll1');
  check(user2Ids.includes(String(notifAll2._id)), 'User2 receives notifAll2');
  check(user2Ids.includes(String(notifUser2._id)), 'User2 receives own personal notifUser2');
  check(!user2Ids.includes(String(notifBuyers._id)), 'Non-buyer User2 CANNOT see target: "buyers" notification');
  check(!user2Ids.includes(String(notifUser1._id)), 'User2 CANNOT see Buyer1 personal notification (IDOR Protection)');
  check(user2Res.body.unreadCount === 3, `User2 initial unreadCount is 3 (got ${user2Res.body.unreadCount})`);

  // User3 (no orders, no personal): should see only all (2) = 2 items
  const user3Res = await requestApp('GET', '/api/v1/notifications', { token: tokens.user3 });
  check(user3Res.status === 200 && user3Res.body?.notifications?.length === 2, 'User3 (non-buyer, no personal) receives only 2 target: "all" notifications');
  check(user3Res.body.unreadCount === 2, 'User3 unreadCount is 2');

  // ── 3. POST /:id/read & POST /read-all (IDOR & Read States) ────────────────
  console.log('\n3. Testing POST /:id/read & POST /read-all:');

  // Guest cannot mark read
  const guestReadRes = await requestApp('POST', `/api/v1/notifications/${notifAll1._id}/read`);
  check(guestReadRes.status === 401, 'Guest calling POST /:id/read is rejected (401)');

  // Buyer1 marks own personal notification (notifUser1) as read -> 200 OK
  const buyer1ReadOwn = await requestApp('POST', `/api/v1/notifications/${notifUser1._id}/read`, { token: tokens.buyer1 });
  check(buyer1ReadOwn.status === 200 && buyer1ReadOwn.body?.success === true, 'Buyer1 marks own personal notification as read (200)');

  // Buyer1 checks notifications: notifUser1 is now isRead: true, unreadCount === 3
  const buyer1AfterOwnRead = await requestApp('GET', '/api/v1/notifications', { token: tokens.buyer1 });
  check(buyer1AfterOwnRead.body.unreadCount === 3, `Buyer1 unreadCount decremented to 3 (got ${buyer1AfterOwnRead.body.unreadCount})`);
  const n1Check = buyer1AfterOwnRead.body.notifications.find((n) => String(n._id) === String(notifUser1._id));
  check(n1Check?.isRead === true, 'notifUser1 has isRead: true for Buyer1');

  // IDOR Protection: Buyer1 tries to mark User2 personal notification (notifUser2) as read -> 404/403
  const buyer1ReadOther = await requestApp('POST', `/api/v1/notifications/${notifUser2._id}/read`, { token: tokens.buyer1 });
  check(buyer1ReadOther.status === 404 || buyer1ReadOther.status === 403, `Buyer1 marking User2 personal notification is blocked (${buyer1ReadOther.status})`);
  check(buyer1ReadOther.body?.error === 'NOT_FOUND' || buyer1ReadOther.body?.error === 'FORBIDDEN', 'Error code indicates not found or forbidden');

  // Non-buyer User2 tries to mark target: "buyers" notification as read -> 404/403
  const user2ReadBuyers = await requestApp('POST', `/api/v1/notifications/${notifBuyers._id}/read`, { token: tokens.user2 });
  check(user2ReadBuyers.status === 404 || user2ReadBuyers.status === 403, `Non-buyer User2 marking "buyers" notification is blocked (${user2ReadBuyers.status})`);

  // Buyer1 marks target: "all" (notifAll1) as read -> 200 OK
  const buyer1ReadAll1 = await requestApp('POST', `/api/v1/notifications/${notifAll1._id}/read`, { token: tokens.buyer1 });
  check(buyer1ReadAll1.status === 200, 'Buyer1 marks public notifAll1 as read (200)');

  // User2 still sees notifAll1 as unread
  const user2CheckAll1 = await requestApp('GET', '/api/v1/notifications', { token: tokens.user2 });
  const user2ItemAll1 = user2CheckAll1.body.notifications.find((n) => String(n._id) === String(notifAll1._id));
  check(user2ItemAll1?.isRead === false, 'User2 still sees notifAll1 as isRead: false (isolated user reads)');
  check(user2CheckAll1.body.unreadCount === 3, 'User2 unreadCount remains 3');

  // Buyer1 calls POST /read-all
  const readAllRes = await requestApp('POST', '/api/v1/notifications/read-all', { token: tokens.buyer1 });
  check(readAllRes.status === 200 && readAllRes.body?.success === true, 'POST /read-all returns 200 OK');

  // Buyer1 unreadCount is now 0 and all items have isRead: true
  const buyer1AfterReadAll = await requestApp('GET', '/api/v1/notifications', { token: tokens.buyer1 });
  check(buyer1AfterReadAll.body.unreadCount === 0, `Buyer1 unreadCount is now 0 (got ${buyer1AfterReadAll.body.unreadCount})`);
  check(buyer1AfterReadAll.body.notifications.every((n) => n.isRead === true), 'All Buyer1 notifications now have isRead: true');

  // User2 is NOT affected by Buyer1 calling read-all
  const user2AfterOtherReadAll = await requestApp('GET', '/api/v1/notifications', { token: tokens.user2 });
  check(user2AfterOtherReadAll.body.unreadCount === 3, `User2 unreadCount unaffected by Buyer1 read-all (got ${user2AfterOtherReadAll.body.unreadCount})`);

  // ── 4. GET /:id/image: Headers & Access Control ───────────────────────────
  console.log('\n4. Testing GET /api/v1/notifications/:id/image:');

  // Guest fetches image of public notifAll1 -> 200 OK, nosniff, PNG binary
  const guestImgRes = await requestApp('GET', `/api/v1/notifications/${notifAll1._id}/image`);
  check(guestImgRes.status === 200, 'Guest can fetch image for target: "all" (200)');
  check(guestImgRes.headers['x-content-type-options'] === 'nosniff', 'Response has X-Content-Type-Options: nosniff header');
  check(guestImgRes.headers['content-type'] === 'image/png', 'Response Content-Type is image/png');
  check(guestImgRes.headers['cache-control'] === 'public, max-age=86400', 'Public notification image has Cache-Control: public, max-age=86400');
  check(Buffer.isBuffer(guestImgRes.raw) && guestImgRes.raw.equals(VALID_PNG_BUF), 'Returned binary buffer matches VALID_PNG_BUF exactly');

  // Guest attempts to fetch image of target: "buyers" -> 404 (forbidden for guest)
  const guestBuyersImgRes = await requestApp('GET', `/api/v1/notifications/${notifBuyers._id}/image`);
  check(guestBuyersImgRes.status === 404, 'Guest fetching image of target: "buyers" is blocked (404)');

  // Guest attempts to fetch image of personal notifUser1 -> 404 (forbidden for guest)
  const guestUserImgRes = await requestApp('GET', `/api/v1/notifications/${notifUser1._id}/image`);
  check(guestUserImgRes.status === 404, 'Guest fetching image of personal notification is blocked (404)');

  // IDOR Protection: User2 attempts to fetch image of Buyer1 personal notifUser1 -> 404
  const user2ImgRes = await requestApp('GET', `/api/v1/notifications/${notifUser1._id}/image`, { token: tokens.user2 });
  check(user2ImgRes.status === 404, 'User2 fetching Buyer1 personal image is blocked with 404 (IDOR Protection)');

  // Buyer1 fetches own personal image -> 200 OK, nosniff, private no-store
  const buyer1OwnImgRes = await requestApp('GET', `/api/v1/notifications/${notifUser1._id}/image`, { token: tokens.buyer1 });
  check(buyer1OwnImgRes.status === 200, 'Buyer1 fetches own personal notification image (200)');
  check(buyer1OwnImgRes.headers['x-content-type-options'] === 'nosniff', 'Buyer1 image response has X-Content-Type-Options: nosniff');
  check(buyer1OwnImgRes.headers['cache-control'] === 'private, no-store', 'Personal notification image has Cache-Control: private, no-store');
  check(buyer1OwnImgRes.raw.equals(VALID_PNG_BUF), 'Buyer1 image matches original PNG buffer');

  // Buyer1 (actual buyer) fetches image of target: "buyers" -> 200 OK, private no-store
  const buyer1BuyersImgRes = await requestApp('GET', `/api/v1/notifications/${notifBuyers._id}/image`, { token: tokens.buyer1 });
  check(buyer1BuyersImgRes.status === 200, 'Buyer1 fetches image of target: "buyers" (200)');
  check(buyer1BuyersImgRes.headers['x-content-type-options'] === 'nosniff', 'Buyers image response has nosniff');
  check(buyer1BuyersImgRes.headers['cache-control'] === 'private, no-store', 'Buyers image response has Cache-Control: private, no-store');

  // Non-buyer User2 attempts to fetch image of target: "buyers" -> 404
  const user2BuyersImgRes = await requestApp('GET', `/api/v1/notifications/${notifBuyers._id}/image`, { token: tokens.user2 });
  check(user2BuyersImgRes.status === 404, 'Non-buyer User2 fetching image of target: "buyers" is blocked (404)');

  // Invalid ObjectId -> 404
  const invalidIdImg = await requestApp('GET', '/api/v1/notifications/not-an-id/image');
  check(invalidIdImg.status === 404, 'Invalid notification ID returns 404');

  // Notification without image -> 404
  const noImgRes = await requestApp('GET', `/api/v1/notifications/${notifAll2._id}/image`);
  check(noImgRes.status === 404, 'Notification without image returns 404');

  // ── 5. Admin Broadcasts & RBAC (POST /api/v1/admin/notifications/broadcast) ─
  console.log('\n5. Testing Admin Broadcasts RBAC, Link Validation & Image Filters:');

  // 5.1 RBAC Enforcement
  const guestBroadcast = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    body: { message: 'Тест' },
  });
  check(guestBroadcast.status === 401, 'Guest is blocked from /admin/notifications/broadcast (401)');

  const userBroadcast = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.buyer1,
    body: { message: 'Тест' },
  });
  check(userBroadcast.status === 403, 'Regular user is blocked from /admin/notifications/broadcast (403)');

  const supportBroadcast = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.support,
    body: { message: 'Тест' },
  });
  check(supportBroadcast.status === 403, 'Support staff is blocked from /admin/notifications/broadcast (403)');

  const modBroadcast = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.moderator,
    body: { message: 'Тест' },
  });
  check(modBroadcast.status === 403, 'Moderator staff is blocked from /admin/notifications/broadcast (403)');

  // 5.2 Link URL Validation & Security (Reject javascript:, data:, //evil.com, accept safe URLs)
  const jsLink = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.admin,
    body: {
      message: 'Опасная ссылка',
      linkUrl: 'javascript:alert(document.cookie)',
    },
  });
  check(jsLink.status === 400 && jsLink.body?.error === 'INVALID_LINK_URL', 'Reject linkUrl: "javascript:alert(...)" with 400 INVALID_LINK_URL');

  const jsEncodedLink = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.admin,
    body: {
      message: 'Опасная ссылка XSS',
      linkUrl: 'javascript:/*--></title></style>*/<script>alert(1)</script>',
    },
  });
  check(jsEncodedLink.status === 400 && jsEncodedLink.body?.error === 'INVALID_LINK_URL', 'Reject complex javascript: injection with 400 INVALID_LINK_URL');

  const dataUriLink = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.admin,
    body: {
      message: 'Опасный data: URI',
      linkUrl: 'data:text/html;base64,PHNjcmlwdD5hbGVydCgxKTwvc2NyaXB0Pg==',
    },
  });
  check(dataUriLink.status === 400 && dataUriLink.body?.error === 'INVALID_LINK_URL', 'Reject linkUrl: "data:text/html,..." with 400 INVALID_LINK_URL');

  const protocolRelativeLink = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.admin,
    body: {
      message: 'Протокол-относительная ссылка',
      linkUrl: '//evil.com/phish',
    },
  });
  check(protocolRelativeLink.status === 400 && protocolRelativeLink.body?.error === 'INVALID_LINK_URL', 'Reject protocol-relative "//evil.com" with 400 INVALID_LINK_URL');

  const backslashRelativeLink = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.admin,
    body: {
      message: 'Обратный слэш',
      linkUrl: '/\\evil.com',
    },
  });
  check(backslashRelativeLink.status === 400 && backslashRelativeLink.body?.error === 'INVALID_LINK_URL', 'Reject "/\\evil.com" with 400 INVALID_LINK_URL');

  const whitespaceLink = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.admin,
    body: {
      message: 'Ссылка с пробелом',
      linkUrl: 'https://example.com/bad url',
    },
  });
  check(whitespaceLink.status === 400 && whitespaceLink.body?.error === 'INVALID_LINK_URL', 'Reject link with whitespaces with 400 INVALID_LINK_URL');

  // 5.3 Image Validation (Reject SVG, HTML, malformed base64; accept PNG, WEBP)
  const svgImgRes = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.admin,
    body: {
      message: 'Рассылка с SVG',
      imageDataUrl: SVG_DATA_URL,
    },
  });
  check(svgImgRes.status === 400 && svgImgRes.body?.error === 'INVALID_IMAGE_DATA', 'Reject SVG Data URL with 400 INVALID_IMAGE_DATA');

  const spoofedSvgRes = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.admin,
    body: {
      message: 'SVG с заголовком PNG',
      imageDataUrl: SVG_SPOOFED_PNG_DATA_URL,
    },
  });
  check(spoofedSvgRes.status === 400 && spoofedSvgRes.body?.error === 'INVALID_IMAGE_DATA', 'Reject SVG disguised as image/png with 400 INVALID_IMAGE_DATA');

  const spoofedHtmlRes = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.admin,
    body: {
      message: 'HTML с заголовком PNG',
      imageDataUrl: HTML_SPOOFED_PNG_DATA_URL,
    },
  });
  check(spoofedHtmlRes.status === 400 && spoofedHtmlRes.body?.error === 'INVALID_IMAGE_DATA', 'Reject HTML disguised as image/png with 400 INVALID_IMAGE_DATA');

  const malformedB64 = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.admin,
    body: {
      message: 'Невалидный base64',
      imageDataUrl: 'data:image/png;base64,!!!NOT_BASE_64***',
    },
  });
  check(malformedB64.status === 400 && malformedB64.body?.error === 'INVALID_IMAGE_DATA', 'Reject invalid base64 characters with 400 INVALID_IMAGE_DATA');

  // Accept valid PNG
  const validPngBroadcast = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.admin,
    body: {
      title: 'Большая распродажа',
      message: 'Скидки до 50% на все категории!',
      type: 'promo',
      channel: 'web',
      target: 'all',
      linkUrl: '/catalog?sale=1',
      linkLabel: 'В каталог',
      imageDataUrl: VALID_PNG_DATA_URL,
    },
  });
  check(validPngBroadcast.status === 200 && validPngBroadcast.body?.success === true, 'Admin broadcast with valid PNG returns 200 OK');
  check(validPngBroadcast.body?.notification?.hasImage === true, 'Created notification has hasImage: true');
  check(Boolean(validPngBroadcast.body?.notification?.imageUrl), 'Created notification has imageUrl');
  check(validPngBroadcast.body?.notification?.title === 'Большая распродажа', 'Created notification title saved accurately');

  // Accept valid WEBP
  const validWebpBroadcast = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.admin,
    body: {
      title: 'WEBP новость',
      message: 'Современный формат баннера',
      type: 'broadcast',
      channel: 'web',
      target: 'all',
      linkUrl: 'https://tigmarket.com/news',
      linkLabel: 'Читать',
      imageDataUrl: VALID_WEBP_DATA_URL,
    },
  });
  check(validWebpBroadcast.status === 200 && validWebpBroadcast.body?.success === true, 'Admin broadcast with valid WEBP returns 200 OK');
  check(validWebpBroadcast.body?.notification?.hasImage === true, 'WEBP notification has hasImage: true');

  // 5.4 Channels: web / bot / both
  botCalls.sendMessage = [];
  botCalls.sendPhoto = [];

  // Channel 'web': DB only, 0 telegram bot calls
  const webOnlyRes = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.admin,
    body: {
      title: 'Только Web',
      message: 'Сообщение для сайта',
      channel: 'web',
      target: 'all',
    },
  });
  check(webOnlyRes.status === 200, 'channel: "web" succeeds (200)');
  check(Boolean(webOnlyRes.body?.notification?._id), 'channel: "web" creates notification document in DB');
  check(botCalls.sendMessage.length === 0 && botCalls.sendPhoto.length === 0, 'channel: "web" triggers ZERO Telegram bot calls');

  // Channel 'bot': Telegram only, does not create web notification doc
  const initialNotifCount = stores.notifications.length;
  const botOnlyRes = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.admin,
    body: {
      title: 'Только Бот',
      message: 'Сообщение в Telegram',
      channel: 'bot',
      target: 'all',
    },
  });
  check(botOnlyRes.status === 200, 'channel: "bot" succeeds (200)');
  check(botOnlyRes.body?.notification === null, 'channel: "bot" does NOT create web notification doc (notification: null)');
  check(stores.notifications.length === initialNotifCount, 'DB notifications count unchanged for channel: "bot"');
  check(botCalls.sendMessage.length > 0, `channel: "bot" triggered ${botCalls.sendMessage.length} Telegram sendMessage calls`);

  // Channel 'both': DB AND Telegram bot calls
  botCalls.sendMessage = [];
  botCalls.sendPhoto = [];
  const bothRes = await requestApp('POST', '/api/v1/admin/notifications/broadcast', {
    token: tokens.admin,
    body: {
      title: 'Сайт и Бот',
      message: 'Кросс-канальная рассылка',
      channel: 'both',
      target: 'all',
      imageDataUrl: VALID_PNG_DATA_URL,
    },
  });
  check(bothRes.status === 200, 'channel: "both" succeeds (200)');
  check(Boolean(bothRes.body?.notification?._id), 'channel: "both" creates DB notification document');
  check(botCalls.sendPhoto.length > 0, `channel: "both" with image triggered ${botCalls.sendPhoto.length} Telegram sendPhoto calls`);

  // 5.5 Admin History & DELETE /admin/notifications/:id
  const adminListRes = await requestApp('GET', '/api/v1/admin/notifications', { token: tokens.admin });
  check(adminListRes.status === 200, 'Admin can GET /api/v1/admin/notifications (200)');
  check(Array.isArray(adminListRes.body?.notifications), 'Admin history returns notifications array');
  check(adminListRes.body.notifications.length > 0, 'Admin history contains broadcast items');
  check(!adminListRes.text.includes('data:image/'), 'Admin history does not leak raw Base64 data');

  const createdNotifId = validPngBroadcast.body.notification._id;

  // Regular user cannot delete
  const userDelRes = await requestApp('DELETE', `/api/v1/admin/notifications/${createdNotifId}`, { token: tokens.buyer1 });
  check(userDelRes.status === 403, 'Regular user blocked from DELETE /admin/notifications/:id (403)');

  // Admin soft-delete
  const adminSoftDel = await requestApp('DELETE', `/api/v1/admin/notifications/${createdNotifId}`, { token: tokens.admin });
  check(adminSoftDel.status === 200 && adminSoftDel.body?.success === true, 'Admin soft-deletes notification (200)');

  // Deactivated notification disappears from user list
  const userCheckAfterDel = await requestApp('GET', '/api/v1/notifications', { token: tokens.buyer1 });
  const stillVisible = userCheckAfterDel.body.notifications.some((n) => String(n._id) === String(createdNotifId));
  check(!stillVisible, 'Soft-deleted notification is hidden from client GET /notifications');

  // Deactivated notification is hidden from admin list by default, but returned with ?includeInactive=true
  const adminListAfterSoft = await requestApp('GET', '/api/v1/admin/notifications', { token: tokens.admin });
  const inAdminDefault = adminListAfterSoft.body.notifications.some((n) => String(n._id) === String(createdNotifId));
  check(!inAdminDefault, 'Soft-deleted notification is hidden from default GET /admin/notifications');

  const adminListWithInactive = await requestApp('GET', '/api/v1/admin/notifications?includeInactive=true', { token: tokens.admin });
  const inAdminIncludeInactive = adminListWithInactive.body.notifications.some((n) => String(n._id) === String(createdNotifId));
  check(inAdminIncludeInactive, 'Soft-deleted notification is included in GET /admin/notifications?includeInactive=true');

  // Admin hard-delete
  const adminHardDel = await requestApp('DELETE', `/api/v1/admin/notifications/${createdNotifId}?hard=true`, { token: tokens.admin });
  check(adminHardDel.status === 200 && adminHardDel.body?.message?.includes('полностью удалено'), 'Admin hard-deletes notification (?hard=true)');
  const existsInDb = stores.notifications.some((n) => String(n._id) === String(createdNotifId));
  check(!existsInDb, 'Notification is completely removed from DB after hard delete');

  // ── 6. Verification of Service Hooks ──────────────────────────────────────
  console.log('\n6. Testing Service Hooks Integration (notification.service & supportNotify.service):');

  // 6.1 notification.service.notifyUserTopupConfirmed -> WebNotification
  const notifCountBeforeTopup = stores.notifications.length;
  await notif.notifyUserTopupConfirmed(buyer1, 50.0);

  const topupNotif = stores.notifications.find(
    (n) => n.target === 'user' && String(n.recipientId) === String(buyer1._id) && n.title === 'Пополнение баланса'
  );
  check(Boolean(topupNotif), 'notifyUserTopupConfirmed creates WebNotification for user');
  check(topupNotif?.type === 'system', 'Topup notification has type: "system"');
  check(topupNotif?.linkUrl === '/topup', 'Topup notification has linkUrl: "/topup"');
  check(topupNotif?.linkLabel === 'Кошелёк', 'Topup notification has linkLabel: "Кошелёк"');
  check(topupNotif?.message?.includes('$50.00'), 'Topup notification message includes "$50.00"');
  check(stores.notifications.length > notifCountBeforeTopup, 'WebNotification store grew by 1 after topup hook');

  // Also test notifyUserOrderCompleted
  const mockOrder = { _id: new mongoose.Types.ObjectId() };
  const mockProduct = { _id: new mongoose.Types.ObjectId(), name: 'NordVPN Key' };
  await notif.notifyUserOrderCompleted(buyer1, mockOrder, mockProduct, ['KEY-123']);

  const orderCompletedNotif = stores.notifications.find(
    (n) => n.target === 'user' && String(n.recipientId) === String(buyer1._id) && n.title === 'Заказ выполнен'
  );
  check(Boolean(orderCompletedNotif), 'notifyUserOrderCompleted creates WebNotification for user');
  check(orderCompletedNotif?.linkUrl === '/orders', 'Order completed notification has linkUrl: "/orders"');
  check(orderCompletedNotif?.linkLabel === 'Мои заказы', 'Order completed notification has linkLabel: "Мои заказы"');

  // 6.2 notification.service.broadcastNewProduct (Flash Sale & Promo) -> WebNotification
  const mockProductFlash = {
    _id: new mongoose.Types.ObjectId(),
    name: 'ChatGPT Plus Premium',
    icon: '⚡',
    price: 19.99,
    categoryId: new mongoose.Types.ObjectId(),
    flashSale: {
      enabled: true,
      expiresAt: new Date(Date.now() + 3600000), // active
    },
  };

  await notif.broadcastNewProduct(mockProductFlash, 15, 'all');

  const flashNotif = stores.notifications.find(
    (n) => n.type === 'flash_sale' && n.title?.includes('Flash Sale') && n.title?.includes('ChatGPT Plus Premium')
  );
  check(Boolean(flashNotif), 'broadcastNewProduct with Flash Sale creates WebNotification with type: "flash_sale"');
  check(flashNotif?.target === 'all', 'Flash sale notification has target: "all"');
  check(flashNotif?.channel === 'both', 'Flash sale notification has channel: "both"');
  check(flashNotif?.linkUrl === `/?category=${mockProductFlash.categoryId}`, 'Flash sale notification links to category');

  // Promo for buyers only
  const mockProductPromo = {
    _id: new mongoose.Types.ObjectId(),
    name: 'Spotify Family Invite',
    icon: '🎵',
    price: 4.99,
    categoryId: new mongoose.Types.ObjectId(),
    flashSale: { enabled: false },
  };

  await notif.broadcastNewProduct(mockProductPromo, 5, 'buyers');

  const promoBuyersNotif = stores.notifications.find(
    (n) => n.type === 'promo' && n.target === 'buyers' && n.title?.includes('Spotify Family Invite')
  );
  check(Boolean(promoBuyersNotif), 'broadcastNewProduct for buyers creates WebNotification with target: "buyers"');
  check(promoBuyersNotif?.type === 'promo', 'Product promo has type: "promo"');

  // Segment 'vip' maps to target: "buyers"
  const mockProductVip = {
    _id: new mongoose.Types.ObjectId(),
    name: 'VIP Discord Token',
    icon: '💎',
    price: 9.99,
    categoryId: new mongoose.Types.ObjectId(),
    flashSale: { enabled: false },
  };
  await notif.broadcastNewProduct(mockProductVip, 3, 'vip');
  const vipNotif = stores.notifications.find(
    (n) => n.title?.includes('VIP Discord Token')
  );
  check(vipNotif?.target === 'buyers', 'broadcastNewProduct for "vip" segment maps to target: "buyers"');

  // 6.3 supportNotify.service.notifyBuyerStaffReply -> WebNotification
  const mockTicket = {
    _id: new mongoose.Types.ObjectId(),
    ticketNumber: 'SUP-4040',
    userId: buyer1,
    telegramId: buyer1.telegramId,
  };
  const mockStaff = supportStaff;
  const mockMsg = {
    text: 'Здравствуйте! Ваш цифровой ключ обновлён в заказе.',
  };

  await supportNotify.notifyBuyerStaffReply(mockTicket, mockStaff, mockMsg);

  const supportReplyNotif = stores.notifications.find(
    (n) => n.target === 'user' && String(n.recipientId) === String(buyer1._id) && n.title?.includes('SUP-4040')
  );
  check(Boolean(supportReplyNotif), 'notifyBuyerStaffReply creates WebNotification for ticket owner');
  check(supportReplyNotif?.message?.includes('Ваш цифровой ключ обновлён'), 'WebNotification contains staff reply text');
  check(supportReplyNotif?.linkUrl === null, 'WebNotification linkUrl is null (no dead /support staff link)');
  check(supportReplyNotif?.linkLabel === null, 'WebNotification linkLabel is null');
  check(supportReplyNotif?.type === 'system', 'Support notification has type: "system"');

  // ── Final Summary ─────────────────────────────────────────────────────────
  console.log(`\n=== SUMMARY: ${passed} passed, ${failed} failed ===`);
  if (failed > 0) {
    process.exit(1);
  }
}

runTests().catch((err) => {
  console.error('Unhandled test runner error:', err);
  process.exit(1);
});
