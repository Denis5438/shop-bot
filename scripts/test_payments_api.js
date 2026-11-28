const assert = require('assert');
const mongoose = require('mongoose');

// Mock data stores
const invoices = [];
const topupRequests = [];
const users = [];

// Stubs for Models and Services
const BybitInvoice = require('../src/models/BybitInvoice');
const TopupRequest = require('../src/models/TopupRequest');
const User = require('../src/models/User');
const Settings = require('../src/models/Settings');
const settingsCache = require('../src/services/settingsCache.service');
const topupScene = require('../src/bot/scenes/topup.scene');
const bybitUidService = require('../src/services/bybitUidPayment.service');
const plategaService = require('../src/services/platega.service');
const currencyService = require('../src/services/currency.service');
const notif = require('../src/services/notification.service');
const { signUserToken } = require('../src/api/middlewares/auth.middleware');

// Setup Settings Cache Stub
let currentSettings = {
  bybitUid: '547343159',
  bybitTrc20Address: 'TX11111111111111111111111111111111',
  bybitBep20Address: '0x2222222222222222222222222222222222222222',
  tonAddress: 'EQ3333333333333333333333333333333333333333333333',
  plategaEnabled: true,
  bybitEnabled: true,
  cardNumber: '4276123456784242',
  cardHolder: 'IVAN IVANOV',
  webCardEnabled: true,
  webMaintenanceMode: false,
};

settingsCache.getSettings = async () => ({ ...currentSettings });

topupScene.handlePlategaWebhook = async () => ({ status: 'ok', credited: true });
notif.notifyAdminTopupRequest = async () => true;

// Setup User Stub
User.findOne = async (filter) => {
  return users.find((u) => u.telegramId === filter.telegramId) || null;
};
User.findById = (id) => {
  const u = users.find((x) => String(x._id) === String(id));
  return {
    lean: async () => (u ? { ...u } : null),
    then: (resolve) => resolve(u || null),
  };
};

// Setup Currency Stub
currencyService.getRate = () => 92.5;
currencyService.toRub = (usdt) => Math.round(usdt * 92.5);

// Setup BybitInvoice stubs
BybitInvoice.findById = (id) => {
  const inv = invoices.find((i) => String(i._id) === String(id));
  return {
    lean: async () => (inv ? { ...inv } : null),
    then: (resolve) => resolve(inv || null),
  };
};

BybitInvoice.findOne = (filter) => {
  const inv = invoices.find((i) => {
    if (filter._id && String(i._id) !== String(filter._id)) return false;
    if (filter.txId && i.txId !== filter.txId) return false;
    return true;
  });
  return {
    lean: async () => (inv ? { ...inv } : null),
    then: (resolve) => resolve(inv || null),
  };
};

BybitInvoice.prototype.save = async function () {
  const existingIdx = invoices.findIndex((i) => String(i._id) === String(this._id));
  if (existingIdx >= 0) invoices[existingIdx] = this;
  else invoices.push(this);
  return this;
};

// Setup TopupRequest stubs
TopupRequest.findById = (id) => {
  const req = topupRequests.find((r) => String(r._id) === String(id));
  return {
    lean: async () => (req ? (req.toObject ? req.toObject() : { ...req }) : null),
    then: (resolve) => resolve(req || null),
  };
};

TopupRequest.findOne = (filter) => {
  const req = topupRequests.find((r) => {
    const obj = r.toObject ? r.toObject() : r;
    if (filter._id && String(obj._id) !== String(filter._id)) return false;
    if (filter.txid && obj.txid !== filter.txid) return false;
    if (filter.paymentId && obj.paymentId !== filter.paymentId) return false;
    if (filter.receiptHash && obj.receiptHash !== filter.receiptHash) return false;
    if (filter.userId && String(obj.userId) !== String(filter.userId)) return false;
    if (filter.method && obj.method !== filter.method) return false;
    if (filter.status) {
      if (filter.status.$in && !filter.status.$in.includes(obj.status)) return false;
      else if (typeof filter.status === 'string' && obj.status !== filter.status) return false;
    }
    if (filter.amount) {
      if (filter.amount.$gte !== undefined && obj.amount < filter.amount.$gte) return false;
      if (filter.amount.$lte !== undefined && obj.amount > filter.amount.$lte) return false;
    }
    return true;
  });
  return {
    lean: async () => (req ? (req.toObject ? req.toObject() : { ...req }) : null),
    then: (resolve) => resolve(req || null),
  };
};

TopupRequest.countDocuments = async (filter = {}) => {
  return topupRequests.filter((r) => {
    const obj = r.toObject ? r.toObject() : r;
    if (filter.userId && String(obj.userId) !== String(filter.userId)) return false;
    if (filter.method && obj.method !== filter.method) return false;
    if (filter.status && obj.status !== filter.status) return false;
    return true;
  }).length;
};

TopupRequest.prototype.save = async function () {
  const existingIdx = topupRequests.findIndex((r) => String(r._id) === String(this._id));
  if (existingIdx >= 0) topupRequests[existingIdx] = this;
  else topupRequests.push(this);
  return this;
};

// Setup Bybit Service Stubs
bybitUidService.createInvoice = async ({ userId, baseAmount, orderId }) => {
  const inv = {
    _id: new mongoose.Types.ObjectId(),
    invoiceNumber: `INV-${Date.now()}`,
    userId,
    orderId: orderId || null,
    baseAmount,
    exactAmount: Number((baseAmount + 0.0037).toFixed(4)),
    adminUid: '547343159',
    status: 'pending',
    expiresAt: new Date(Date.now() + 15 * 60 * 1000),
    createdAt: new Date(),
    save: async function () { return this; },
  };
  invoices.push(inv);
  return inv;
};

bybitUidService.cancelInvoice = async (invoiceId) => {
  const inv = invoices.find((i) => String(i._id) === String(invoiceId));
  if (inv) inv.status = 'cancelled';
  return inv;
};

bybitUidService.checkInvoice = async (invoiceId) => {
  const inv = invoices.find((i) => String(i._id) === String(invoiceId));
  return { matched: false, status: inv?.status || 'pending' };
};

// Setup Platega Service Stubs
plategaService.createPayment = async ({ amountRub, payload }) => {
  return {
    transactionId: `plt_tx_${Date.now()}`,
    payUrl: `https://pay.platega.io/process/${payload}`,
  };
};

plategaService.verifyWebhookHeaders = async (headers) => {
  return headers['x-merchantid'] === 'valid_merchant';
};

// Import Router
const { paymentsRouter } = require('../src/api/routes/payments.routes');

// Helper to invoke Express Router directly
const invokeRoute = (router, method, url, { body = {}, query = {}, headers = {}, user = null } = {}) => {
  return new Promise((resolve) => {
    const [pathOnly, queryString] = url.split('?');
    const parsedQuery = { ...query };
    if (queryString) {
      const qParams = new URLSearchParams(queryString);
      for (const [k, v] of qParams.entries()) {
        parsedQuery[k] = v;
      }
    }

    const req = {
      method: method.toUpperCase(),
      url: pathOnly,
      originalUrl: url,
      headers: { host: 'localhost', ...headers },
      cookies: {},
      query: parsedQuery,
      params: {},
      body: { ...body },
      user: user,
    };

    const res = {
      statusCode: 200,
      headers: {},
      setHeader(k, v) { this.headers[k.toLowerCase()] = v; },
      getHeader(k) { return this.headers[k.toLowerCase()]; },
      status(code) { this.statusCode = code; return this; },
      json(data) { this.body = data; resolve({ status: this.statusCode, headers: this.headers, body: data }); return this; },
      send(data) { this.body = data; resolve({ status: this.statusCode, headers: this.headers, body: data }); return this; },
      end(data) { this.body = data; resolve({ status: this.statusCode, headers: this.headers, body: data }); return this; },
    };

    router.handle(req, res, (err) => {
      if (err) resolve({ status: 500, error: err.message });
      else resolve({ status: 404, body: { error: 'NOT_FOUND' } });
    });
  });
};

async function runTests() {
  console.log('=== Запуск комплексных тестов REST API Фазы 3 (Платежи: Bybit UID, Platega СБП, Крипта) ===\n');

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

  try {
    const userId = new mongoose.Types.ObjectId();
    const strangerId = new mongoose.Types.ObjectId();

    const testUser = {
      _id: userId,
      telegramId: 8880001,
      username: 'payer_user',
      role: 'user',
      balance: 10.0,
      isBanned: false,
    };
    users.push(testUser);

    const strangerUser = {
      _id: strangerId,
      telegramId: 8880002,
      username: 'stranger_user',
      role: 'user',
      balance: 5.0,
      isBanned: false,
    };
    users.push(strangerUser);

    const token = signUserToken(testUser);
    const strangerToken = signUserToken(strangerUser);

    // ─── 1. Методы оплаты ─────────────────────────────────────────
    console.log('1. Тестирование GET /methods:');
    const methodsRes = await invokeRoute(paymentsRouter, 'GET', '/methods');
    check(methodsRes.status === 200 && methodsRes.body.success === true, 'GET /methods возвращает 200 OK');
    const idbankMethod = methodsRes.body.methods.find((m) => m.id === 'idbank_card');
    const bybitMethod = methodsRes.body.methods.find((m) => m.id === 'bybit_uid');
    const sbpMethod = methodsRes.body.methods.find((m) => m.id === 'platega_sbp');
    const trcMethod = methodsRes.body.methods.find((m) => m.id === 'crypto_usdt_trc20');
    check(idbankMethod && idbankMethod.enabled === true, 'idbank_card доступен в GET /methods');
    check(idbankMethod && idbankMethod.rateRub === 92.5, 'idbank_card возвращает актуальный курс 92.5 RUB');
    check(idbankMethod && idbankMethod.minAmount === 1.0, 'idbank_card мин. сумма 1.0 USDT');
    check(!idbankMethod.cardNumber && !idbankMethod.cardHolder, 'idbank_card НЕ содержит cardNumber и cardHolder (нет утечки)');
    check(!JSON.stringify(methodsRes.body).includes('4276123456784242'), 'GET /methods нигде не содержит номер карты');
    check(bybitMethod && bybitMethod.minAmount === 1.0, 'Bybit UID доступен с мин. суммой 1.0 USDT');
    check(sbpMethod && sbpMethod.rateRub === 92.5, 'Platega СБП возвращает актуальный курс 92.5 RUB');
    check(trcMethod && trcMethod.network === 'TRC-20', 'TRC-20 сеть доступна в списке');

    // ─── 2. Bybit UID ─────────────────────────────────────────────
    console.log('\n2. Тестирование Bybit UID (создание, опрос, отмена):');

    // POST /bybit-uid/create без токена -> 401
    const unauthCreate = await invokeRoute(paymentsRouter, 'POST', '/bybit-uid/create', {
      body: { amount: 15.0 },
    });
    check(unauthCreate.status === 401, 'POST /bybit-uid/create без токена блокируется (401)');

    // POST /bybit-uid/create с суммой < 1.0 -> 400
    const lowAmountRes = await invokeRoute(paymentsRouter, 'POST', '/bybit-uid/create', {
      headers: { authorization: `Bearer ${token}` },
      body: { amount: 0.5 },
    });
    check(lowAmountRes.status === 400 && lowAmountRes.body.error === 'INVALID_AMOUNT', 'POST /bybit-uid/create блокирует сумму < 1.0 USDT');

    // POST /bybit-uid/create успешное создание счёта
    const invoiceRes = await invokeRoute(paymentsRouter, 'POST', '/bybit-uid/create', {
      headers: { authorization: `Bearer ${token}` },
      body: { amount: 25.0 },
    });
    check(invoiceRes.status === 200 && invoiceRes.body.success === true, 'POST /bybit-uid/create создаёт счёт');
    check(invoiceRes.body.invoice.exactAmount === 25.0037, 'Точная сумма с 4-значным центом: 25.0037 USDT');
    check(invoiceRes.body.invoice.adminUid === '547343159', 'Админский UID получателя указан');

    const createdInvoiceId = invoiceRes.body.invoice.id;

    // GET /bybit-uid/status/:id — опрос статуса
    const statusRes = await invokeRoute(paymentsRouter, 'GET', `/bybit-uid/status/${createdInvoiceId}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    check(statusRes.status === 200 && statusRes.body.status === 'pending', 'GET /bybit-uid/status возвращает pending напрямую из БД');

    // IDOR защита: чужой пользователь опрашивает счёт -> 403
    const idorStatusRes = await invokeRoute(paymentsRouter, 'GET', `/bybit-uid/status/${createdInvoiceId}`, {
      headers: { authorization: `Bearer ${strangerToken}` },
    });
    check(idorStatusRes.status === 403, 'GET /bybit-uid/status блокирует чужого пользователя (403 FORBIDDEN)');

    // POST /bybit-uid/cancel/:id отмена счёта
    const cancelRes = await invokeRoute(paymentsRouter, 'POST', `/bybit-uid/cancel/${createdInvoiceId}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    check(cancelRes.status === 200 && cancelRes.body.success === true, 'POST /bybit-uid/cancel успешно отменяет счёт');

    // Повторная отмена уже отменённого счёта -> 400
    const cancelAgainRes = await invokeRoute(paymentsRouter, 'POST', `/bybit-uid/cancel/${createdInvoiceId}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    check(cancelAgainRes.status === 400 && cancelAgainRes.body.error === 'CANNOT_CANCEL', 'Отмена не-pending счёта блокируется');

    // ─── 3. Platega СБП ───────────────────────────────────────────
    console.log('\n3. Тестирование Platega СБП:');

    // POST /platega/create
    const plategaRes = await invokeRoute(paymentsRouter, 'POST', '/platega/create', {
      headers: { authorization: `Bearer ${token}` },
      body: { amountUsdt: 10.0 },
    });
    check(plategaRes.status === 200 && plategaRes.body.success === true, 'POST /platega/create создаёт платёж');
    check(plategaRes.body.amountRub === 925, 'Конвертация 10 USDT * 92.5 = 925 RUB');
    check(plategaRes.body.payUrl.startsWith('https://pay.platega.io'), 'Возвращает URL оплаты СБП');

    const plategaRequestId = plategaRes.body.requestId;

    // GET /platega/status/:id
    const plategaStatusRes = await invokeRoute(paymentsRouter, 'GET', `/platega/status/${plategaRequestId}`, {
      headers: { authorization: `Bearer ${token}` },
    });
    check(plategaStatusRes.status === 200 && plategaStatusRes.body.status === 'pending', 'GET /platega/status возвращает статус заявки');

    // Webhook Platega без заголовков авторизации -> 401
    const badWebhookRes = await invokeRoute(paymentsRouter, 'POST', '/webhook/platega', {
      headers: { 'x-merchantid': 'wrong_merchant' },
      body: { id: 'tx_999', status: 'CONFIRMED' },
    });
    check(badWebhookRes.status === 401, 'POST /webhook/platega блокирует неавторизованные уведомления (401)');

    // ─── 4. Crypto (TRC20 / BEP20 / TON) ──────────────────────────
    console.log('\n4. Тестирование Крипто-депозитов:');

    // GET /crypto/addresses без токена -> 401
    const unauthAddrs = await invokeRoute(paymentsRouter, 'GET', '/crypto/addresses');
    check(unauthAddrs.status === 401, 'GET /crypto/addresses требует аутентификации (401)');

    // GET /crypto/addresses с токеном -> 200 с адресами
    const addrsRes = await invokeRoute(paymentsRouter, 'GET', '/crypto/addresses', {
      headers: { authorization: `Bearer ${token}` },
    });
    check(addrsRes.status === 200 && addrsRes.body.wallets.trc20.startsWith('TX111'), 'GET /crypto/addresses возвращает TRC20 адрес');
    check(addrsRes.body.wallets.bep20.startsWith('0x222'), 'GET /crypto/addresses возвращает BEP20 адрес');

    // POST /crypto/submit с неверным форматом txid -> 400
    const invalidTxidRes = await invokeRoute(paymentsRouter, 'POST', '/crypto/submit', {
      headers: { authorization: `Bearer ${token}` },
      body: { network: 'trc20', amount: 50.0, txid: 'not_a_valid_hash' },
    });
    check(invalidTxidRes.status === 400 && invalidTxidRes.body.error === 'INVALID_TXID_FORMAT', 'POST /crypto/submit блокирует некорректный txid');

    // POST /crypto/submit с валидным txid -> 200
    const validTxid = 'a'.repeat(64);
    const submitRes = await invokeRoute(paymentsRouter, 'POST', '/crypto/submit', {
      headers: { authorization: `Bearer ${token}` },
      body: { network: 'trc20', amount: 50.0, txid: validTxid },
    });
    check(submitRes.status === 200 && submitRes.body.success === true, 'POST /crypto/submit успешно регистрирует txid');

    // Повторная отправка того же txid -> 409 TXID_ALREADY_SUBMITTED
    const duplicateRes = await invokeRoute(paymentsRouter, 'POST', '/crypto/submit', {
      headers: { authorization: `Bearer ${token}` },
      body: { network: 'trc20', amount: 50.0, txid: validTxid },
    });
    check(duplicateRes.status === 409 && duplicateRes.body.error === 'TXID_ALREADY_SUBMITTED', 'Повторная отправка того же txid блокируется с 409');

    // ─── 5. Карта IDBank ──────────────────────────────────────────
    console.log('\n5. Тестирование Карты IDBank (GET /card/details, POST /card/submit):');

    // 5.1 GET /card/details без JWT -> 401
    const unauthCard = await invokeRoute(paymentsRouter, 'GET', '/card/details');
    check(unauthCard.status === 401, 'GET /card/details без токена блокируется (401)');

    // 5.2 GET /card/details с JWT -> 200
    const cardDetailsRes = await invokeRoute(paymentsRouter, 'GET', '/card/details', {
      headers: { authorization: `Bearer ${token}` },
    });
    check(cardDetailsRes.status === 200 && cardDetailsRes.body.success === true, 'GET /card/details с JWT возвращает 200 OK');
    check(cardDetailsRes.body.cardNumber === '4276123456784242', 'GET /card/details возвращает корректный cardNumber');
    check(cardDetailsRes.body.cardHolder === 'IVAN IVANOV', 'GET /card/details возвращает корректный cardHolder');
    check(cardDetailsRes.body.rateRub === 92.5 && cardDetailsRes.body.minAmountUsdt === 1.0 && cardDetailsRes.body.maxAmountUsdt === 5000, 'GET /card/details возвращает лимиты и курс RUB');

    // 5.3 GET /card/details при webCardEnabled = false -> 403
    currentSettings.webCardEnabled = false;
    const disabledCardDetails = await invokeRoute(paymentsRouter, 'GET', '/card/details', {
      headers: { authorization: `Bearer ${token}` },
    });
    check(disabledCardDetails.status === 403 && disabledCardDetails.body.error === 'PAYMENT_METHOD_DISABLED', 'GET /card/details при webCardEnabled=false блокируется (403)');
    currentSettings.webCardEnabled = true;

    // 5.4 POST /card/submit без JWT -> 401
    const unauthSubmit = await invokeRoute(paymentsRouter, 'POST', '/card/submit', {
      body: { amount: 50 },
    });
    check(unauthSubmit.status === 401, 'POST /card/submit без токена блокируется (401)');

    // 5.5 POST /card/submit с неверной суммой (< 1.0 или > 5000) -> 400
    const lowCardAmt = await invokeRoute(paymentsRouter, 'POST', '/card/submit', {
      headers: { authorization: `Bearer ${token}` },
      body: { amount: 0.5 },
    });
    check(lowCardAmt.status === 400 && lowCardAmt.body.error === 'INVALID_AMOUNT', 'POST /card/submit блокирует сумму < 1.0 USDT (400)');

    const highCardAmt = await invokeRoute(paymentsRouter, 'POST', '/card/submit', {
      headers: { authorization: `Bearer ${token}` },
      body: { amount: 6000 },
    });
    check(highCardAmt.status === 400 && highCardAmt.body.error === 'INVALID_AMOUNT', 'POST /card/submit блокирует сумму > 5000 USDT (400)');

    // 5.6 POST /card/submit без чека -> 400 INVALID_IMAGE
    const noReceiptRes = await invokeRoute(paymentsRouter, 'POST', '/card/submit', {
      headers: { authorization: `Bearer ${token}` },
      body: { amount: 20 },
    });
    check(noReceiptRes.status === 400 && noReceiptRes.body.error === 'INVALID_IMAGE', 'POST /card/submit без чека возвращает 400 INVALID_IMAGE');

    // 5.7 POST /card/submit с SVG (по mime-type) -> 400 INVALID_IMAGE
    const svgDataUrl = 'data:image/svg+xml;base64,' + Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>').toString('base64');
    const svgRes = await invokeRoute(paymentsRouter, 'POST', '/card/submit', {
      headers: { authorization: `Bearer ${token}` },
      body: { amount: 20, receiptDataUrl: svgDataUrl },
    });
    check(svgRes.status === 400 && svgRes.body.error === 'INVALID_IMAGE', 'POST /card/submit отклоняет SVG data URL (400 INVALID_IMAGE)');

    // 5.8 POST /card/submit с HTML/текстом, замаскированным под PNG (неверные magic bytes) -> 400 INVALID_IMAGE
    const fakePngDataUrl = 'data:image/png;base64,' + Buffer.from('<html><body>Hello payload</body></html>').toString('base64');
    const fakePngRes = await invokeRoute(paymentsRouter, 'POST', '/card/submit', {
      headers: { authorization: `Bearer ${token}` },
      body: { amount: 20, receiptDataUrl: fakePngDataUrl },
    });
    check(fakePngRes.status === 400 && fakePngRes.body.error === 'INVALID_IMAGE', 'POST /card/submit отклоняет HTML payload с неверными magic bytes (400 INVALID_IMAGE)');

    // 5.9 POST /card/submit с валидным PNG -> 200 OK
    const validPngBuffer1 = Buffer.from('89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000a49444154789c63000100000500010d0a2d4b0000000049454e44ae426082', 'hex');
    const validPngDataUrl1 = 'data:image/png;base64,' + validPngBuffer1.toString('base64');
    const submitOkRes1 = await invokeRoute(paymentsRouter, 'POST', '/card/submit', {
      headers: { authorization: `Bearer ${token}` },
      body: { amount: 50.0, receiptDataUrl: validPngDataUrl1, comment: 'Оплата картой IDBank' },
    });
    check(submitOkRes1.status === 200 && submitOkRes1.body.success === true, 'POST /card/submit успешно принимает валидный PNG чек');
    const createdReq = topupRequests.find((r) => String(r._id) === String(submitOkRes1.body.requestId));
    check(createdReq && createdReq.method === 'card', 'Заявка создана с method: "card"');
    check(submitOkRes1.body.amountRub === 4625, 'Сумма сконвертирована: 50 * 92.5 = 4625 RUB');
    check(submitOkRes1.body.status === 'pending', 'Статус заявки: pending');

    // 5.10 Блокировка повторного receiptHash -> 409 DUPLICATE_RECEIPT
    const duplicateReceiptRes = await invokeRoute(paymentsRouter, 'POST', '/card/submit', {
      headers: { authorization: `Bearer ${token}` },
      body: { amount: 150.0, receiptDataUrl: validPngDataUrl1 },
    });
    check(duplicateReceiptRes.status === 409 && duplicateReceiptRes.body.error === 'DUPLICATE_RECEIPT', 'Повторный чек с тем же receiptHash блокируется (409 DUPLICATE_RECEIPT)');

    // 5.11 Блокировка дубля суммы ±1% за 24ч -> 409 DUPLICATE_AMOUNT
    const validPngBuffer2 = Buffer.from('89504e470d0a1a0a0000000d494844520000000200000002080600000072b60d240000000c49444154789c636060600000000400012734270a0000000049454e44ae426082', 'hex');
    const validPngDataUrl2 = 'data:image/png;base64,' + validPngBuffer2.toString('base64');
    const duplicateAmountRes = await invokeRoute(paymentsRouter, 'POST', '/card/submit', {
      headers: { authorization: `Bearer ${token}` },
      body: { amount: 50.2, receiptDataUrl: validPngDataUrl2 },
    });
    check(duplicateAmountRes.status === 409 && duplicateAmountRes.body.error === 'DUPLICATE_AMOUNT', 'Повторная сумма в диапазоне ±1% за 24ч блокируется (409 DUPLICATE_AMOUNT)');

    // 5.12 Вторая валидная заявка (другая сумма, e.g. 150 USDT) -> 200 OK
    const submitOkRes2 = await invokeRoute(paymentsRouter, 'POST', '/card/submit', {
      headers: { authorization: `Bearer ${token}` },
      body: { amount: 150.0, receiptDataUrl: validPngDataUrl2 },
    });
    check(submitOkRes2.status === 200 && submitOkRes2.body.success === true, 'POST /card/submit успешно создаёт вторую заявку');

    // 5.13 Превышение лимита >= 2 активных pending заявок -> 429 TOO_MANY_PENDING_REQUESTS
    const validPngBuffer3 = Buffer.from('89504e470d0a1a0a0000000d49484452000000030000000308060000005628b5bf0000000e49444154789c63606060600000000a000155b93bf10000000049454e44ae426082', 'hex');
    const validPngDataUrl3 = 'data:image/png;base64,' + validPngBuffer3.toString('base64');
    const limitPendingRes = await invokeRoute(paymentsRouter, 'POST', '/card/submit', {
      headers: { authorization: `Bearer ${token}` },
      body: { amount: 300.0, receiptDataUrl: validPngDataUrl3 },
    });
    check(limitPendingRes.status === 429 && limitPendingRes.body.error === 'TOO_MANY_PENDING_REQUESTS', 'Лимит >= 2 активных pending заявок блокируется с кодом 429');

    // 5.14 Отклонение невалидных base64 символов в payload -> 400 INVALID_IMAGE
    const invalidBase64Res = await invokeRoute(paymentsRouter, 'POST', '/card/submit', {
      headers: { authorization: `Bearer ${strangerToken}` },
      body: { amount: 10.0, receiptDataUrl: 'data:image/png;base64,not-valid-base64-!@#$%^&*()' },
    });
    check(invalidBase64Res.status === 400 && invalidBase64Res.body.error === 'INVALID_IMAGE', 'POST /card/submit отклоняет не-base64 символы в payload (400 INVALID_IMAGE)');

    // 5.15 Валидный JPEG чек (с проверкой нормализации MIME даже при заголовочном png)
    const validJpegBuffer = Buffer.from(
      'ffd8ffe000104a46494600010101004800480000ffdb004300080606070605080707070909080a0c140d0c0b0b0c1912130f141d1a1f1e1d1a1c1c20242e2720222c231c1c2837292c30313434341f27393d38323c2e333432ffc0000b080001000101011100ffc4001f0000010501010101010100000000000000000102030405060708090a0bda0008010100003f007f00ffd9',
      'hex'
    );
    // Клиент передаёт data:image/png, но payload - JPEG: сервер должен обнаружить real MIME и нормализовать в image/jpeg
    const jpegDataUrl = 'data:image/png;base64,' + validJpegBuffer.toString('base64');
    const jpegSubmitRes = await invokeRoute(paymentsRouter, 'POST', '/card/submit', {
      headers: { authorization: `Bearer ${strangerToken}` },
      body: { amount: 60.0, receiptDataUrl: jpegDataUrl },
    });
    check(jpegSubmitRes.status === 200 && jpegSubmitRes.body.success === true, 'POST /card/submit успешно принимает валидный JPEG чек');
    const savedJpegReq = topupRequests.find((r) => String(r._id) === String(jpegSubmitRes.body.requestId));
    check(savedJpegReq && savedJpegReq.receiptDataUrl.startsWith('data:image/jpeg;base64,'), 'Data URL чека нормализован в data:image/jpeg');

    // 5.16 Валидный WEBP чек (magic bytes RIFF...WEBP: 0x57, 0x45, 0x42, 0x50)
    const validWebpBuffer = Buffer.from(
      '524946461a00000057454250565038200e000000b001009d012a01000100003425a400037000fe',
      'hex'
    );
    const webpDataUrl = 'data:image/webp;base64,' + validWebpBuffer.toString('base64');
    const webpSubmitRes = await invokeRoute(paymentsRouter, 'POST', '/card/submit', {
      headers: { authorization: `Bearer ${strangerToken}` },
      body: { amount: 120.0, receiptDataUrl: webpDataUrl },
    });
    check(webpSubmitRes.status === 200 && webpSubmitRes.body.success === true, 'POST /card/submit успешно принимает валидный WEBP чек');
    const savedWebpReq = topupRequests.find((r) => String(r._id) === String(webpSubmitRes.body.requestId));
    check(savedWebpReq && savedWebpReq.receiptDataUrl.startsWith('data:image/webp;base64,'), 'Data URL чека нормализован в data:image/webp');

    console.log(`\n=== Результат: ${passed} прошло, ${failed} ошибок ===`);
    process.exit(failed > 0 ? 1 : 0);
  } catch (err) {
    console.error('Ошибка тестов платежей:', err);
    process.exit(1);
  }
}

runTests();
