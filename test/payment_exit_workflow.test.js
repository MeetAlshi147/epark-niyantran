process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { db } = require('../database');
const { server, startServer } = require('../server');
const {
  calculateParkingCharge,
  generateParkingInvoice,
  checkExitAuthorizationWindow,
  generateExitPass,
  verifyExitPass,
  toCurrency
} = require('../billing');

let serverPort;
let baseUrl;

function makeRequest(method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const postData = body ? JSON.stringify(body) : '';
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

test('Scenario 1: Zero-charge session (< 15 min free tier) exits directly without Razorpay', async () => {
  const sessId = 'SES-ZERO-' + Date.now();
  const plate = 'MH12ZERO01';
  const slotId = '4W-03';
  const entryTime = new Date(Date.now() - 10 * 60 * 1000).toISOString(); // 10 mins ago (< 15m)

  // Seed vehicle, session, slot
  await db.run('INSERT OR REPLACE INTO vehicles (plate, category, created_at) VALUES (?, ?, ?)', plate, '4W', entryTime);
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES (?, ?, ?, '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_TEST', ?)
  `, sessId, plate, slotId, entryTime, entryTime);
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', sessId, slotId);

  // Check Bill API
  const billRes = await makeRequest('GET', `/api/sessions/${sessId}/bill`);
  assert.strictEqual(billRes.statusCode, 200);
  assert.strictEqual(billRes.body.is_zero_charge, true);
  assert.strictEqual(billRes.body.invoice.totalAmount, 0);
  assert.strictEqual(billRes.body.invoice.tierLabel, '< 15 minutes');

  // Attempt exit directly: must succeed without Razorpay
  const exitRes = await makeRequest('POST', `/api/sessions/${sessId}/exit`, {});
  assert.strictEqual(exitRes.statusCode, 200);
  assert.strictEqual(exitRes.body.status, 'COMPLETED');
  assert.strictEqual(exitRes.body.slot_freed, slotId);
  assert.strictEqual(exitRes.body.total_amount, 0);

  // Verify slot is freed in database
  const slot = await db.get('SELECT is_occupied, current_session_id FROM slots WHERE slot_id = ?', slotId);
  assert.strictEqual(slot.is_occupied, 0);
  assert.strictEqual(slot.current_session_id, null);

  // Clean up
  await db.run('DELETE FROM evidence WHERE session_id = ?', sessId);
  await db.run('DELETE FROM payments WHERE session_id = ?', sessId);
  await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
  await db.run('DELETE FROM vehicles WHERE plate = ?', plate);
});

test('Scenario 2: Unpaid session is strictly rejected at exit gate (402 Payment Required)', async () => {
  const sessId = 'SES-UNPAID-' + Date.now();
  const plate = 'MH12UNPAID';
  const slotId = '4W-04';
  const entryTime = new Date(Date.now() - 45 * 60 * 1000).toISOString(); // 45 mins ago (₹100 slab)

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

  // Verify slot remains OCCUPIED
  const slot = await db.get('SELECT is_occupied, current_session_id FROM slots WHERE slot_id = ?', slotId);
  assert.strictEqual(slot.is_occupied, 1, 'Slot must NOT be released for unpaid vehicle');
  assert.strictEqual(slot.current_session_id, sessId);

  // Clean up
  await db.run('DELETE FROM sessions WHERE session_id = ?', sessId);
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

  // 2. Verify Razorpay Payment
  const payId = 'pay_flow_' + Date.now();
  const verifyRes = await makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: sessId,
    razorpay_order_id: orderId,
    razorpay_payment_id: payId,
    razorpay_signature: 'sig_valid_test_hash'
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

  // Settle additional due ₹150 via second Razorpay payment
  const secondPayId = 'PAY-ADD-' + Date.now();
  const verifySecond = await makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: sessId,
    razorpay_order_id: 'order_add_150',
    razorpay_payment_id: secondPayId,
    razorpay_signature: 'sig_valid_test_hash',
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
  assert.strictEqual(fineVehicleInvoice.basicCharge, 200, 'Up to 60m with pending fine is ₹200');
  assert.strictEqual(fineVehicleInvoice.totalAmount, 200);
});

test('TEARDOWN: Stop test server', async () => {
  await new Promise(r => server.close(r));
});
