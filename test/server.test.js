process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const { server, startServer } = require('../server');

let runningServer = null;
let testPort = null;

test.before(async () => {
  runningServer = await startServer(0, '127.0.0.1');
  testPort = runningServer.address().port;
});

test.after((done) => {
  if (runningServer) {
    runningServer.close(done);
  } else {
    done();
  }
});

function makeRequest(method, path, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const options = {
      hostname: '127.0.0.1',
      port: testPort,
      path,
      method,
      headers: {
        'Content-Type': 'application/json',
        ...headers
      }
    };

    const req = http.request(options, (res) => {
      let data = '';
      res.on('data', chunk => data += chunk);
      res.on('end', () => {
        try {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: data ? JSON.parse(data) : null
          });
        } catch (e) {
          resolve({
            statusCode: res.statusCode,
            headers: res.headers,
            body: data
          });
        }
      });
    });

    req.on('error', reject);
    if (body) {
      req.write(typeof body === 'object' ? JSON.stringify(body) : body);
    }
    req.end();
  });
}

test('API Health Check: returns UP with database health diagnostics and demo mode awareness', async () => {
  const res = await makeRequest('GET', '/api/health');
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.status, 'UP');
  assert.strictEqual(res.body.database.status, 'healthy');
  assert.strictEqual(typeof res.body.demoMode, 'boolean');
  assert.strictEqual(res.headers['x-content-type-options'], 'nosniff');
});

test('API Gateway Settings: returns masked tokens without exposing raw secrets', async () => {
  const res = await makeRequest('GET', '/api/gateways/settings');
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.success, true);
  assert.ok(res.body.settings);
  // Verify rawSettings property is completely removed
  assert.strictEqual(res.body.rawSettings, undefined);
});

test('API Slots: returns current 28 parking bays and dual-zone stats', async () => {
  const res = await makeRequest('GET', '/api/slots');
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.success, true);
  assert.strictEqual(res.body.stats.total, 28);
  assert.strictEqual(res.body.stats.twoWheelerTotal, 12);
  assert.strictEqual(res.body.stats.fourWheelerTotal, 16);
});

test('API Cloud Scheduler: reminder sweep endpoint executes cleanly', async () => {
  const res = await makeRequest('POST', '/api/tasks/reminder-sweep', {});
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.success, true);
  assert.ok(res.body.checkedCount >= 0);
});

test('API Security: enforces ADMIN_API_KEY on protected endpoints when configured', async () => {
  process.env.ADMIN_API_KEY = 'test_secret_admin_key_999';

  // Request without key must be rejected (401)
  const unauthRes = await makeRequest('GET', '/api/export');
  assert.strictEqual(unauthRes.statusCode, 401);
  assert.strictEqual(unauthRes.body.success, false);
  assert.ok(unauthRes.body.error.includes('Unauthorized'));

  // Unauthenticated SMS test request must also be rejected (401)
  const unauthSms = await makeRequest('POST', '/api/sms/test', { phone: '9999999999', message: 'test' });
  assert.strictEqual(unauthSms.statusCode, 401);
  assert.strictEqual(unauthSms.body.success, false);

  // Request with invalid key must be rejected (401)
  const invalidRes = await makeRequest('GET', '/api/export', null, { 'X-Admin-Key': 'wrong_key' });
  assert.strictEqual(invalidRes.statusCode, 401);

  // Request with valid X-Admin-Key header must succeed
  const authRes = await makeRequest('GET', '/api/export', null, { 'X-Admin-Key': 'test_secret_admin_key_999' });
  assert.strictEqual(authRes.statusCode, 200);
  assert.strictEqual(authRes.body.version, '1.2.0');

  // Reset admin key after test
  delete process.env.ADMIN_API_KEY;
});

test('API Security: fail-closed in production when ADMIN_API_KEY is unset', async () => {
  const origEnv = process.env.NODE_ENV;
  const origKey = process.env.ADMIN_API_KEY;
  try {
    process.env.NODE_ENV = 'production';
    delete process.env.ADMIN_API_KEY;

    const res = await makeRequest('GET', '/api/export');
    assert.strictEqual(res.statusCode, 401);
    assert.strictEqual(res.body.success, false);
    assert.ok(res.body.error.includes('production'));
  } finally {
    process.env.NODE_ENV = origEnv;
    if (origKey) process.env.ADMIN_API_KEY = origKey;
    else delete process.env.ADMIN_API_KEY;
  }
});

test('Static File Server: boundary containment blocks path traversal attempts', async () => {
  // 1. Root route returns index.html (200)
  const rootRes = await makeRequest('GET', '/');
  assert.strictEqual(rootRes.statusCode, 200);
  assert.ok(rootRes.headers['content-type'].includes('text/html'));

  // 2. Normal asset inside public/ returns 200
  const assetRes = await makeRequest('GET', '/style.css');
  assert.strictEqual(assetRes.statusCode, 200);
  assert.ok(assetRes.headers['content-type'].includes('text/css'));

  // 3. Encoded traversal (%2e%2e%2f) attempting to escape public/ must be rejected (403)
  const travEncoded = await makeRequest('GET', '/%2e%2e%2fpackage.json');
  assert.strictEqual(travEncoded.statusCode, 403);
  assert.strictEqual(travEncoded.body, '403 Forbidden');

  // 4. Traversal path normalized by WHATWG URL attempting to read package.json outside public/ cannot read it
  const travDirect = await makeRequest('GET', '/../../package.json');
  assert.ok([403, 404].includes(travDirect.statusCode));
  assert.notStrictEqual(travDirect.statusCode, 200);

  // 5. Malformed URL encoding must be rejected (400)
  const malformed = await makeRequest('GET', '/malformed%99path');
  assert.strictEqual(malformed.statusCode, 400);

  // 6. Non-existent file inside public/ returns 404
  const notFound = await makeRequest('GET', '/nonexistent_file_abc123.png');
  assert.strictEqual(notFound.statusCode, 404);
});

test('Payment Verification: idempotent processing on repeated callbacks', async () => {
  const { db } = require('../database');
  const testSessionId = 'SES-IDEMP-' + Date.now();
  const testPlate = 'MH12AB1234'; // Existing seeded vehicle

  // Seed a pending session for existing vehicle
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, exit_time, status, tariff_version, basic_amount, total_amount, operator_entry_id, created_at)
    VALUES (?, ?, '4W-01', '4W', ?, ?, 'PENDING_PAYMENT', 'v1.0.0', 100, 100, 'TEST_OP', ?)
  `, testSessionId, testPlate, new Date().toISOString(), new Date().toISOString(), new Date().toISOString());

  const crypto = require('crypto');
  const testSecret = process.env.RAZORPAY_KEY_SECRET || 'test_razorpay_secret_key_12345';
  process.env.RAZORPAY_KEY_SECRET = testSecret;
  const validSig = crypto.createHmac('sha256', testSecret).update('order_test_idemp_1|pay_test_idemp_1').digest('hex');

  // First verification call
  const firstRes = await makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: testSessionId,
    razorpay_order_id: 'order_test_idemp_1',
    razorpay_payment_id: 'pay_test_idemp_1',
    razorpay_signature: validSig
  });
  assert.strictEqual(firstRes.statusCode, 200);
  assert.strictEqual(firstRes.body.success, true);
  assert.strictEqual(firstRes.body.payment_id, 'pay_test_idemp_1');

  // Verify payments count is 1
  const payCount1 = await db.get('SELECT COUNT(*) as cnt FROM payments WHERE session_id = ?', testSessionId);
  assert.strictEqual(parseInt(payCount1.cnt, 10), 1);

  // Second duplicate verification call with same session
  const secondRes = await makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: testSessionId,
    razorpay_order_id: 'order_test_idemp_1',
    razorpay_payment_id: 'pay_test_idemp_1',
    razorpay_signature: validSig
  });
  assert.strictEqual(secondRes.statusCode, 200);
  assert.strictEqual(secondRes.body.success, true);
  assert.strictEqual(secondRes.body.idempotent, true);

  // Verify payments count is STILL 1 (no duplicate record)
  const payCount2 = await db.get('SELECT COUNT(*) as cnt FROM payments WHERE session_id = ?', testSessionId);
  assert.strictEqual(parseInt(payCount2.cnt, 10), 1);

  // Clean up
  await db.run('DELETE FROM payments WHERE session_id = ?', testSessionId);
  await db.run('DELETE FROM sessions WHERE session_id = ?', testSessionId);
});

test('Payment Verification: concurrent verification requests cannot double-complete or double-record payments', async () => {
  const { db } = require('../database');
  const testSessionId = 'SES-CONCUR-PAY-' + Date.now();
  const testPlate = 'MH12AB1234'; // Existing seeded vehicle

  // Seed pending session
  await db.run(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, exit_time, status, tariff_version, basic_amount, total_amount, operator_entry_id, created_at)
    VALUES (?, ?, '4W-02', '4W', ?, ?, 'PENDING_PAYMENT', 'v1.0.0', 100, 100, 'TEST_OP', ?)
  `, testSessionId, testPlate, new Date().toISOString(), new Date().toISOString(), new Date().toISOString());

  // Mark slot 4W-02 occupied
  await db.run('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?', testSessionId, '4W-02');

  const testSecret = process.env.RAZORPAY_KEY_SECRET || 'test_razorpay_secret_key_12345';
  process.env.RAZORPAY_KEY_SECRET = testSecret;
  const concurSig = require('crypto').createHmac('sha256', testSecret).update('order_concur_1|pay_concur_1').digest('hex');

  // Fire two verification requests concurrently
  const p1 = makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: testSessionId,
    razorpay_order_id: 'order_concur_1',
    razorpay_payment_id: 'pay_concur_1',
    razorpay_signature: concurSig
  });
  const p2 = makeRequest('POST', '/api/payments/razorpay/verify', {
    session_id: testSessionId,
    razorpay_order_id: 'order_concur_1',
    razorpay_payment_id: 'pay_concur_1',
    razorpay_signature: concurSig
  });

  const [res1, res2] = await Promise.all([p1, p2]);

  // Both must return 200 OK
  assert.strictEqual(res1.statusCode, 200);
  assert.strictEqual(res2.statusCode, 200);

  // At least one should be flagged idempotent: true
  const idempotentFlags = [res1.body.idempotent === true, res2.body.idempotent === true];
  assert.ok(idempotentFlags.includes(true), 'At least one request must report idempotent handling');

  // Verify payments table has EXACTLY 1 payment record
  const payCount = await db.get('SELECT COUNT(*) as cnt FROM payments WHERE session_id = ?', testSessionId);
  assert.strictEqual(parseInt(payCount.cnt, 10), 1, 'Only one payment record must be created');

  // Verify notifications table has EXACTLY 1 payment receipt SMS for this session
  const smsCount = await db.get("SELECT COUNT(*) as cnt FROM notifications WHERE session_id = ? AND message_type = 'PAYMENT_RECEIPT'", testSessionId);
  assert.strictEqual(parseInt(smsCount.cnt, 10), 1, 'Only one payment receipt SMS must be sent');

  // Verify session status is PAID and slot is NOT yet released upon payment (Mandatory Adjustment #2)
  const sessRow = await db.get('SELECT status FROM sessions WHERE session_id = ?', testSessionId);
  assert.strictEqual(sessRow.status, 'PAID');
  const slotOccupied = await db.get('SELECT is_occupied FROM slots WHERE slot_id = ?', '4W-02');
  assert.strictEqual(slotOccupied.is_occupied, 1, 'Slot must remain occupied after payment until barrier exit');

  // Verify vehicle exit endpoint validates payment, completes session, and frees slot
  const exitRes = await makeRequest('POST', `/api/sessions/${testSessionId}/exit`, {});
  assert.strictEqual(exitRes.statusCode, 200);
  assert.strictEqual(exitRes.body.status, 'COMPLETED');
  const slotFreed = await db.get('SELECT is_occupied FROM slots WHERE slot_id = ?', '4W-02');
  assert.strictEqual(slotFreed.is_occupied, 0, 'Slot must be released only upon exit');

  // Clean up
  await db.run('DELETE FROM evidence WHERE session_id = ?', testSessionId);
  await db.run('DELETE FROM notifications WHERE session_id = ?', testSessionId);
  await db.run('DELETE FROM payments WHERE session_id = ?', testSessionId);
  await db.run('DELETE FROM sessions WHERE session_id = ?', testSessionId);
  await db.run('UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = ?', '4W-02');
});

test('Slot Allocation: concurrent entry allocation guarantees no double-booking', async () => {
  const { db } = require('../database');

  const plate1 = 'MH12CC1111';
  const plate2 = 'MH12CC2222';

  // Pre-test cleanup: ensure no stale active sessions or slot locks
  await db.run('DELETE FROM evidence WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate IN (?, ?))', plate1, plate2);
  await db.run('DELETE FROM notifications WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate IN (?, ?))', plate1, plate2);
  await db.run('DELETE FROM sessions WHERE vehicle_plate IN (?, ?)', plate1, plate2);
  await db.run('DELETE FROM vehicles WHERE plate IN (?, ?)', plate1, plate2);

  // Allocate all 2W slots except one to create high concurrency contention
  await db.run('UPDATE slots SET is_occupied = 1 WHERE category = ?', '2W');
  await db.run('UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = ?', '2W-01');

  try {
    const p1 = makeRequest('POST', '/api/sessions/entry', {
      plate: plate1,
      category: '2W'
    });
    const p2 = makeRequest('POST', '/api/sessions/entry', {
      plate: plate2,
      category: '2W'
    });

    const [res1, res2] = await Promise.all([p1, p2]);
    const statuses = [res1.statusCode, res2.statusCode].sort();

    // Exactly one must succeed with 201; the other must receive 409 or 422
    assert.strictEqual(statuses[0], 201, 'One request must succeed in claiming the slot');
    assert.ok([409, 422].includes(statuses[1]), 'Second concurrent request must be safely rejected');
  } finally {
    // Clean up in foreign-key order
    await db.run('UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE category = ?', '2W');
    await db.run('DELETE FROM evidence WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate IN (?, ?))', plate1, plate2);
    await db.run('DELETE FROM notifications WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate IN (?, ?))', plate1, plate2);
    await db.run('DELETE FROM sessions WHERE vehicle_plate IN (?, ?)', plate1, plate2);
    await db.run('DELETE FROM vehicles WHERE plate IN (?, ?)', plate1, plate2);
  }
});

test('API Session History: returns completed sessions with formatted duration, vehicle type, and payments', async () => {
  const res = await makeRequest('GET', '/api/sessions/history');
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.success, true);
  assert.ok(Array.isArray(res.body.history));
  assert.ok(res.body.count >= 0);
  if (res.body.history.length > 0) {
    const item = res.body.history[0];
    assert.ok(item.session_id, 'Item must have session_id');
    assert.ok(item.vehicle_plate, 'Item must have vehicle_plate');
    assert.ok(item.vehicle_type, 'Item must have vehicle_type');
    assert.ok(item.slot_id, 'Item must have slot_id');
    assert.strictEqual(item.status, 'Completed');
  }
});
