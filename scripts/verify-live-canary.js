const assert = require('assert');

const CANARY_URL = 'https://canary---epark-niyantran-iywg7jkdqa-el.a.run.app';
const PROD_URL = 'https://epark-niyantran-iywg7jkdqa-el.a.run.app';

async function runLiveCanaryVerification() {
  console.log('====================================================');
  console.log('eParkNiyantran Canary Deployment Live Verification');
  console.log('Canary URL:     ', CANARY_URL);
  console.log('Production URL: ', PROD_URL);
  console.log('====================================================\n');

  // 1. Verify Production Health (Must remain untouched in SQLite Demo Mode)
  console.log('1. Checking Production Health & Isolation...');
  const prodHealthRes = await fetch(`${PROD_URL}/api/health`);
  assert.strictEqual(prodHealthRes.status, 200, 'Production health check must return HTTP 200');
  const prodHealth = await prodHealthRes.json();
  console.log('   Production Service: ', prodHealth.service);
  console.log('   Production Driver:  ', prodHealth.database.driver);
  console.log('   Production DemoMode:', prodHealth.demoMode);
  assert.strictEqual(prodHealth.database.driver, 'sqlite_ephemeral_demo', 'Production MUST remain in sqlite_ephemeral_demo');
  assert.strictEqual(prodHealth.demoMode, true, 'Production demoMode must remain true');
  console.log('   ✅ PASS: Production is completely untouched and isolated.\n');

  // 2. Verify Canary Health & PostgreSQL Connectivity
  console.log('2. Checking Canary Health & Database Connectivity...');
  const canaryHealthRes = await fetch(`${CANARY_URL}/api/health`);
  assert.strictEqual(canaryHealthRes.status, 200, 'Canary health check must return HTTP 200');
  const canaryHealth = await canaryHealthRes.json();
  console.log('   Canary Status:   ', canaryHealth.status);
  console.log('   Canary Driver:   ', canaryHealth.database.driver);
  console.log('   Canary Latency:  ', canaryHealth.database.latencyMs, 'ms');
  console.log('   Canary DemoMode: ', canaryHealth.demoMode);
  assert.strictEqual(canaryHealth.status, 'UP', 'Canary status must be UP');
  assert.strictEqual(canaryHealth.database.driver, 'postgresql', 'Canary must be connected to Neon PostgreSQL');
  assert.strictEqual(canaryHealth.demoMode, false, 'Canary must run with demoMode false');
  console.log('   ✅ PASS: Canary is online and connected to Neon PostgreSQL.\n');

  // 3. Verify Payment Order Creation Endpoint
  console.log('3. Testing Payment Order Creation on Canary...');
  const testOrderIdRes = await fetch(`${CANARY_URL}/api/payments/razorpay/order`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      session_id: 'TEST',
      amount: 100,
      plate: 'MH12AB1234'
    })
  });
  assert.strictEqual(testOrderIdRes.status, 200, 'Order creation must return HTTP 200');
  const orderData = await testOrderIdRes.json();
  console.log('   Order ID:        ', orderData.orderId);
  console.log('   Order Currency:  ', orderData.currency);
  console.log('   Order Amount:    ', orderData.amount, '₹ (', orderData.amountInPaise, 'paise)');
  console.log('   Order Source:    ', orderData.source);
  assert.ok(orderData.orderId, 'Order ID must be generated');
  assert.strictEqual(orderData.currency, 'INR', 'Currency must be INR');
  assert.strictEqual(orderData.amount, 100, 'Amount must match requested amount');
  console.log('   ✅ PASS: Payment Order creation is functional.\n');

  // 4. Test Webhook Security & Raw-Body Rejection on Canary
  console.log('4. Testing Webhook Security & Signature Validation on Canary...');
  
  // 4a. Missing signature/secret must return 400
  const noSigRes = await fetch(`${CANARY_URL}/api/payments/webhook`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: 'payment.captured' })
  });
  assert.strictEqual(noSigRes.status, 400, 'Webhook without signature must return HTTP 400');
  const noSigBody = await noSigRes.json();
  console.log('   Missing signature response:', noSigBody.error);
  assert.ok(noSigBody.error.includes('signature') || noSigBody.error.includes('secret'));

  // 4b. Missing/invalid signature header
  const badSigRes = await fetch(`${CANARY_URL}/api/payments/webhook`, {
    method: 'POST',
    headers: {
      'Content-Type': 'application/json',
      'x-razorpay-signature': '0000000000000000000000000000000000000000000000000000000000000000'
    },
    body: JSON.stringify({ event: 'payment.captured' })
  });
  assert.strictEqual(badSigRes.status, 400, 'Webhook with bad signature must return HTTP 400');
  console.log('   Invalid signature response: HTTP 400 (Rejected)');
  console.log('   ✅ PASS: Webhook security correctly fails closed.\n');

  // 5. Test Live Parking Session Entry & Zero-Charge Exit Workflow
  console.log('5. Testing Vehicle Entry & Zero-Charge Exit Workflow on Canary...');
  const testPlate = `MH12CN${Math.floor(1000 + Math.random() * 9000)}`;
  const entryRes = await fetch(`${CANARY_URL}/api/sessions/entry`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      plate: testPlate,
      category: '4W',
      owner_name: 'Canary Test Driver',
      phone: '+91 9999988888',
      allow_unverified: true
    })
  });
  assert.ok(entryRes.status === 200 || entryRes.status === 201, `Session entry must return HTTP 200 or 201 (got ${entryRes.status})`);
  const entryData = await entryRes.json();
  console.log('   Created Test Session:', entryData.session.session_id);
  console.log('   Assigned Slot:       ', entryData.session.slot_id);
  const sessionId = entryData.session.session_id;

  // Check order for zero-charge session (< 15 min grace period)
  const zeroOrderRes = await fetch(`${CANARY_URL}/api/payments/razorpay/order`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: sessionId })
  });
  assert.strictEqual(zeroOrderRes.status, 200, 'Zero charge order query must return HTTP 200');
  const zeroOrderData = await zeroOrderRes.json();
  console.log('   Zero-Charge Eligible:', zeroOrderData.is_zero_charge);
  console.log('   Amount Due:          ', zeroOrderData.amount);
  assert.strictEqual(zeroOrderData.is_zero_charge, true, 'Grace tier session must be zero-charge');
  assert.strictEqual(zeroOrderData.eligible_for_exit, true, 'Must be eligible for exit without payment');

  // Execute Barrier Exit
  const exitRes = await fetch(`${CANARY_URL}/api/sessions/${sessionId}/exit`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ operator_id: 'CANARY_TEST_OP' })
  });
  const exitText = await exitRes.text();
  let exitData = {};
  try { exitData = JSON.parse(exitText); } catch (_) { exitData = { raw: exitText }; }
  console.log('   Exit HTTP Status:    ', exitRes.status);
  console.log('   Exit Response Body:  ', JSON.stringify(exitData));
  assert.strictEqual(exitRes.status, 200, 'Zero charge exit must succeed with HTTP 200');
  console.log('   Exit Result Status:  ', exitData.session?.status);
  console.log('   Slot Released:       ', exitData.slot_freed);
  assert.ok(exitData.session?.status === 'COMPLETED' || exitData.status === 'COMPLETED', 'Session must be marked COMPLETED');
  assert.strictEqual(exitData.slot_freed, entryData.session.slot_id, 'Allocated slot must be freed');
  console.log('   ✅ PASS: Zero-charge vehicle entry, grace period validation, and barrier exit succeeded.\n');

  // 6. Test Payment Verification Endpoint Security & Rejection on Canary
  console.log('6. Testing Payment Verification Security & Signature Rejection on Canary...');
  
  // 6a. Missing required fields
  const missingFieldsRes = await fetch(`${CANARY_URL}/api/payments/razorpay/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ session_id: 'TEST' })
  });
  assert.strictEqual(missingFieldsRes.status, 400, 'Verify without required fields must return HTTP 400');
  const missingFieldsBody = await missingFieldsRes.json();
  console.log('   Missing fields rejected:', missingFieldsBody.error);

  // 6b. Invalid currency rejected
  const badCurrencyRes = await fetch(`${CANARY_URL}/api/payments/razorpay/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      session_id: 'TEST',
      razorpay_order_id: 'order_12345',
      razorpay_payment_id: 'pay_12345',
      razorpay_signature: 'fake_signature',
      currency: 'USD'
    })
  });
  assert.strictEqual(badCurrencyRes.status, 400, 'Non-INR currency must return HTTP 400');
  const badCurrencyBody = await badCurrencyRes.json();
  console.log('   Non-INR currency rejected:', badCurrencyBody.error);

  // 6c. Invalid signature rejected (Server-side HMAC verification fails closed)
  const badSigVerifyRes = await fetch(`${CANARY_URL}/api/payments/razorpay/verify`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({
      session_id: 'TEST',
      razorpay_order_id: 'order_12345',
      razorpay_payment_id: 'pay_12345',
      razorpay_signature: '0000000000000000000000000000000000000000000000000000000000000000',
      currency: 'INR'
    })
  });
  assert.strictEqual(badSigVerifyRes.status, 400, 'Invalid signature must return HTTP 400');
  const badSigVerifyBody = await badSigVerifyRes.json();
  console.log('   Invalid signature rejected:', badSigVerifyBody.error);
  console.log('   ✅ PASS: Payment verification endpoint enforces strict security and rejects invalid signatures.\n');

  console.log('====================================================');
  console.log('🎉 ALL LIVE CANARY VERIFICATION TESTS PASSED!');
  console.log('====================================================');
}

runLiveCanaryVerification().catch(err => {
  console.error('❌ CANARY VERIFICATION ERROR:', err);
  process.exit(1);
});
