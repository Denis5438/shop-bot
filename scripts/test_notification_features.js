const assert = require('assert');
const mongoose = require('mongoose');
const WebNotification = require('../src/models/WebNotification');
const User = require('../src/models/User');
const webNotificationService = require('../src/services/webNotification.service');
const notifService = require('../src/services/notification.service');
const supportNotify = require('../src/services/supportNotify.service');
const app = require('../src/api/index');

console.log('🧪 Starting Notifications System Unit Tests...\n');

// ─── 1. WebNotification Model Schema ──────────────────────────
console.log('1. Testing WebNotification Schema & Indexes:');
const paths = WebNotification.schema.paths;

assert(paths.title, 'title field must exist');
assert.strictEqual(paths.title.instance, 'String');
assert.strictEqual(paths.title.options.maxlength, 140);

assert(paths.message, 'message field must exist');
assert.strictEqual(paths.message.instance, 'String');
assert.strictEqual(paths.message.isRequired, true);
assert.strictEqual(paths.message.options.maxlength, 2000);

assert(paths.type, 'type field must exist');
assert.deepStrictEqual(paths.type.enumValues, ['broadcast', 'promo', 'flash_sale', 'system']);
assert.strictEqual(paths.type.defaultValue, 'broadcast');

assert(paths.target, 'target field must exist');
assert.deepStrictEqual(paths.target.enumValues, ['all', 'buyers', 'user']);
assert.strictEqual(paths.target.defaultValue, 'all');

assert(paths.recipientId, 'recipientId field must exist');
assert.strictEqual(paths.recipientId.instance, 'ObjectId');
assert.strictEqual(paths.recipientId.options.ref, 'User');

assert(paths.channel, 'channel field must exist');
assert.deepStrictEqual(paths.channel.enumValues, ['web', 'bot', 'both']);
assert.strictEqual(paths.channel.defaultValue, 'web');

assert(paths.linkUrl, 'linkUrl field must exist');
assert.strictEqual(paths.linkUrl.instance, 'String');

assert(paths.linkLabel, 'linkLabel field must exist');
assert.strictEqual(paths.linkLabel.instance, 'String');

assert(paths.imageDataUrl, 'imageDataUrl field must exist');
assert.strictEqual(paths.imageDataUrl.instance, 'String');

assert(paths.createdBy, 'createdBy field must exist');
assert.strictEqual(paths.createdBy.instance, 'ObjectId');

assert(paths.readBy, 'readBy field must exist');
assert.strictEqual(paths.readBy.instance, 'Array');

assert(paths['stats.sent'], 'stats.sent field must exist');
assert(paths['stats.failed'], 'stats.failed field must exist');
assert(paths['stats.blocked'], 'stats.blocked field must exist');

assert(paths.isActive, 'isActive field must exist');
assert.strictEqual(paths.isActive.defaultValue, true);

assert(paths.createdAt, 'createdAt field must exist');

// Check indexes
const indexes = WebNotification.schema.indexes();
const hasActiveCreatedIdx = indexes.some(([idx]) => idx.isActive === 1 && idx.createdAt === -1);
const hasRecipientCreatedIdx = indexes.some(([idx]) => idx.recipientId === 1 && idx.createdAt === -1);
assert(hasActiveCreatedIdx, 'Index { isActive: 1, createdAt: -1 } must exist');
assert(hasRecipientCreatedIdx, 'Index { recipientId: 1, createdAt: -1 } must exist');
console.log('   ✅ WebNotification schema and indexes are correct');

// ─── 2. User Model notificationsReadAt ─────────────────────────
console.log('2. Testing User Schema notificationsReadAt:');
assert(User.schema.paths.notificationsReadAt, 'User.notificationsReadAt field must exist');
assert.strictEqual(User.schema.paths.notificationsReadAt.instance, 'Date');
assert.strictEqual(User.schema.paths.notificationsReadAt.defaultValue, null);
console.log('   ✅ User.notificationsReadAt is correct');

// ─── 3. isSafeLinkUrl Validations ───────────────────────────────
console.log('3. Testing isSafeLinkUrl:');
const { isSafeLinkUrl } = webNotificationService;

// Valid relative links
assert.strictEqual(isSafeLinkUrl('/'), true);
assert.strictEqual(isSafeLinkUrl('/catalog'), true);
assert.strictEqual(isSafeLinkUrl('/catalog?cat=vpn&page=1'), true);
assert.strictEqual(isSafeLinkUrl('/profile/orders/123'), true);

// Valid absolute links
assert.strictEqual(isSafeLinkUrl('https://example.com'), true);
assert.strictEqual(isSafeLinkUrl('http://example.com/test'), true);
assert.strictEqual(isSafeLinkUrl('https://t.me/channel'), true);

// Dangerous protocol-relative and backslash links
assert.strictEqual(isSafeLinkUrl('//evil.com'), false);
assert.strictEqual(isSafeLinkUrl('//evil.com/phish'), false);
assert.strictEqual(isSafeLinkUrl('/\\evil.com'), false);

// Dangerous schemes
assert.strictEqual(isSafeLinkUrl('javascript:alert(1)'), false);
assert.strictEqual(isSafeLinkUrl('data:text/html,<html>'), false);
assert.strictEqual(isSafeLinkUrl('vbscript:msgbox'), false);
assert.strictEqual(isSafeLinkUrl('file:///etc/passwd'), false);

// Invalid inputs
assert.strictEqual(isSafeLinkUrl(''), false);
assert.strictEqual(isSafeLinkUrl(null), false);
assert.strictEqual(isSafeLinkUrl(undefined), false);
assert.strictEqual(isSafeLinkUrl('/path with spaces'), false);
assert.strictEqual(isSafeLinkUrl('/path<script>'), false);
console.log('   ✅ isSafeLinkUrl correctly permits safe URLs and rejects unsafe ones');

// ─── 4. parseAndNormalizeImageDataUrl ──────────────────────────
console.log('4. Testing parseAndNormalizeImageDataUrl & magic bytes:');
const { parseAndNormalizeImageDataUrl } = webNotificationService;

// 4.1 PNG magic bytes: 89 50 4E 47 0D 0A 1A 0A
const pngBuffer = Buffer.from([0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x00, 0x00, 0x0D, 0x49, 0x48, 0x44, 0x52]);
const pngDataUrl = `data:image/png;base64,${pngBuffer.toString('base64')}`;
const normalizedPng = parseAndNormalizeImageDataUrl(pngDataUrl);
assert(normalizedPng, 'Valid PNG must be normalized');
assert(normalizedPng.startsWith('data:image/png;base64,'), 'MIME must be image/png');

// 4.2 JPEG magic bytes: FF D8 FF
const jpegBuffer = Buffer.from([0xFF, 0xD8, 0xFF, 0xE0, 0x00, 0x10, 0x4A, 0x46, 0x49, 0x46, 0x00, 0x01]);
const jpegDataUrl = `data:image/jpeg;base64,${jpegBuffer.toString('base64')}`;
const normalizedJpeg = parseAndNormalizeImageDataUrl(jpegDataUrl);
assert(normalizedJpeg, 'Valid JPEG must be normalized');
assert(normalizedJpeg.startsWith('data:image/jpeg;base64,'), 'MIME must be image/jpeg');

// 4.3 WEBP magic bytes: RIFF....WEBP (offset 9 is 0x45 'E')
const webpBuffer = Buffer.from([
  0x52, 0x49, 0x46, 0x46, // RIFF
  0x20, 0x00, 0x00, 0x00, // size
  0x57, 0x45, 0x42, 0x50, // WEBP (0x57, 0x45, 0x42, 0x50)
  0x56, 0x50, 0x38, 0x20  // VP8
]);
const webpDataUrl = `data:image/webp;base64,${webpBuffer.toString('base64')}`;
const normalizedWebp = parseAndNormalizeImageDataUrl(webpDataUrl);
assert(normalizedWebp, 'Valid WEBP must be normalized');
assert(normalizedWebp.startsWith('data:image/webp;base64,'), 'MIME must be image/webp');

// 4.4 Reject SVG / HTML
const svgBuffer = Buffer.from('<svg xmlns="http://www.w3.org/2000/svg"><script>alert(1)</script></svg>');
const svgDataUrl = `data:image/svg+xml;base64,${svgBuffer.toString('base64')}`;
assert.strictEqual(parseAndNormalizeImageDataUrl(svgDataUrl), null, 'SVG must be rejected');

const htmlBuffer = Buffer.from('<html><body>Hello</body></html>');
const htmlDataUrl = `data:image/png;base64,${htmlBuffer.toString('base64')}`;
assert.strictEqual(parseAndNormalizeImageDataUrl(htmlDataUrl), null, 'HTML disguised as PNG must be rejected');

// 4.5 Size limit (> 700KB)
const bigBuffer = Buffer.alloc(701 * 1024, 0x89);
bigBuffer[1] = 0x50; bigBuffer[2] = 0x4E; bigBuffer[3] = 0x47;
bigBuffer[4] = 0x0D; bigBuffer[5] = 0x0A; bigBuffer[6] = 0x1A; bigBuffer[7] = 0x0A;
const bigDataUrl = `data:image/png;base64,${bigBuffer.toString('base64')}`;
assert.strictEqual(parseAndNormalizeImageDataUrl(bigDataUrl), null, 'Images > 700KB must be rejected');

// 4.6 Strict base64 characters rejection (e.g. invalid chars)
const invalidB64 = 'data:image/png;base64,@@@invalid!!!';
assert.strictEqual(parseAndNormalizeImageDataUrl(invalidB64), null, 'Non-base64 characters must be rejected');
console.log('   ✅ parseAndNormalizeImageDataUrl correctly validates magic bytes, size, and formats');

// ─── 5. Notification Service Exports & Hooks ───────────────────
console.log('5. Testing notification.service & supportNotify hooks:');
assert(typeof notifService.getBotInstance === 'function', 'getBotInstance must be a function');
assert(typeof notifService.notifyUserTopupConfirmed === 'function', 'notifyUserTopupConfirmed exists');
assert(typeof notifService.notifyUserTopupRejected === 'function', 'notifyUserTopupRejected exists');
assert(typeof notifService.notifyUserOrderCompleted === 'function', 'notifyUserOrderCompleted exists');
assert(typeof notifService.broadcastNewProduct === 'function', 'broadcastNewProduct exists');
assert(typeof supportNotify.notifyBuyerStaffReply === 'function', 'notifyBuyerStaffReply exists');
console.log('   ✅ All hooks and functions are exported properly');

// ─── 6. Express App Route Mounting Check ────────────────────────
console.log('6. Testing Express router mounting:');
const routerStack = (app.router || app._router).stack;
const registeredPaths = routerStack
  .map((layer) => layer.rawPath || layer.path || (layer.route && layer.route.path))
  .filter(Boolean);

// Check that notificationsRouter is mounted
const hasNotificationsRoute = registeredPaths.some((p) => String(p).includes('notifications'));
assert(hasNotificationsRoute, '/api/v1/notifications must be mounted in Express app');
console.log('   ✅ /api/v1/notifications is mounted in Express app');

console.log('\n🎉 ALL TESTS PASSED SUCCESSFULLY!');
