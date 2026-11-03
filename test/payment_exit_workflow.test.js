process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const { db } = require('../database');
const { server, startServer } = require('../server');
const {
  calculateParkingCharge,
  generateParkingInvoice,
  checkExitAuthorizationWindow,
  getExitPassSecret,
  generateExitPass,
  verifyExitPass,
  toCurrency,
  toPaise,
  fromPaise
} = require('../billing');
const { getOperatorTokenSecret } = require('../security');

const TEST_RAZORPAY_SECRET = 'test_razorpay_secret_key_12345';
process.env.RAZORPAY_KEY_SECRET = TEST_RAZORPAY_SECRET;

function computeTestSignature(orderId, paymentId, secret = TEST_RAZORPAY_SECRET) {
  return crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
}

let serverPort;
let baseUrl;

function makeRequest(method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const postData = (typeof body === 'string' || Buffer.isBuffer(body)) ? body : (body ? JSON.stringify(body) : '');
    const reqHeaders = {
      'Content-Type': 'application/json',
      ...headers
    };
    if (postData) {
      reqHeaders['Content-Length'] = Buffer.byteLength(postData);
    }

    const req = http.request(`${baseUrl}${path}`, {
      method,
      headers: reqHeaders
    }, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: data ? JSON.parse(data) : null
          });
        } catch (_) {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: data
          });
        }
      });
    });

    req.on('error', reject);
    if (postData) req.write(postData);
    req.end();
  });
}

test('SETUP: Start test server for Payment-Before-Exit verification', async () => {
  const srv = await startServer(0, '127.0.0.1');
  serverPort = srv.address().port;
  baseUrl = `http://127.0.0.1:${serverPort}`;
});

test('Scenario 1: Zero-charge session (< 15 min free tier) requires verified attendant authorization', async () => {
  const sessId = 'SES-ZERO-' + Date.now();
  const plate = 'MH12ZERO01';
  const slotId = '4W-03';
  const entryTime = new Date(Date.now() - 10 * 60 * 1000).toISOString(); // 10 mins ago (< 15m)

  // Pre-test cleanup for deterministic isolation
  await db.run('DELETE FROM evidence WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate = ?)', plate);
  await db.run('DELETE FROM payments WHERE vehicle_plate = ?', plate);
  await db.run('DELETE FROM sessions WHERE vehicle_plate = ?', plate);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);

  // Seed vehicle, session, slot
  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  // Check Bill API: qualifies for zero-charge complimentary tier
  const billRes = await makeRequest('GET', `/api/sessions/${sessId}/bill`);
  assert.strictEqual(billRes.statusCode, 200);
  assert.strictEqual(billRes.body.is_zero_charge, true);
  assert.strictEqual(billRes.body.invoice.totalAmount, 0);
  assert.strictEqual(billRes.body.invoice.tierLabel, '< 15 minutes');

  // Negative Test 1: Unauthenticated exit attempt is strictly rejected (HTTP 401)
  const unauthExit = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {});
  assert.strictEqual(unauthExit.statusCode, 401, 'Unauthenticated exit must return 401 Unauthorized');
  assert.strictEqual(unauthExit.body.success, false);
  assert.ok(unauthExit.body.error.includes('Unauthorized'));

  // Negative Test 2: Spoofed operator ID in body or header is strictly rejected (HTTP 401)
  const spoofedExit = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {
    operator_id: 'OP-ATTENDANT-01'
  }, {
    'x-operator-id': 'OP-ATTENDANT-01'
  });
  assert.strictEqual(spoofedExit.statusCode, 401, 'Spoofed operator ID without cryptographic token must return 401');
  assert.strictEqual(spoofedExit.body.success, false);

  // Verify slot remains OCCUPIED after rejected unauthenticated attempts
  const slotStillOccupied = await db.get('SELECT is_occupied, current_session_id FROM slots WHERE slot_id = ?', slotId);
  assert.strictEqual(slotStillOccupied.is_occupied, 1, 'Slot must NOT be released for unauthenticated exit attempt');

  // Negative Test 3: Tampered or invalid token is strictly rejected (HTTP 401)
  const tamperedExit = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {}, {
    'Authorization': 'Bearer eyJhbGciOiJIUzI1NiJ9.invalid.signature'
  });
  assert.strictEqual(tamperedExit.statusCode, 401, 'Tampered token must return 401');

  // Negative Test 4: Wrong attendant credentials strictly rejected (HTTP 401)
  const wrongPassRes = await makeRequest('POST', '/api/auth/login', {
    username: 'OP-ATTENDANT-01',
    password: 'wrong-insecure-password'
  });
  assert.strictEqual(wrongPassRes.statusCode, 401, 'Wrong password must return 401');
  assert.strictEqual(wrongPassRes.body.success, false);

  // Negative Test 5: Missing credentials rejected (HTTP 400)
  const missingCredsRes = await makeRequest('POST', '/api/auth/login', {
    username: 'OP-ATTENDANT-01'
  });
  assert.strictEqual(missingCredsRes.statusCode, 400, 'Missing password must return 400');

  // Positive Test: Authenticate attendant via /api/auth/login to obtain verified token
  const loginRes = await makeRequest('POST', '/api/auth/login', {
    username: 'OP-ATTENDANT-01',
    password: 'test-attendant-password-2026'
  });
  assert.strictEqual(loginRes.statusCode, 200);
  assert.strictEqual(loginRes.body.success, true);
  assert.strictEqual(loginRes.body.operator_id, 'OP-ATTENDANT-01');
  assert.ok(loginRes.body.token, 'Must return signed operator session token');

  const operatorToken = loginRes.body.token;

  // Attempt exit with verified attendant token: must succeed under under-15-minute complimentary tier
  const authExit = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {}, {
    'Authorization': `Bearer ${operatorToken}`
  });
  assert.strictEqual(authExit.statusCode, 200, 'Authenticated exit must succeed with HTTP 200');
  assert.strictEqual(authExit.body.status, 'COMPLETED');
  assert.strictEqual(authExit.body.slot_freed, slotId);
  assert.strictEqual(authExit.body.total_amount, 0);

  // Verify slot is freed in database
  const slot = await db.get('SELECT is_occupied, current_session_id FROM slots WHERE slot_id = ?', slotId);
  assert.strictEqual(slot.is_occupied, 0, 'Slot must be released upon authenticated complimentary exit');
  assert.strictEqual(slot.current_session_id, null);

  // Verify audit log has recorded the authenticated operator identity
  const auditRow = await db.get('SELECT * FROM audit_events WHERE entity_id = ? ORDER BY timestamp DESC LIMIT 1', sessId);
  assert.ok(auditRow, 'Audit event must exist for completed exit');
  assert.strictEqual(auditRow.operator_id, 'OP-ATTENDANT-01', 'Audit log must record verified operator identity');

  // Clean up
  await db.run('DELETE FROM evidence WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate = ?)', plate);
  await db.run('DELETE FROM payments WHERE vehicle_plate = ?', plate);
  await db.run('DELETE FROM sessions WHERE vehicle_plate = ?', plate);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
});

test('Scenario 2: Unpaid session is strictly rejected at exit gate (402 Payment Required)', async () => {
  const sessId = 'SES-UNPAID-' + Date.now();
  const plate = 'MH12UNPAID';
  const slotId = '4W-04';
  const entryTime = new Date(Date.now() - 45 * 60 * 1000).toISOString(); // 45 mins ago (₹100 slab)

  // Pre-test cleanup for deterministic isolation
  await db.run('DELETE FROM evidence WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate = ?)', plate);
  await db.run('DELETE FROM payments WHERE vehicle_plate = ?', plate);
  await db.run('DELETE FROM sessions WHERE vehicle_plate = ?', plate);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);

  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  // Attempt exit without prior payment
  const exitRes = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {});
  assert.strictEqual(exitRes.statusCode, 402, 'Must return 402 Payment Required');
  assert.strictEqual(exitRes.body.success, false);
  assert.strictEqual(exitRes.body.requires_payment, true);
  assert.strictEqual(exitRes.body.total_amount, 100);

  // Attempt exit even WITH authenticated attendant token: must still return 402 Payment Required (strict payment validation)
  const loginRes = await makeRequest('POST', '/api/auth/login', { username: 'OP-ATTENDANT-01', password: 'test-attendant-password-2026' });
  const authExitRes = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {}, {
    'Authorization': `Bearer ${loginRes.body.token}`
  });
  assert.strictEqual(authExitRes.statusCode, 402, 'Attendant token cannot bypass payment for billable session');
  assert.strictEqual(authExitRes.body.requires_payment, true);

  // Verify slot remains OCCUPIED
  const slot = await db.get('SELECT is_occupied, current_session_id FROM slots WHERE slot_id = ?', slotId);
  assert.strictEqual(slot.is_occupied, 1, 'Slot must NOT be released for unpaid vehicle');
  assert.strictEqual(slot.current_session_id, sessId);

  // Clean up
  await db.run('DELETE FROM evidence WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate = ?)', plate);
  await db.run('DELETE FROM payments WHERE vehicle_plate = ?', plate);
  await db.run('DELETE FROM sessions WHERE vehicle_plate = ?', plate);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
  await db.run('UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = ?', slotId);
});

test('Scenario 3: Normal Payment-Before-Exit Workflow (Pay -> Exit Pass -> Barrier Exit -> Slot Freed)', async () => {
  const randSuffix = Math.floor(1000 + Math.random() * 9000);
  const sessId = 'SES-FLOW-' + Date.now();
  const plate = 'MH12FL' + randSuffix;
  const slotId = '4W-05';
  const entryTime = new Date(Date.now() - 40 * 60 * 1000).toISOString(); // 40 mins (₹100)

  // Pre-test clean up
  await db.run('DELETE FROM evidence WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate = ?)', plate);
  await db.run('DELETE FROM notifications WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate = ?)', plate);
  await db.run('DELETE FROM payments WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate = ?)', plate);
  await db.run('DELETE FROM sessions WHERE vehicle_plate = ?', plate);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);

  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  // 1. Create Razorpay Order
  const orderRes = await makeRequest('POST', '/api/payments/razorpay/order', { session_id: sessId });
  assert.strictEqual(orderRes.statusCode, 200);
  assert.strictEqual(orderRes.body.amount, 100);
  assert.strictEqual(orderRes.body.amountInPaise, 10000);
  const orderId = orderRes.body.orderId;

  // 2. Verify Razorpay Payment using valid HMAC
  const payId = 'pay_flow_' + Date.now();
  const validSig = computeTestSignature(orderId, payId);
  const verifyRes = await makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: sessId,
    razorpay_order_id: orderId,
    razorpay_payment_id: payId,
    razorpay_signature: validSig
  });
  assert.strictEqual(verifyRes.statusCode, 200);
  assert.strictEqual(verifyRes.body.success, true);
  assert.strictEqual(verifyRes.body.slot_freed, null, 'Slot must NOT be released upon payment verification');
  assert.strictEqual(verifyRes.body.session_completed, false, 'Session must not be completed yet');
  assert.ok(verifyRes.body.exit_pass, 'Must return signed exit authorization pass');
  assert.strictEqual(verifyRes.body.exit_pass.graceMinutes, 15);

  // Verify DB state: session is PAID, but slot is STILL OCCUPIED!
  const sessAfterPay = await db.get('SELECT status FROM sessions WHERE session_id = ?', sessId);
  assert.strictEqual(sessAfterPay.status, 'PAID');
  const slotAfterPay = await db.get('SELECT is_occupied FROM slots WHERE slot_id = ?', slotId);
  assert.strictEqual(slotAfterPay.is_occupied, 1, 'Slot must remain occupied after payment');

  // 3. Vehicle reaches barrier and exits (/api/sessions/:id/exit)
  const exitRes = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {});
  assert.strictEqual(exitRes.statusCode, 200);
  assert.strictEqual(exitRes.body.status, 'COMPLETED');
  assert.strictEqual(exitRes.body.slot_freed, slotId);

  // Verify DB state: session COMPLETED and slot FREED
  const sessFinal = await db.get('SELECT status FROM sessions WHERE session_id = ?', sessId);
  assert.strictEqual(sessFinal.status, 'COMPLETED');
  const slotFinal = await db.get('SELECT is_occupied, current_session_id FROM slots WHERE slot_id = ?', slotId);
  assert.strictEqual(slotFinal.is_occupied, 0);
  assert.strictEqual(slotFinal.current_session_id, null);

  // Clean up
  await db.run('DELETE FROM evidence WHERE session_id = ?', sessId);
  await db.run('DELETE FROM notifications WHERE session_id = ?', sessId);
  await db.run('DELETE FROM payments WHERE session_id = ?', sessId);
  await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
});

test('Scenario 4: Grace period expiration and double-charge prevention (Reconciliation)', async () => {
  const randSuffix = Math.floor(1000 + Math.random() * 9000);
  const sessId = 'SES-GRACE-EXP-' + Date.now();
  const plate = 'MH12GR' + randSuffix;
  const slotId = '4W-06';
  // Entered 85 minutes ago (originally ₹250 slab)
  const entryTime = new Date(Date.now() - 85 * 60 * 1000).toISOString();

  // Pre-test clean up
  await db.run('DELETE FROM evidence WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate = ?)', plate);
  await db.run('DELETE FROM notifications WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate = ?)', plate);
  await db.run('DELETE FROM payments WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate = ?)', plate);
  await db.run('DELETE FROM sessions WHERE vehicle_plate = ?', plate);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);

  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'PAID', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  // Record an expired payment made 30 minutes ago (> 15-minute grace limit!) for ₹100 (when vehicle had parked for 55 mins)
  const expiredPaymentTime = new Date(Date.now() - 30 * 60 * 1000).toISOString();
  await db.run(`
    INSERT INTO payments (payment_id, session_id, vehicle_plate, provider_ref, amount, status, method, confirmation_timestamp, reconciliation_status, signature_hash)
    VALUES (?, ?, ?, 'ORDER_OLD', 100, 'SUCCESS', 'RAZORPAY', ?, 'VERIFIED', 'SIG_OLD')
  `, 'PAY-OLD-' + Date.now(), sessId, plate, expiredPaymentTime);

  // Check bill API: should report grace_expired = true, previously_paid = 100, additional_due = 150 (250 total - 100 paid)
  const billRes = await makeRequest('GET', `/api/sessions/${sessId}/bill`);
  assert.strictEqual(billRes.statusCode, 200);
  assert.strictEqual(billRes.body.grace_expired, true);
  assert.strictEqual(billRes.body.previously_paid, 100);
  assert.strictEqual(billRes.body.additional_due, 150);
  assert.strictEqual(billRes.body.current_total, 250);

  // Attempt exit before settling difference: should reject with 402 for additional due
  const exitAttempt = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {});
  assert.strictEqual(exitAttempt.statusCode, 402);
  assert.strictEqual(exitAttempt.body.grace_expired, true);
  assert.strictEqual(exitAttempt.body.additional_due, 150);

  // Settle additional due ₹150 via second Razorpay payment using valid HMAC
  const secondPayId = 'PAY-ADD-' + Date.now();
  const secondSig = computeTestSignature('order_add_150', secondPayId);
  const verifySecond = await makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: sessId,
    razorpay_order_id: 'order_add_150',
    razorpay_payment_id: secondPayId,
    razorpay_signature: secondSig,
    amount: 150
  });
  assert.strictEqual(verifySecond.statusCode, 200);

  // Now attempt exit: should succeed!
  const exitSecond = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {});
  assert.strictEqual(exitSecond.statusCode, 200);
  assert.strictEqual(exitSecond.body.status, 'COMPLETED');

  // Verify total payments recorded are ₹100 and ₹150 (Total ₹250, never accidentally double-charged ₹250 + ₹250)
  const allPayments = await db.all('SELECT amount FROM payments WHERE session_id = ?', sessId);
  const sumPaid = allPayments.reduce((acc, p) => acc + parseFloat(p.amount), 0);
  assert.strictEqual(sumPaid, 250);

  // Clean up
  await db.run('DELETE FROM evidence WHERE session_id = ?', sessId);
  await db.run('DELETE FROM notifications WHERE session_id = ?', sessId);
  await db.run('DELETE FROM payments WHERE session_id = ?', sessId);
  await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
  await db.run('UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = ?', slotId);
});

test('Scenario 5: Administrator Manual Exit Override with audit logging', async () => {
  const sessId = 'SES-ADMIN-OVERRIDE-' + Date.now();
  const plate = 'MH12ADMIN01';
  const slotId = '4W-07';
  const entryTime = new Date(Date.now() - 60 * 60 * 1000).toISOString();

  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  // 1. Reject override without reason
  const noReason = await makeRequest('POST', `/api/sessions/${sessId}/admin-exit-override`, {
    operator_id: 'SUPERVISOR_01'
  });
  assert.strictEqual(noReason.statusCode, 400);

  // 2. Successful override with operator and detailed justification
  const overrideRes = await makeRequest('POST', `/api/sessions/${sessId}/admin-exit-override`, {
    operator_id: 'SUPERVISOR_01',
    reason: 'Emergency ambulance evacuation authorized by facility manager'
  });
  assert.strictEqual(overrideRes.statusCode, 200);
  assert.strictEqual(overrideRes.body.success, true);
  assert.strictEqual(overrideRes.body.override, true);
  assert.strictEqual(overrideRes.body.slot_freed, slotId);

  // Verify slot is freed in database
  const slot = await db.get('SELECT is_occupied FROM slots WHERE slot_id = ?', slotId);
  assert.strictEqual(slot.is_occupied, 0);

  // Verify audit event was logged
  const audit = await db.get("SELECT * FROM audit_events WHERE entity_id = ? AND action = 'ADMIN_EXIT_OVERRIDE'", sessId);
  assert.ok(audit, 'Audit event must exist for admin exit override');
  assert.strictEqual(audit.operator_id, 'SUPERVISOR_01');
  assert.ok(audit.reason.includes('Emergency ambulance evacuation'));

  // Clean up
  await db.run('DELETE FROM audit_events WHERE entity_id = ?', sessId);
  await db.run('DELETE FROM payments WHERE session_id = ?', sessId);
  await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
});

test('Scenario 6: Proposed 10-day ban is non-enforced flag pending policy approval', () => {
  // Parked for 181 minutes (> 180 min)
  const invoice = generateParkingInvoice({
    session_id: 'SES-BAN-TEST',
    vehicle_plate: 'MH12BAN01',
    slot_id: '4W-08',
    category: '4W',
    entry_time: new Date(Date.now() - 181 * 60 * 1000).toISOString()
  });

  assert.strictEqual(invoice.tierLabel, '> 180 minutes');
  assert.strictEqual(invoice.basicCharge, 1000);
  assert.strictEqual(invoice.appliesBan, true);
  assert.strictEqual(invoice.banDays, 10);
  assert.strictEqual(invoice.proposedBan, true, 'Ban must be flagged as proposed');
  assert.strictEqual(invoice.isBanEnforced, false, 'Ban must NOT be enforced without policy authorization');
});

test('Scenario 7: Pending fine applies ONLY when vehicle has prior unpaid violation', () => {
  const normalVehicleInvoice = generateParkingInvoice({
    session_id: 'SES-NO-FINE',
    vehicle_plate: 'MH12CLEAN',
    slot_id: '4W-09',
    category: '4W',
    entry_time: new Date(Date.now() - 30 * 60 * 1000).toISOString() // 30m
  }, new Date(), null, { has_pending_fine: 0 });

  assert.strictEqual(normalVehicleInvoice.hasPendingFine, false);
  assert.strictEqual(normalVehicleInvoice.basicCharge, 100);
  assert.strictEqual(normalVehicleInvoice.totalAmount, 100);

  const fineVehicleInvoice = generateParkingInvoice({
    session_id: 'SES-HAS-FINE',
    vehicle_plate: 'MH12VIOLATION',
    slot_id: '4W-10',
    category: '4W',
    entry_time: new Date(Date.now() - 30 * 60 * 1000).toISOString() // 30m
  }, new Date(), null, { has_pending_fine: 1 });

  assert.strictEqual(fineVehicleInvoice.hasPendingFine, true);
  assert.strictEqual(fineVehicleInvoice.basicCharge, 100);
  assert.strictEqual(fineVehicleInvoice.fineAmount, 100);
  assert.strictEqual(fineVehicleInvoice.totalAmount, 200, 'Up to 60m with pending fine total is ₹200');
});

test('Scenario 8: Missing EXIT_PASS_SECRET fails closed when missing in production mode', () => {
  const origEnv = process.env.NODE_ENV;
  const origSecret = process.env.EXIT_PASS_SECRET;
  const origSalt = process.env.PII_HASH_SALT;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.EXIT_PASS_SECRET;
    delete process.env.PII_HASH_SALT;

    assert.throws(() => {
      getExitPassSecret();
    }, /CRITICAL SECURITY: EXIT_PASS_SECRET is missing/);

    assert.throws(() => {
      generateExitPass({ session_id: 'SES-TEST', vehicle_plate: 'MH12TEST', slot_id: '4W-01' });
    }, /CRITICAL SECURITY: EXIT_PASS_SECRET is missing/);
  } finally {
    process.env.NODE_ENV = origEnv;
    if (origSecret) process.env.EXIT_PASS_SECRET = origSecret;
    if (origSalt) process.env.PII_HASH_SALT = origSalt;
  }
});

test('Scenario 9: Tampered or invalid Razorpay signature is strictly rejected with HTTP 400', async () => {
  const randSuffix = Math.floor(1000 + Math.random() * 9000);
  const sessId = 'SES-SIG-FAIL-' + Date.now();
  const plate = 'MH12BAD' + randSuffix;
  const slotId = '4W-07';
  const entryTime = new Date().toISOString();

  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);

  // Send forged / tampered signature
  const res = await makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: sessId,
    razorpay_order_id: 'order_valid_123',
    razorpay_payment_id: 'pay_valid_123',
    razorpay_signature: 'forged_fake_signature_hash_attempt'
  });

  assert.strictEqual(res.statusCode, 400, 'Must return 400 Bad Request on invalid HMAC');
  assert.strictEqual(res.body.success, false);
  assert.ok(res.body.error.includes('signature'), 'Error must specify signature verification failure');

  // Verify payment was NOT recorded
  const payCount = await db.get('SELECT COUNT(*) as cnt FROM payments WHERE session_id = ?', sessId);
  assert.strictEqual(parseInt(payCount.cnt, 10), 0);

  // Clean up
  await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
});

test('Scenario 10: Zero-charge session with outstanding authorized fine is strictly rejected at exit gate (HTTP 402)', async () => {
  const randSuffix = Math.floor(1000 + Math.random() * 9000);
  const sessId = 'SES-FINE-BLOCK-' + Date.now();
  const plate = 'MH12FINEREQ' + randSuffix;
  const slotId = '4W-08';
  // Parked for 8 minutes (ordinarily ₹0 complimentary free tier)
  const entryTime = new Date(Date.now() - 8 * 60 * 1000).toISOString();

  // Clean up
  await db.run('DELETE FROM evidence WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate = ?)', plate);
  await db.run('DELETE FROM notifications WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate = ?)', plate);
  await db.run('DELETE FROM payments WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate = ?)', plate);
  await db.run('DELETE FROM sessions WHERE vehicle_plate = ?', plate);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);

  // Vehicle with has_pending_fine = 1
  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, has_pending_fine, created_at) VALUES (?, ?, 1, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  // Attempt exit without settling the fine
  const exitAttempt = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {});
  assert.strictEqual(exitAttempt.statusCode, 402, 'Must reject zero-charge exit when outstanding fine exists');
  assert.strictEqual(exitAttempt.body.requires_payment, true);
  assert.strictEqual(exitAttempt.body.fine_amount, 50, 'Must demand payment of the ₹50 fine');
  assert.strictEqual(exitAttempt.body.total_amount, 50);

  // Verify slot remains OCCUPIED
  const slotStillOccupied = await db.get('SELECT is_occupied FROM slots WHERE slot_id = ?', slotId);
  assert.strictEqual(slotStillOccupied.is_occupied, 1);

  // Settle the ₹50 fine via verified Razorpay payment
  const payId = 'pay_fine_' + Date.now();
  const orderId = 'order_fine_50';
  const sig = computeTestSignature(orderId, payId);
  const verifyRes = await makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: sessId,
    razorpay_order_id: orderId,
    razorpay_payment_id: payId,
    razorpay_signature: sig,
    amount: 50
  });
  assert.strictEqual(verifyRes.statusCode, 200);

  // Now attempt exit: should succeed!
  const exitSecond = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {});
  assert.strictEqual(exitSecond.statusCode, 200);
  assert.strictEqual(exitSecond.body.status, 'COMPLETED');
  assert.strictEqual(exitSecond.body.slot_freed, slotId);

  // Clean up
  await db.run('DELETE FROM evidence WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate = ?)', plate);
  await db.run('DELETE FROM payments WHERE vehicle_plate = ?', plate);
  await db.run('DELETE FROM sessions WHERE vehicle_plate = ?', plate);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
  await db.run('UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = ?', slotId);
});

test('Scenario 11: Exact Financial Reconciliation across all 5 slabs for both 4W and 2W', () => {
  const durations = [
    { sec: 10 * 60, label: '< 15m' },
    { sec: 45 * 60, label: '60m' },
    { sec: 75 * 60, label: '90m' },
    { sec: 120 * 60, label: '180m' },
    { sec: 240 * 60, label: '> 180m' }
  ];
  const categories = ['4W', '2W'];
  const fineStates = [false, true];

  for (const d of durations) {
    for (const cat of categories) {
      for (const hasFine of fineStates) {
        const dummySession = {
          session_id: 'SES-AUDIT-' + d.sec,
          vehicle_plate: 'MH12AUDIT',
          slot_id: '4W-01',
          category: cat,
          entry_time: new Date(Date.now() - d.sec * 1000).toISOString()
        };
        const invoice = generateParkingInvoice(dummySession, new Date(), null, { has_pending_fine: hasFine ? 1 : 0, category: cat });

        // 1. Basic Charge + Fine Amount strictly equals Total Amount
        const computedTotal = toCurrency(invoice.basicCharge + invoice.fineAmount);
        assert.strictEqual(computedTotal, invoice.totalAmount, `Failed sum check for ${d.label} ${cat} fine=${hasFine}`);

        // 2. Agency Share + Facility Share strictly equals Total Amount
        const splitTotal = toCurrency(invoice.agencyShare + invoice.facilityShare);
        assert.strictEqual(splitTotal, invoice.totalAmount, `Failed split check for ${d.label} ${cat} fine=${hasFine}`);

        // 3. Integer paise precision matches
        assert.strictEqual(toPaise(invoice.totalAmount), invoice.totalPaise);
        assert.strictEqual(toPaise(invoice.agencyShare) + toPaise(invoice.facilityShare), invoice.totalPaise);

        // 4. Verify 2W concession: basicCharge for 2W is exactly 50% of 4W basicCharge
        if (cat === '2W' && !hasFine && d.sec > 15 * 60) {
          const invoice4W = generateParkingInvoice({ ...dummySession, category: '4W' }, new Date(), null, { has_pending_fine: 0, category: '4W' });
          assert.strictEqual(invoice.basicCharge, invoice4W.basicCharge * 0.5, '2W must receive 50% discount on basic charge');
        }
      }
    }
  }
});

test('Scenario 12: Webhook signature verification uses exact original raw HTTP request body bytes', async () => {
  const randSuffix = Math.floor(1000 + Math.random() * 9000);
  const sessId = 'SES-WH-RAW-' + Date.now();
  const plate = 'MH12RAW' + randSuffix;
  const slotId = '4W-11';
  const entryTime = new Date(Date.now() - 40 * 60 * 1000).toISOString(); // 40 mins (₹100)

  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  // 1. Generate server order
  const orderRes = await makeRequest('POST', '/api/payments/razorpay/order', { session_id: sessId });
  assert.strictEqual(orderRes.statusCode, 200);
  const orderId = orderRes.body.orderId;
  const payId = 'pay_raw_' + Date.now();

  // 2. Build raw JSON payload with non-standard formatting (newlines and spacing)
  // If verified with JSON.stringify(), keys/formatting would mismatch. Raw byte verification succeeds!
  const rawPayload = `{\n  "event": "payment.captured",\n  "payload": {\n    "payment": {\n      "entity": {\n        "id": "${payId}",\n        "amount": 10000,\n        "currency": "INR",\n        "order_id": "${orderId}",\n        "status": "captured",\n        "notes": {\n          "session_id": "${sessId}"\n        }\n      }\n    }\n  }\n}`;
  const sig = crypto.createHmac('sha256', TEST_RAZORPAY_SECRET).update(rawPayload).digest('hex');

  const webhookRes = await makeRequest('POST', '/api/payments/webhook', rawPayload, {
    'x-razorpay-signature': sig
  });

  assert.strictEqual(webhookRes.statusCode, 200);
  assert.strictEqual(webhookRes.body.success, true);
  assert.strictEqual(webhookRes.body.reconciliation_status, 'VERIFIED');

  // Verify DB state: session is now PAID
  const sessRow = await db.get('SELECT status FROM sessions WHERE session_id = ?', sessId);
  assert.strictEqual(sessRow.status, 'PAID');

  // Clean up
  await db.run('DELETE FROM notifications WHERE session_id = ?', sessId).catch(() => {});
  await db.run('DELETE FROM evidence WHERE session_id = ?', sessId).catch(() => {});
  await db.run('DELETE FROM payments WHERE session_id = ?', sessId);
  await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
  await db.run('UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = ?', slotId);
});

test('Scenario 13: Webhook payload modification / tampering in transit is strictly rejected (HTTP 400)', async () => {
  const origPayload = JSON.stringify({
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: 'pay_tamper_' + Date.now(),
          amount: 10000,
          currency: 'INR',
          order_id: 'order_orig_123'
        }
      }
    }
  });

  // Valid signature for original payload
  const validSig = crypto.createHmac('sha256', TEST_RAZORPAY_SECRET).update(origPayload).digest('hex');

  // Tampered payload in transit (amount altered to 1000)
  const tamperedPayload = JSON.stringify({
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: 'pay_tamper_' + Date.now(),
          amount: 1000, // Tampered!
          currency: 'INR',
          order_id: 'order_orig_123'
        }
      }
    }
  });

  const res = await makeRequest('POST', '/api/payments/webhook', tamperedPayload, {
    'x-razorpay-signature': validSig
  });

  assert.strictEqual(res.statusCode, 400);
  assert.strictEqual(res.body.success, false);
  assert.match(res.body.error, /Invalid Razorpay webhook signature/);
});

test('Scenario 14: Webhook with invalid or missing signature is strictly rejected (HTTP 400)', async () => {
  const payload = JSON.stringify({ event: 'payment.captured', payload: {} });

  // Tampered signature
  const resBadSig = await makeRequest('POST', '/api/payments/webhook', payload, {
    'x-razorpay-signature': 'deadbeef_invalid_signature_hash_12345'
  });
  assert.strictEqual(resBadSig.statusCode, 400);
  assert.strictEqual(resBadSig.body.success, false);

  // Missing signature header
  const resNoSig = await makeRequest('POST', '/api/payments/webhook', payload);
  assert.strictEqual(resNoSig.statusCode, 400);
  assert.strictEqual(resNoSig.body.success, false);
});

test('Scenario 15: Payment amount and currency verification against server order and invoice (HTTP 400)', async () => {
  const randSuffix = Math.floor(1000 + Math.random() * 9000);
  const sessId = 'SES-WH-VERIF-' + Date.now();
  const plate = 'MH12CHK' + randSuffix;
  const slotId = '4W-12';
  const entryTime = new Date(Date.now() - 40 * 60 * 1000).toISOString(); // 40 mins (₹100)

  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  const orderRes = await makeRequest('POST', '/api/payments/razorpay/order', { session_id: sessId });
  const orderId = orderRes.body.orderId;

  // 1. Currency mismatch (USD instead of INR)
  const usdPayload = JSON.stringify({
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: 'pay_usd_' + Date.now(),
          amount: 10000,
          currency: 'USD',
          order_id: orderId,
          notes: { session_id: sessId }
        }
      }
    }
  });
  const usdSig = crypto.createHmac('sha256', TEST_RAZORPAY_SECRET).update(usdPayload).digest('hex');
  const usdRes = await makeRequest('POST', '/api/payments/webhook', usdPayload, { 'x-razorpay-signature': usdSig });
  assert.strictEqual(usdRes.statusCode, 400);
  assert.match(usdRes.body.error, /Invalid currency: received USD, expected INR/);

  // 2. Amount mismatch (Paid ₹20 instead of ₹100 due)
  const underpayPayload = JSON.stringify({
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: 'pay_under_' + Date.now(),
          amount: 2000, // ₹20
          currency: 'INR',
          order_id: orderId,
          notes: { session_id: sessId }
        }
      }
    }
  });
  const underpaySig = crypto.createHmac('sha256', TEST_RAZORPAY_SECRET).update(underpayPayload).digest('hex');
  const underpayRes = await makeRequest('POST', '/api/payments/webhook', underpayPayload, { 'x-razorpay-signature': underpaySig });
  assert.strictEqual(underpayRes.statusCode, 400);
  assert.match(underpayRes.body.error, /Payment amount mismatch: received ₹20, expected ₹100/);

  // 3. Amount mismatch on /api/payments/razorpay/verify
  const clientPayId = 'pay_client_under_' + Date.now();
  const verifySig = computeTestSignature(orderId, clientPayId);
  const verifyRes = await makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: sessId,
    razorpay_order_id: orderId,
    razorpay_payment_id: clientPayId,
    razorpay_signature: verifySig,
    amount: 20 // Attempted underpayment ₹20
  });
  assert.strictEqual(verifyRes.statusCode, 400);
  assert.match(verifyRes.body.error, /Payment amount mismatch: received ₹20, expected ₹100/);

  // Clean up
  await db.run('DELETE FROM notifications WHERE session_id = ?', sessId).catch(() => {});
  await db.run('DELETE FROM evidence WHERE session_id = ?', sessId).catch(() => {});
  await db.run('DELETE FROM payments WHERE session_id = ?', sessId);
  await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
  await db.run('UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = ?', slotId);
});

test('Scenario 16: Duplicate and out-of-order webhook delivery cannot alter an already reconciled payment', async () => {
  const randSuffix = Math.floor(1000 + Math.random() * 9000);
  const sessId = 'SES-WH-IDEMP-' + Date.now();
  const plate = 'MH12IDEMP' + randSuffix;
  const slotId = '4W-13';
  const entryTime = new Date(Date.now() - 40 * 60 * 1000).toISOString();

  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  const orderRes = await makeRequest('POST', '/api/payments/razorpay/order', { session_id: sessId });
  const orderId = orderRes.body.orderId;
  const payId = 'pay_idemp_' + Date.now();

  const payload = JSON.stringify({
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: payId,
          amount: 10000,
          currency: 'INR',
          order_id: orderId,
          status: 'captured',
          notes: { session_id: sessId }
        }
      }
    }
  });
  const sig = crypto.createHmac('sha256', TEST_RAZORPAY_SECRET).update(payload).digest('hex');

  // 1. Initial Webhook: Reconciles payment
  const firstRes = await makeRequest('POST', '/api/payments/webhook', payload, { 'x-razorpay-signature': sig });
  assert.strictEqual(firstRes.statusCode, 200);
  assert.strictEqual(firstRes.body.reconciliation_status, 'VERIFIED');

  // Verify DB state
  const payInDb = await db.get('SELECT * FROM payments WHERE payment_id = ?', payId);
  assert.strictEqual(payInDb.status, 'SUCCESS');
  assert.strictEqual(payInDb.reconciliation_status, 'VERIFIED');
  const confirmTime = payInDb.confirmation_timestamp;

  // 2. Duplicate Delivery: Exactly identical webhook arrives again
  const duplicateRes = await makeRequest('POST', '/api/payments/webhook', payload, { 'x-razorpay-signature': sig });
  assert.strictEqual(duplicateRes.statusCode, 200);
  assert.strictEqual(duplicateRes.body.duplicate, true);
  assert.strictEqual(duplicateRes.body.idempotent, true);

  // Check DB state: unchanged
  const payAfterDup = await db.get('SELECT * FROM payments WHERE payment_id = ?', payId);
  assert.strictEqual(payAfterDup.confirmation_timestamp, confirmTime);

  // 3. Out-of-order Delivery: Late payment.failed event arrives for the already reconciled order
  const failedPayload = JSON.stringify({
    event: 'payment.failed',
    payload: {
      payment: {
        entity: {
          id: 'pay_failed_late_' + Date.now(),
          amount: 10000,
          currency: 'INR',
          order_id: orderId,
          status: 'failed',
          notes: { session_id: sessId }
        }
      }
    }
  });
  const failedSig = crypto.createHmac('sha256', TEST_RAZORPAY_SECRET).update(failedPayload).digest('hex');
  const outOfOrderRes = await makeRequest('POST', '/api/payments/webhook', failedPayload, { 'x-razorpay-signature': failedSig });
  assert.strictEqual(outOfOrderRes.statusCode, 200);
  assert.strictEqual(outOfOrderRes.body.out_of_order, true);
  assert.strictEqual(outOfOrderRes.body.idempotent, true);

  // Confirm DB state: session is still PAID, initial payment remains SUCCESS & VERIFIED!
  const sessStillPaid = await db.get('SELECT status FROM sessions WHERE session_id = ?', sessId);
  assert.strictEqual(sessStillPaid.status, 'PAID');
  const originalPaymentStillVerified = await db.get('SELECT * FROM payments WHERE payment_id = ?', payId);
  assert.strictEqual(originalPaymentStillVerified.status, 'SUCCESS');
  assert.strictEqual(originalPaymentStillVerified.reconciliation_status, 'VERIFIED');

  // Clean up
  await db.run('DELETE FROM notifications WHERE session_id = ?', sessId).catch(() => {});
  await db.run('DELETE FROM evidence WHERE session_id = ?', sessId).catch(() => {});
  await db.run('DELETE FROM payments WHERE session_id = ?', sessId);
  await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
  await db.run('UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = ?', slotId);
});

test('Scenario 17: Payment Identity Invariant — Single Canonical Payment ID across Checkout Callback, Server Verification, Webhook Delivery and Database Persistence', async () => {
  const randSuffix = Math.floor(1000 + Math.random() * 9000);
  const sessId = 'SES-CANONICAL-' + Date.now();
  const plate = 'MH12CANON' + randSuffix;
  const slotId = '4W-14';
  const entryTime = new Date(Date.now() - 35 * 60 * 1000).toISOString(); // 35 min -> ₹100 tier
  const canonicalPaymentId = 'pay_canonical_' + Date.now();

  // 1. Setup vehicle, session, slot
  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  // 2. Create server-side Razorpay order
  const orderRes = await makeRequest('POST', '/api/payments/razorpay/order', { session_id: sessId });
  assert.strictEqual(orderRes.statusCode, 200);
  const orderId = orderRes.body.orderId;

  // 3. Client Checkout Verification Callback (POST /api/payments/razorpay/verify)
  const clientSig = computeTestSignature(orderId, canonicalPaymentId);
  const verifyRes = await makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: sessId,
    razorpay_order_id: orderId,
    razorpay_payment_id: canonicalPaymentId,
    razorpay_signature: clientSig,
    currency: 'INR',
    amount: 100
  });

  assert.strictEqual(verifyRes.statusCode, 200);
  assert.strictEqual(verifyRes.body.success, true);
  assert.strictEqual(verifyRes.body.payment_id, canonicalPaymentId, 'Verification response payment_id must match client callback');
  assert.strictEqual(verifyRes.body.order_id, orderId);
  assert.ok(verifyRes.body.exit_pass, 'Exit pass must be issued');

  // 4. Verify Database Persistence (direct SQL query)
  const dbPayments = await db.all("SELECT * FROM payments WHERE session_id = ? AND status = 'SUCCESS'", sessId);
  assert.strictEqual(dbPayments.length, 1, 'Exactly one SUCCESS payment record must exist in DB');
  assert.strictEqual(dbPayments[0].payment_id, canonicalPaymentId, 'Database payment_id must strictly equal canonical payment ID');
  assert.strictEqual(dbPayments[0].provider_ref, orderId, 'Database provider_ref must equal order ID');
  assert.strictEqual(dbPayments[0].reconciliation_status, 'VERIFIED');

  // 5. Verify Billing Endpoint Read-Back (GET /api/sessions/:id/bill)
  const billRes = await makeRequest('GET', `/api/sessions/${sessId}/bill`);
  assert.strictEqual(billRes.statusCode, 200);
  assert.strictEqual(billRes.body.already_paid, true);
  assert.strictEqual(billRes.body.exit_authorized, true);
  assert.strictEqual(billRes.body.payment_id, canonicalPaymentId, 'Bill endpoint must report identical canonical payment ID');

  // 6. Asynchronous Webhook Delivery with the EXACT SAME canonical payment ID
  const webhookPayload = JSON.stringify({
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: canonicalPaymentId, // Exact same ID
          amount: 10000,
          currency: 'INR',
          order_id: orderId,
          status: 'captured',
          notes: { session_id: sessId }
        }
      }
    }
  });
  const webhookSig = crypto.createHmac('sha256', TEST_RAZORPAY_SECRET).update(webhookPayload).digest('hex');
  const webhookRes = await makeRequest('POST', '/api/payments/webhook', webhookPayload, { 'x-razorpay-signature': webhookSig });

  assert.strictEqual(webhookRes.statusCode, 200);
  assert.strictEqual(webhookRes.body.duplicate, true, 'Webhook with identical payment_id must be recognized as duplicate');
  assert.strictEqual(webhookRes.body.idempotent, true, 'Webhook must process idempotently');

  // 7. Verify Database Payment Rows Remain Strictly Invariant (No duplicate rows inserted)
  const dbPaymentsAfterWebhook = await db.all("SELECT * FROM payments WHERE session_id = ? AND status = 'SUCCESS'", sessId);
  assert.strictEqual(dbPaymentsAfterWebhook.length, 1, 'Database payment row count must remain exactly 1 after webhook');
  assert.strictEqual(dbPaymentsAfterWebhook[0].payment_id, canonicalPaymentId);

  // 8. Vehicle Exit Barrier Clearance
  const exitRes = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {
    exit_pass_signature: verifyRes.body.exit_pass.signature,
    operator_id: 'OP-TEST-BARRIER'
  });
  assert.strictEqual(exitRes.statusCode, 200);
  assert.strictEqual(exitRes.body.success, true);
  assert.strictEqual(exitRes.body.slot_freed, slotId);

  // Clean up
  await db.run('DELETE FROM notifications WHERE session_id = ?', sessId).catch(() => {});
  await db.run('DELETE FROM evidence WHERE session_id = ?', sessId).catch(() => {});
  await db.run('DELETE FROM payments WHERE session_id = ?', sessId);
  await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
  await db.run('UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = ?', slotId);
});

test('Scenario 18: Failed Test Payment is strictly rejected at verification, records no verified payment, and blocks exit gate (HTTP 402)', async () => {
  const randSuffix = Math.floor(1000 + Math.random() * 9000);
  const sessId = 'SES-FAIL-' + Date.now();
  const plate = 'MH12FA' + randSuffix;
  const slotId = '4W-06';
  const entryTime = new Date(Date.now() - 45 * 60 * 1000).toISOString();

  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  const orderRes = await makeRequest('POST', '/api/payments/razorpay/order', { session_id: sessId });
  assert.strictEqual(orderRes.statusCode, 200);
  const orderId = orderRes.body.orderId;

  const failedPayId = 'pay_failed_declined_' + Date.now();
  const failedSig = computeTestSignature(orderId, failedPayId);
  const verifyRes = await makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: sessId,
    razorpay_order_id: orderId,
    razorpay_payment_id: failedPayId,
    razorpay_signature: failedSig
  });
  assert.strictEqual(verifyRes.statusCode, 400, 'Verification must return HTTP 400 for failed payment');
  assert.strictEqual(verifyRes.body.success, false);
  assert.ok(verifyRes.body.error.includes('not captured'), 'Error must indicate payment is not captured');

  const sessAfter = await db.get('SELECT status FROM sessions WHERE session_id = ?', sessId);
  assert.strictEqual(sessAfter.status, 'ACTIVE', 'Session must remain ACTIVE after failed payment');
  const verifiedPayment = await db.get("SELECT * FROM payments WHERE session_id = ? AND status = 'SUCCESS'", sessId);
  assert.strictEqual(verifiedPayment, undefined, 'No verified payment must exist');

  const exitRes = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {});
  assert.strictEqual(exitRes.statusCode, 402, 'Exit gate must reject vehicle exit when payment failed');
  assert.strictEqual(exitRes.body.success, false);
  assert.strictEqual(exitRes.body.requires_payment, true);

  const slotAfter = await db.get('SELECT is_occupied FROM slots WHERE slot_id = ?', slotId);
  assert.strictEqual(slotAfter.is_occupied, 1, 'Bay must remain occupied after failed payment');

  await db.run('DELETE FROM payments WHERE session_id = ?', sessId);
  await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
  await db.run('UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = ?', slotId);
});

test('Scenario 19: Retry after Failed Payment successfully completes, updates database, issues exit pass, and frees bay', async () => {
  const randSuffix = Math.floor(1000 + Math.random() * 9000);
  const sessId = 'SES-RETRY-' + Date.now();
  const plate = 'MH12RE' + randSuffix;
  const slotId = '4W-07';
  const entryTime = new Date(Date.now() - 45 * 60 * 1000).toISOString();

  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  const order1 = await makeRequest('POST', '/api/payments/razorpay/order', { session_id: sessId });
  const failPayId = 'pay_declined_retry_' + Date.now();
  await makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: sessId,
    razorpay_order_id: order1.body.orderId,
    razorpay_payment_id: failPayId,
    razorpay_signature: computeTestSignature(order1.body.orderId, failPayId)
  });

  const succPayId = 'pay_succ_retry_' + Date.now();
  const verifyRes = await makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: sessId,
    razorpay_order_id: order1.body.orderId,
    razorpay_payment_id: succPayId,
    razorpay_signature: computeTestSignature(order1.body.orderId, succPayId)
  });
  assert.strictEqual(verifyRes.statusCode, 200, 'Retry payment must succeed');
  assert.strictEqual(verifyRes.body.success, true);
  assert.ok(verifyRes.body.exit_pass, 'Exit authorization pass must be issued on retry');

  const sessPaid = await db.get('SELECT status FROM sessions WHERE session_id = ?', sessId);
  assert.strictEqual(sessPaid.status, 'PAID');

  const exitRes = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {});
  assert.strictEqual(exitRes.statusCode, 200);
  assert.strictEqual(exitRes.body.status, 'COMPLETED');
  assert.strictEqual(exitRes.body.slot_freed, slotId);

  const slotFreed = await db.get('SELECT is_occupied FROM slots WHERE slot_id = ?', slotId);
  assert.strictEqual(slotFreed.is_occupied, 0);

  await db.run('DELETE FROM notifications WHERE session_id = ?', sessId).catch(() => {});
  await db.run('DELETE FROM evidence WHERE session_id = ?', sessId).catch(() => {});
  await db.run('DELETE FROM payments WHERE session_id = ?', sessId);
  await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
  await db.run('UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = ?', slotId);
});

test('Scenario 20: Duplicate bay release on an already completed session is idempotent and preserves inventory', async () => {
  const randSuffix = Math.floor(1000 + Math.random() * 9000);
  const sessId = 'SES-DUP-EXIT-' + Date.now();
  const plate = 'MH12DX' + randSuffix;
  const slotId = '4W-08';
  const entryTime = new Date(Date.now() - 50 * 60 * 1000).toISOString();

  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  const orderRes = await makeRequest('POST', '/api/payments/razorpay/order', { session_id: sessId });
  const payId = 'pay_dup_exit_' + Date.now();
  await makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: sessId,
    razorpay_order_id: orderRes.body.orderId,
    razorpay_payment_id: payId,
    razorpay_signature: computeTestSignature(orderRes.body.orderId, payId)
  });

  const exit1 = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {});
  assert.strictEqual(exit1.statusCode, 200);
  assert.strictEqual(exit1.body.status, 'COMPLETED');
  assert.strictEqual(exit1.body.slot_freed, slotId);

  const exit2 = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {});
  assert.strictEqual(exit2.statusCode, 200);
  assert.strictEqual(exit2.body.idempotent, true);
  assert.strictEqual(exit2.body.status, 'COMPLETED');
  assert.strictEqual(exit2.body.slot_freed, slotId);

  await db.run('DELETE FROM notifications WHERE session_id = ?', sessId).catch(() => {});
  await db.run('DELETE FROM evidence WHERE session_id = ?', sessId).catch(() => {});
  await db.run('DELETE FROM payments WHERE session_id = ?', sessId);
  await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
  await db.run('UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = ?', slotId);
});

test('Scenario 21: Client amount tampering during order creation is rejected with HTTP 400 (Never trust browser amount)', async () => {
  const randSuffix = Math.floor(1000 + Math.random() * 9000);
  const sessId = 'SES-TAMPER-' + Date.now();
  const plate = 'MH12TM' + randSuffix;
  const slotId = '4W-09';
  const entryTime = new Date(Date.now() - 40 * 60 * 1000).toISOString();

  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  const tamperRes = await makeRequest('POST', '/api/payments/razorpay/order', {
    session_id: sessId,
    amount: 1
  });
  assert.strictEqual(tamperRes.statusCode, 400, 'Tampered amount must be rejected with HTTP 400');
  assert.strictEqual(tamperRes.body.success, false);
  assert.ok(tamperRes.body.error.includes('Invalid payment amount'));

  await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
  await db.run('UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = ?', slotId);
});

test('Scenario 22: Webhook payment.failed event records failed payment, preserves active session, and blocks exit gate', async () => {
  const randSuffix = Math.floor(1000 + Math.random() * 9000);
  const sessId = 'SES-WH-FAIL-' + Date.now();
  const plate = 'MH12WF' + randSuffix;
  const slotId = '4W-10';
  const entryTime = new Date(Date.now() - 50 * 60 * 1000).toISOString();

  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  const orderRes = await makeRequest('POST', '/api/payments/razorpay/order', { session_id: sessId });
  const orderId = orderRes.body.orderId;
  const failPayId = 'pay_wh_failed_' + Date.now();

  const failPayload = JSON.stringify({
    event: 'payment.failed',
    payload: {
      payment: {
        entity: {
          id: failPayId,
          amount: 10000,
          currency: 'INR',
          order_id: orderId,
          status: 'failed',
          notes: { session_id: sessId }
        }
      }
    }
  });
  const failSig = crypto.createHmac('sha256', TEST_RAZORPAY_SECRET).update(failPayload).digest('hex');
  const whRes = await makeRequest('POST', '/api/payments/webhook', failPayload, { 'x-razorpay-signature': failSig });
  assert.strictEqual(whRes.statusCode, 200);

  const payRow = await db.get('SELECT status, reconciliation_status FROM payments WHERE payment_id = ?', failPayId);
  assert.strictEqual(payRow.status, 'FAILED');
  assert.strictEqual(payRow.reconciliation_status, 'FAILED');

  const sessRow = await db.get('SELECT status FROM sessions WHERE session_id = ?', sessId);
  assert.strictEqual(sessRow.status, 'ACTIVE');

  const exitRes = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {});
  assert.strictEqual(exitRes.statusCode, 402);

  await db.run('DELETE FROM payments WHERE session_id = ?', sessId);
  await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
  await db.run('UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = ?', slotId);
});

test('Scenario 23: Complete Payment & Session Entity Persistence Validation in Database', async () => {
  const randSuffix = Math.floor(1000 + Math.random() * 9000);
  const sessId = 'SES-PERSIST-' + Date.now();
  const plate = 'MH12PS' + randSuffix;
  const slotId = '4W-11';
  const entryTime = new Date(Date.now() - 40 * 60 * 1000).toISOString();

  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  const orderRes = await makeRequest('POST', '/api/payments/razorpay/order', { session_id: sessId });
  const payId = 'pay_persist_' + Date.now();
  const verifyRes = await makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: sessId,
    razorpay_order_id: orderRes.body.orderId,
    razorpay_payment_id: payId,
    razorpay_signature: computeTestSignature(orderRes.body.orderId, payId)
  });
  assert.strictEqual(verifyRes.statusCode, 200);

  const paymentRow = await db.get('SELECT * FROM payments WHERE payment_id = ?', payId);
  assert.ok(paymentRow);
  assert.strictEqual(paymentRow.session_id, sessId);
  assert.strictEqual(paymentRow.vehicle_plate, plate);
  assert.strictEqual(paymentRow.provider_ref, orderRes.body.orderId);
  assert.strictEqual(paymentRow.amount, 100);
  assert.strictEqual(paymentRow.status, 'SUCCESS');
  assert.strictEqual(paymentRow.reconciliation_status, 'VERIFIED');
  assert.ok(paymentRow.confirmation_timestamp);

  const orderRow = await db.get('SELECT * FROM payments WHERE payment_id = ?', 'ORDER-' + orderRes.body.orderId);
  assert.ok(orderRow);
  assert.strictEqual(orderRow.reconciliation_status, 'RECONCILED');

  const auditRows = await db.all("SELECT * FROM audit_events WHERE entity_id = ? OR reason LIKE ?", payId, `%${payId}%`);
  assert.ok(auditRows.length > 0, 'Audit trail must record payment verification');

  await db.run('DELETE FROM payments WHERE session_id = ?', sessId);
  await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
  await db.run('UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = ?', slotId);
});

test('Scenario 24: Fail-closed attendant authentication in production mode when secrets are missing', async () => {
  const origEnv = process.env.NODE_ENV;
  const origOpSecret = process.env.OPERATOR_AUTH_SECRET;
  const origAttPassword = process.env.ATTENDANT_PASSWORD;

  try {
    process.env.NODE_ENV = 'production';
    delete process.env.OPERATOR_AUTH_SECRET;
    delete process.env.ATTENDANT_PASSWORD;

    // 1. getOperatorTokenSecret() must strictly throw in production when OPERATOR_AUTH_SECRET is missing
    assert.throws(() => {
      getOperatorTokenSecret();
    }, /CRITICAL SECURITY: Dedicated OPERATOR_AUTH_SECRET is required in production environment/);

    // 2. /api/auth/login must return HTTP 500 when ATTENDANT_PASSWORD is not configured in production
    const loginRes = await makeRequest('POST', '/api/auth/login', {
      username: 'attendant',
      password: 'any-password'
    });
    assert.strictEqual(loginRes.statusCode, 500);
    assert.strictEqual(loginRes.body.error, 'Attendant authentication is not configured in production.');

    // 3. When OPERATOR_AUTH_SECRET is provided in production, getOperatorTokenSecret() returns it
    process.env.OPERATOR_AUTH_SECRET = 'my-prod-operator-secret-999';
    assert.strictEqual(getOperatorTokenSecret(), 'my-prod-operator-secret-999');
  } finally {
    process.env.NODE_ENV = origEnv;
    if (origOpSecret) process.env.OPERATOR_AUTH_SECRET = origOpSecret;
    else delete process.env.OPERATOR_AUTH_SECRET;
    if (origAttPassword) process.env.ATTENDANT_PASSWORD = origAttPassword;
    else delete process.env.ATTENDANT_PASSWORD;
  }
});

test('Scenario 25: Razorpay order creation fail-closed semantics, credential whitespace trimming, and non-fallback behavior when real credentials fail', async () => {
  const { getPaymentCredentials, createRazorpayOrder } = require('../integrations');

  const origKeyId = process.env.RAZORPAY_KEY_ID;
  const origKeySecret = process.env.RAZORPAY_KEY_SECRET;
  const origWhSecret = process.env.RAZORPAY_WEBHOOK_SECRET;

  try {
    // 1. Whitespace and trailing newline trimming
    process.env.RAZORPAY_KEY_ID = '  rzp_test_TvPYjzzqc3Ri37\n';
    process.env.RAZORPAY_KEY_SECRET = '  test_secret_12345\r\n';
    process.env.RAZORPAY_WEBHOOK_SECRET = ' wh_secret_999 \n';

    const creds = getPaymentCredentials();
    assert.strictEqual(creds.keyId, 'rzp_test_TvPYjzzqc3Ri37');
    assert.strictEqual(creds.keySecret, 'test_secret_12345');
    assert.strictEqual(creds.webhookSecret, 'wh_secret_999');

    // 2. Fail-closed: real credentials will attempt real Razorpay API and reject fallback when API call fails
    process.env.RAZORPAY_KEY_ID = 'rzp_test_dummy_invalid_nonexistent';
    process.env.RAZORPAY_KEY_SECRET = 'dummy_secret_invalid';

    const failedOrder = await createRazorpayOrder('SES-TEST-FAIL-01', 100, 'MH12AB9999');
    assert.strictEqual(failedOrder.success, false);
    assert.ok(failedOrder.error);
    assert.strictEqual(failedOrder.source, 'Razorpay Orders API');
    // Must NOT have generated a mock order
    assert.strictEqual(failedOrder.orderId, undefined);

    // 3. API endpoint POST /api/payments/razorpay/order returns structured error when createRazorpayOrder fails
    const sessId = 'SES-FAIL-' + Date.now();
    const entryTime = new Date(Date.now() - 30 * 60 * 1000).toISOString();
    await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', 'MH12FL0001', '4W', entryTime);
    await db.run(`
      INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
      VALUES (?, 'MH12FL0001', '4W-05', '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
    `, sessId, entryTime, entryTime);

    const apiRes = await makeRequest('POST', '/api/payments/razorpay/order', { session_id: sessId });
    assert.strictEqual(apiRes.body.success, false);
    assert.strictEqual(apiRes.body.endpoint, '/api/payments/razorpay/order');
    assert.ok(apiRes.body.correlationId);
    assert.ok(apiRes.body.error);

    // Clean up test session
    await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
    await db.run('DELETE FROM vehicles WHERE plate = ?', 'MH12FL0001');
  } finally {
    if (origKeyId) process.env.RAZORPAY_KEY_ID = origKeyId;
    else delete process.env.RAZORPAY_KEY_ID;
    if (origKeySecret) process.env.RAZORPAY_KEY_SECRET = origKeySecret;
    else delete process.env.RAZORPAY_KEY_SECRET;
    if (origWhSecret) process.env.RAZORPAY_WEBHOOK_SECRET = origWhSecret;
    else delete process.env.RAZORPAY_WEBHOOK_SECRET;
  }
});

test('TEARDOWN: Stop test server', async () => {
  await new Promise(r => server.close(r));
});
