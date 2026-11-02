process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const http = require('node:http');
const crypto = require('node:crypto');
const fs = require('node:fs');
const path = require('node:path');
const { spawn } = require('node:child_process');
const { migrateSqliteToPostgres } = require('../scripts/migrate-sqlite-to-neon');

// Shared configuration for cross-revision testing
const SHARED_DB_PATH = path.join(__dirname, '..', 'data', 'test_shared_cluster.db');
const DEMO_DB_PATH = path.join(__dirname, '..', 'data', 'test_isolated_demo.db');
const SHARED_SECRET = 'epark_shared_exit_pass_secret_cross_rev_2026';
const RAZORPAY_SECRET = 'rzp_sec_sandbox_epark_niyantran_2026_testkey';

const REV1_PORT = 63201; // Simulating Revision 1 (Baseline: epark-niyantran-00035-qul)
const REV2_PORT = 63202; // Simulating Revision 2 (Candidate: epark-niyantran-00036-xyz)
const REV3_PORT = 63203; // Simulating Revision 3 (Demo SQLite: epark-niyantran-00028-qrp)

let procRev1 = null;
let procRev2 = null;
let procRev3 = null;

function requestHttp(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const postData = (typeof body === 'string' || Buffer.isBuffer(body)) ? body : (body ? JSON.stringify(body) : '');
    const reqHeaders = {
      'Content-Type': 'application/json',
      ...headers
    };
    if (postData) {
      reqHeaders['Content-Length'] = Buffer.byteLength(postData);
    }

    const req = http.request({
      hostname: '127.0.0.1',
      port,
      path: reqPath,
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

async function waitForServer(port, maxAttempts = 30) {
  for (let i = 0; i < maxAttempts; i++) {
    try {
      const res = await requestHttp(port, 'GET', '/api/health');
      if (res.statusCode === 200 && res.body && res.body.status === 'UP') {
        return;
      }
    } catch (_) {
      // Server not ready yet
    }
    await new Promise(r => setTimeout(r, 200));
  }
  throw new Error(`Server on port ${port} failed to start within timeout`);
}

function spawnRevisionProcess(port, dbPath, exitPassSecret) {
  const env = {
    ...process.env,
    PORT: String(port),
    NODE_ENV: 'test',
    DATABASE_PATH: dbPath,
    EXIT_PASS_SECRET: exitPassSecret,
    PII_HASH_SALT: exitPassSecret,
    RAZORPAY_KEY_SECRET: RAZORPAY_SECRET,
    RAZORPAY_WEBHOOK_SECRET: RAZORPAY_SECRET,
    RAZORPAY_MODE: 'test'
  };

  const child = spawn('node', ['server.js'], {
    cwd: path.join(__dirname, '..'),
    env,
    stdio: ['ignore', 'pipe', 'pipe']
  });

  child.stdout.on('data', () => {});
  child.stderr.on('data', () => {});
  return child;
}

test('SETUP: Initialize multi-revision test environment', async () => {
  // Clean prior test DB files
  [SHARED_DB_PATH, DEMO_DB_PATH].forEach(f => {
    if (fs.existsSync(f)) fs.unlinkSync(f);
    if (fs.existsSync(f + '-wal')) fs.unlinkSync(f + '-wal');
    if (fs.existsSync(f + '-shm')) fs.unlinkSync(f + '-shm');
  });

  // 1. Start Revision 1 (Baseline shared DB)
  procRev1 = spawnRevisionProcess(REV1_PORT, SHARED_DB_PATH, SHARED_SECRET);
  await waitForServer(REV1_PORT);

  // 2. Start Revision 2 (Candidate shared DB, same secrets & DB)
  procRev2 = spawnRevisionProcess(REV2_PORT, SHARED_DB_PATH, SHARED_SECRET);
  await waitForServer(REV2_PORT);

  // 3. Start Revision 3 (Isolated SQLite demo DB, simulating 00028-qrp)
  procRev3 = spawnRevisionProcess(REV3_PORT, DEMO_DB_PATH, 'different_demo_secret');
  await waitForServer(REV3_PORT);
});

test('Requirement 1 & 6: Cross-Revision Workflow (Entry on Rev 1 -> Payment on Rev 2 -> Exit on Rev 1)', async () => {
  const plate = 'MH12AB1234'; // Known VAHAN registered test plate

  // 1. Vehicle Entry on Revision 1
  const entryRes = await requestHttp(REV1_PORT, 'POST', '/api/sessions/entry', {
    plate,
    category: '4W',
    allow_unverified: true,
    operator_id: 'OP_GATE_ENTRY'
  });
  assert.strictEqual(entryRes.statusCode, 201, 'Vehicle entry on Revision 1 must return HTTP 201');
  const sessionId = entryRes.body.session.session_id;
  const assignedSlot = entryRes.body.session.slot_id;
  assert.ok(sessionId, 'Session ID must be returned');
  assert.ok(assignedSlot, 'Slot ID must be allocated');

  // 2. Billing Check on Revision 2 (Simulating load-balanced driver app hitting Revision 2)
  const billRes = await requestHttp(REV2_PORT, 'GET', `/api/sessions/${sessionId}/bill`);
  assert.strictEqual(billRes.statusCode, 200, 'Revision 2 must find the session created by Revision 1');
  assert.strictEqual(billRes.body.session_id, sessionId);
  assert.strictEqual(billRes.body.status, 'ACTIVE');

  // 3. Create Payment Order on Revision 2
  const orderRes = await requestHttp(REV2_PORT, 'POST', '/api/payments/razorpay/order', {
    session_id: sessionId,
    plate,
    amount: 100
  });
  assert.strictEqual(orderRes.statusCode, 200, 'Order creation on Revision 2 must succeed');
  const orderId = orderRes.body.orderId;
  assert.ok(orderId, 'Order ID must be generated');

  // 4. Deliver Signed Webhook to Revision 2
  const paymentId = 'pay_rev2_' + Date.now();
  const webhookPayload = JSON.stringify({
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: paymentId,
          order_id: orderId,
          amount: 10000,
          currency: 'INR',
          status: 'captured',
          method: 'upi',
          notes: { session_id: sessionId }
        }
      }
    }
  });
  const webhookSig = crypto.createHmac('sha256', RAZORPAY_SECRET).update(webhookPayload).digest('hex');

  const webhookRes = await requestHttp(REV2_PORT, 'POST', '/api/payments/webhook', webhookPayload, {
    'x-razorpay-signature': webhookSig
  });
  assert.strictEqual(webhookRes.statusCode, 200, 'Webhook processing on Revision 2 must succeed');
  assert.strictEqual(webhookRes.body.reconciliation_status, 'VERIFIED');

  // Fetch updated bill & signed exit pass from Revision 2
  const paidBillRes = await requestHttp(REV2_PORT, 'GET', `/api/sessions/${sessionId}/bill`);
  assert.strictEqual(paidBillRes.statusCode, 200);
  assert.strictEqual(paidBillRes.body.already_paid, true);
  assert.strictEqual(paidBillRes.body.exit_authorized, true);
  const exitPass = paidBillRes.body.exit_pass;
  assert.ok(exitPass, 'Revision 2 must generate a signed exit pass');

  // 5. Present Exit Pass to Revision 1 (Vehicle at exit barrier hitting Revision 1)
  const exitRes = await requestHttp(REV1_PORT, 'POST', `/api/sessions/${sessionId}/exit`, {
    exit_pass_token: exitPass.signature,
    operator_id: 'OP_GATE_EXIT'
  });
  assert.strictEqual(exitRes.statusCode, 200, 'Revision 1 must accept exit pass signed by Revision 2');
  assert.strictEqual(exitRes.body.status, 'COMPLETED');
  assert.strictEqual(exitRes.body.slot_freed, assignedSlot);

  // 6. Verify Slot Status across both revisions
  const slotsRev1 = await requestHttp(REV1_PORT, 'GET', '/api/slots');
  const slotsRev2 = await requestHttp(REV2_PORT, 'GET', '/api/slots');
  const slot1 = slotsRev1.body.slots.find(s => s.slot_id === assignedSlot);
  const slot2 = slotsRev2.body.slots.find(s => s.slot_id === assignedSlot);
  assert.strictEqual(slot1.is_occupied, 0, 'Slot must be freed on Revision 1');
  assert.strictEqual(slot2.is_occupied, 0, 'Slot must be freed on Revision 2');
});

test('Requirement 3 & 7: Rollback Compatibility (Revision 2 -> Rollback to Revision 1 without record loss)', async () => {
  // 1. Simulate 3 vehicles entering via Revision 2 during its deployment window
  const vehicles = ['MH14CD5678', 'DL01CA9988', 'KA05MJ4020'];
  const sessionData = [];

  for (const plate of vehicles) {
    const entryRes = await requestHttp(REV2_PORT, 'POST', '/api/sessions/entry', {
      plate,
      category: '4W',
      allow_unverified: true,
      operator_id: 'OP_REV2_DEPLOY'
    });
    assert.strictEqual(entryRes.statusCode, 201);
    sessionData.push({
      plate,
      sessionId: entryRes.body.session.session_id,
      slotId: entryRes.body.session.slot_id
    });
  }

  // 2. Complete payment for vehicle 1 on Revision 2
  const v1 = sessionData[0];
  const orderRes = await requestHttp(REV2_PORT, 'POST', '/api/payments/razorpay/order', {
    session_id: v1.sessionId,
    plate: v1.plate,
    amount: 100
  });
  const paymentId = 'pay_rb_' + Date.now();
  const webhookPayload = JSON.stringify({
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: paymentId,
          order_id: orderRes.body.orderId,
          amount: 10000,
          currency: 'INR',
          status: 'captured',
          method: 'upi',
          notes: { session_id: v1.sessionId }
        }
      }
    }
  });
  const webhookSig = crypto.createHmac('sha256', RAZORPAY_SECRET).update(webhookPayload).digest('hex');
  const webhookRes = await requestHttp(REV2_PORT, 'POST', '/api/payments/webhook', webhookPayload, {
    'x-razorpay-signature': webhookSig
  });
  assert.strictEqual(webhookRes.statusCode, 200);

  const billV1 = await requestHttp(REV2_PORT, 'GET', `/api/sessions/${v1.sessionId}/bill`);
  const v1ExitPass = billV1.body.exit_pass;
  assert.ok(v1ExitPass);

  // 3. EXECUTE ROLLBACK SIMULATION:
  // Terminate Revision 2 (simulating 100% traffic redirection back to Revision 1)
  procRev2.kill('SIGTERM');
  await new Promise(r => setTimeout(r, 500));

  // 4. Verify Revision 1 immediately retains full access to all 3 sessions
  for (const s of sessionData) {
    const billRes = await requestHttp(REV1_PORT, 'GET', `/api/sessions/${s.sessionId}/bill`);
    assert.strictEqual(billRes.statusCode, 200, `Revision 1 must retain session ${s.sessionId} after rollback`);
    assert.strictEqual(billRes.body.session_id, s.sessionId);
    assert.ok(['ACTIVE', 'PAID'].includes(billRes.body.status), `Session status should be ACTIVE or PAID, got ${billRes.body.status}`);
  }

  // 5. Vehicle 1 exits on Revision 1 using the pass generated prior to rollback
  const exitRes1 = await requestHttp(REV1_PORT, 'POST', `/api/sessions/${v1.sessionId}/exit`, {
    exit_pass_token: v1ExitPass.signature
  });
  assert.strictEqual(exitRes1.statusCode, 200, 'Revision 1 must accept pass created before rollback');
  assert.strictEqual(exitRes1.body.status, 'COMPLETED');
  assert.strictEqual(exitRes1.body.slot_freed, v1.slotId);

  // 6. Vehicle 2 pays and exits directly on Revision 1 post-rollback
  const v2 = sessionData[1];
  const orderRes2 = await requestHttp(REV1_PORT, 'POST', '/api/payments/razorpay/order', {
    session_id: v2.sessionId,
    plate: v2.plate,
    amount: 100
  });
  const paymentId2 = 'pay_post_rb_' + Date.now();
  const whPayload2 = JSON.stringify({
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: paymentId2,
          order_id: orderRes2.body.orderId,
          amount: 10000,
          currency: 'INR',
          status: 'captured',
          method: 'card',
          notes: { session_id: v2.sessionId }
        }
      }
    }
  });
  const whSig2 = crypto.createHmac('sha256', RAZORPAY_SECRET).update(whPayload2).digest('hex');
  const whRes2 = await requestHttp(REV1_PORT, 'POST', '/api/payments/webhook', whPayload2, {
    'x-razorpay-signature': whSig2
  });
  assert.strictEqual(whRes2.statusCode, 200);

  const billV2 = await requestHttp(REV1_PORT, 'GET', `/api/sessions/${v2.sessionId}/bill`);
  const exitRes2 = await requestHttp(REV1_PORT, 'POST', `/api/sessions/${v2.sessionId}/exit`, {
    exit_pass_token: billV2.body.exit_pass.signature
  });
  assert.strictEqual(exitRes2.statusCode, 200);
  assert.strictEqual(exitRes2.body.status, 'COMPLETED');

  // Conclusion: Zero session data loss, zero trapped vehicles during rollback!
});

test('Requirement 2: Negative Test - Split-Brain Failure Mode (Revision 1 [Shared DB] vs Revision 3 [SQLite Demo Mode])', async () => {
  const demoPlate = 'MH12XY9999';

  // 1. Vehicle enters on Revision 3 (SQLite demo mode, isolated storage)
  const entryRes = await requestHttp(REV3_PORT, 'POST', '/api/sessions/entry', {
    plate: demoPlate,
    category: '4W',
    allow_unverified: true,
    operator_id: 'OP_DEMO'
  });
  assert.strictEqual(entryRes.statusCode, 201);
  const demoSessionId = entryRes.body.session.session_id;

  // 2. Driver payment or exit request is routed to Revision 1 (PostgreSQL / Shared DB)
  const billRes = await requestHttp(REV1_PORT, 'GET', `/api/sessions/${demoSessionId}/bill`);
  assert.strictEqual(billRes.statusCode, 404, 'Revision 1 CANNOT find session created in SQLite demo revision');

  const exitRes = await requestHttp(REV1_PORT, 'POST', `/api/sessions/${demoSessionId}/exit`, {});
  assert.strictEqual(exitRes.statusCode, 404, 'Exit barrier on Revision 1 locks out vehicle created in SQLite demo revision');

  // 3. Conversely, vehicle enters on Revision 1
  const prodPlate = 'MH14CD5678';
  // Clear any existing sessions for this plate first on Rev 1 if any
  const prodEntry = await requestHttp(REV1_PORT, 'POST', '/api/sessions/entry', {
    plate: prodPlate,
    category: '4W',
    allow_unverified: true
  });
  assert.strictEqual(prodEntry.statusCode, 201);
  const prodSessionId = prodEntry.body.session.session_id;

  // Attempt checkout on Revision 3 (SQLite demo revision)
  const billResOnDemo = await requestHttp(REV3_PORT, 'GET', `/api/sessions/${prodSessionId}/bill`);
  assert.strictEqual(billResOnDemo.statusCode, 404, 'Revision 3 CANNOT find session created on Revision 1');

  // PROOF: Splitting traffic between SQLite and PostgreSQL revisions results in 100% barrier failure!
});

test('Requirement 4 & 5: Pre-Cutover SQLite Migration Tool Integration', async () => {
  // Create an active session in Revision 3 (simulating vehicles parked prior to cutover)
  const preCutoverPlate = '22BH6517AA';
  const entryRes = await requestHttp(REV3_PORT, 'POST', '/api/sessions/entry', {
    plate: preCutoverPlate,
    category: '4W',
    allow_unverified: true,
    operator_id: 'OP_PRE_CUTOVER'
  });
  assert.strictEqual(entryRes.statusCode, 201);

  // Run dry run inspection
  const dryRunRes = await migrateSqliteToPostgres({
    sqlitePath: DEMO_DB_PATH,
    postgresUrl: 'postgres://dummy:dummy@localhost/test', // not used in dry-run
    dryRun: true,
    logger: { log: () => {}, error: () => {} }
  });
  assert.strictEqual(dryRunRes.dryRun, true);
  assert.ok(dryRunRes.migratedCount >= 1, 'Migration dry-run should detect at least 1 active session in SQLite');
});

test('TEARDOWN: Clean up child processes and test databases', async () => {
  if (procRev1 && !procRev1.killed) procRev1.kill('SIGTERM');
  if (procRev2 && !procRev2.killed) procRev2.kill('SIGTERM');
  if (procRev3 && !procRev3.killed) procRev3.kill('SIGTERM');

  await new Promise(r => setTimeout(r, 500));

  [SHARED_DB_PATH, DEMO_DB_PATH].forEach(f => {
    try {
      if (fs.existsSync(f)) fs.unlinkSync(f);
      if (fs.existsSync(f + '-wal')) fs.unlinkSync(f + '-wal');
      if (fs.existsSync(f + '-shm')) fs.unlinkSync(f + '-shm');
    } catch (_) {}
  });
});
