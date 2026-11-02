process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const {
  queryMastersIndiaVahan,
  sendSmsViaGateway,
  createRazorpayOrder,
  verifyRazorpaySignature,
  getApiSettings,
  saveApiSettings
} = require('../integrations');

test('Masters India VAHAN API: detects verified existing vehicle', async () => {
  const result = await queryMastersIndiaVahan('MH12AB1234');
  assert.strictEqual(result.exists, true, 'Vehicle should exist on VAHAN');
  assert.strictEqual(result.plate, 'MH12AB1234');
  assert.strictEqual(result.data.owner, 'Sanket Sondkar');
  assert.strictEqual(result.data.category, '4W');
  assert.ok(result.endpointUsed.includes('https://api-platform.mastersindia.co/api/v2/sbt/VAHAN/'));
});

test('Masters India VAHAN API: detects NON-EXISTENT vehicle and flags counterfeit/fake', async () => {
  const result = await queryMastersIndiaVahan('FAKE99XX0000');
  assert.strictEqual(result.exists, false, 'Fake plate must not exist');
  assert.strictEqual(result.data, null);
  assert.ok(result.error.includes('does not exist on VAHAN national registry'));
});

test('SMS Gateway: dispatches DLT-compliant message and saves record', async () => {
  const sms = await sendSmsViaGateway('TEST-SES-001', '+91 98230 12345', 'ENTRY_WELCOME', 'Welcome MH12AB1234! Slot 4W-01 allocated.');
  assert.ok(sms.notificationId.startsWith('SMS-'));
  assert.strictEqual(sms.status, 'SENT');
  assert.strictEqual(sms.dltTemplateId, 'DLT-TMPL-ENTRY-01');
});

test('Razorpay Payment Gateway: creates order and validates HMAC signature', async () => {
  const order = await createRazorpayOrder('SES-TEST-123', 250, 'MH12AB1234');
  assert.strictEqual(order.success, true);
  assert.strictEqual(order.amount, 250);
  assert.strictEqual(order.amountInPaise, 25000);
  assert.ok(order.orderId.startsWith('order_'));

  // Valid signature verification using actual HMAC SHA-256
  const crypto = require('crypto');
  const secret = getApiSettings().payment?.keySecret || process.env.RAZORPAY_KEY_SECRET || 'test_key_secret_2026';
  const validSig = crypto.createHmac('sha256', secret).update(`${order.orderId}|pay_12345678`).digest('hex');
  const verification = verifyRazorpaySignature(order.orderId, 'pay_12345678', validSig, secret);
  assert.strictEqual(verification.valid, true);

  // Invalid / tampered signature must be strictly rejected
  const invalidVerification = verifyRazorpaySignature(order.orderId, 'pay_12345678', 'invalid_tampered_hash_123', secret);
  assert.strictEqual(invalidVerification.valid, false);
  assert.ok(invalidVerification.error);
});

test('Gateway Settings: persists and retrieves configuration', async () => {
  const current = getApiSettings();
  assert.ok(current.vahan.endpointUrl);
  assert.ok(current.sms.provider);
  assert.ok(current.payment.provider);

  const updated = await saveApiSettings({
    vahan: { ...current.vahan, mode: 'auto' },
    sms: { ...current.sms, senderId: 'PARKNG' },
    payment: { ...current.payment, mode: 'test' }
  });
  assert.strictEqual(updated.sms.senderId, 'PARKNG');
});
