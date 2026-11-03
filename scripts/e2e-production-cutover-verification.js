const crypto = require('crypto');
const assert = require('assert');

const PROD_URL = process.env.PROD_URL || 'https://epark-niyantran-iywg7jkdqa-el.a.run.app';
const SANDBOX_KEY_SECRET = 'rzp_sec_sandbox_epark_niyantran_2026_testkey';
const SANDBOX_WEBHOOK_SECRET = 'rzp_whsec_sandbox_epark_niyantran_2026_testkey';

function computeHmacSignature(orderId, paymentId, secret = SANDBOX_KEY_SECRET) {
  return crypto.createHmac('sha256', secret).update(`${orderId}|${paymentId}`).digest('hex');
}

function computeWebhookSignature(rawBodyBuffer, secret = SANDBOX_WEBHOOK_SECRET) {
  return crypto.createHmac('sha256', secret).update(rawBodyBuffer).digest('hex');
}

async function request(url, method = 'GET', body = null, headers = {}) {
  const reqHeaders = { ...headers };
  let reqBody = body;
  if (body && typeof body === 'object' && !(body instanceof Buffer)) {
    reqHeaders['Content-Type'] = 'application/json';
    reqBody = JSON.stringify(body);
  }
  const res = await fetch(url, { method, headers: reqHeaders, body: reqBody });
  const text = await res.text();
  let json = null;
  try { json = JSON.parse(text); } catch (_) {}
  return { status: res.status, headers: res.headers, text, json };
}

async function main() {
  console.log('========================================================================');
  console.log('eParkNiyantran: Post-Cutover Production Verification on Live URL');
  console.log('Production URL:        ', PROD_URL);
  console.log('========================================================================\n');

  // STEP 1: Verify Production Revision & Neon PostgreSQL Engine
  console.log('--- STEP 1: VERIFY PRODUCTION HEALTH & POSTGRESQL ENGINE ---');
  const prodHealth = await request(`${PROD_URL}/api/health`);
  assert.strictEqual(prodHealth.status, 200);
  assert.strictEqual(prodHealth.json.status, 'UP');
  assert.strictEqual(prodHealth.json.database.driver, 'postgresql', 'Production driver must be postgresql');
  assert.strictEqual(prodHealth.json.demoMode, false, 'Production demoMode must be false');
  console.log(`✓ Production Health Confirmed: Status UP, Driver ${prodHealth.json.database.driver}, Latency ${prodHealth.json.database.latencyMs}ms, DemoMode false.\n`);

  // STEP 2: Verify Initial Bay Allocations & 100% Vacancy
  console.log('--- STEP 2: VERIFY ZERO ACTIVE SESSIONS & 100% BAY VACANCY ---');
  const activeBefore = await request(`${PROD_URL}/api/sessions/active`);
  assert.strictEqual(activeBefore.status, 200);
  assert.strictEqual(activeBefore.json.sessions.length, 0, 'Active sessions must be 0');

  const slotsBefore = await request(`${PROD_URL}/api/slots`);
  assert.strictEqual(slotsBefore.status, 200);
  assert.strictEqual(slotsBefore.json.stats.totalOccupied, 0);
  assert.strictEqual(slotsBefore.json.stats.totalVacant, 28);
  console.log('✓ Bay Inventory Confirmed: 28 total bays, 28 vacant, 0 occupied.\n');

  // STEP 3: Vehicle Entry & Atomic Bay Allocation
  console.log('--- STEP 3: VEHICLE ENTRY & ATOMIC BAY ALLOCATION ---');
  const testPlate = `MH12PR${Math.floor(1000 + Math.random() * 9000)}`;
  const entryRes = await request(`${PROD_URL}/api/sessions/entry`, 'POST', {
    plate: testPlate,
    category: '4W',
    owner_name: 'Production Cutover Verification Driver',
    phone: '+91 9911223344',
    allow_unverified: true
  });
  assert.ok(entryRes.status === 200 || entryRes.status === 201);
  const sessionId = entryRes.json.session.session_id;
  const assignedSlot = entryRes.json.session.slot_id;
  console.log(`✓ Session Created: ${sessionId} | Slot: ${assignedSlot} | Plate: ${testPlate}`);

  const slotsDuring = await request(`${PROD_URL}/api/slots`);
  const slotObjDuring = slotsDuring.json.slots.find(s => s.slot_id === assignedSlot);
  assert.strictEqual(slotObjDuring.is_occupied, 1);
  assert.strictEqual(slotObjDuring.current_session_id, sessionId);
  console.log(`  [Neon DB State] Slot ${assignedSlot}: is_occupied=1, current_session_id=${sessionId}\n`);

  // STEP 4: Server-Side Razorpay Order Creation
  console.log('--- STEP 4: SERVER-SIDE RAZORPAY ORDER CREATION ---');
  const orderRes = await request(`${PROD_URL}/api/payments/razorpay/order`, 'POST', {
    session_id: sessionId,
    amount: 100,
    plate: testPlate
  });
  assert.strictEqual(orderRes.status, 200);
  assert.strictEqual(orderRes.json.success, true);
  assert.ok(orderRes.json.orderId);
  assert.strictEqual(orderRes.json.currency, 'INR');
  assert.strictEqual(orderRes.json.amount, 100);
  assert.strictEqual(orderRes.json.amountInPaise, 10000);
  const orderId = orderRes.json.orderId;
  console.log(`✓ Razorpay Order Created: ${orderId} | Currency: INR | Amount: ₹100 (10000 paise)\n`);

  // STEP 5: Payment Verification with Canonical Payment ID
  console.log('--- STEP 5: CLIENT CHECKOUT VERIFICATION (CANONICAL PAYMENT ID) ---');
  const canonicalPaymentId = `pay_prod_${Date.now()}`;
  const validSignature = computeHmacSignature(orderId, canonicalPaymentId);

  const verifyRes = await request(`${PROD_URL}/api/payments/razorpay/verify`, 'POST', {
    session_id: sessionId,
    razorpay_order_id: orderId,
    razorpay_payment_id: canonicalPaymentId,
    razorpay_signature: validSignature,
    currency: 'INR',
    amount: 100
  });
  assert.strictEqual(verifyRes.status, 200);
  assert.strictEqual(verifyRes.json.success, true);
  assert.strictEqual(verifyRes.json.payment_id, canonicalPaymentId);
  assert.strictEqual(verifyRes.json.order_id, orderId);
  assert.ok(verifyRes.json.exit_pass);
  const exitPass = verifyRes.json.exit_pass;
  console.log(`✓ Payment Verified: ${canonicalPaymentId}`);
  console.log(`✓ Exit Pass Issued: Signature=${exitPass.signature.slice(0, 20)}... | Grace Window=${exitPass.graceMinutes}m`);

  // Verify direct read-back from Neon PostgreSQL payments table via billing API
  const billRes = await request(`${PROD_URL}/api/sessions/${sessionId}/bill`);
  assert.strictEqual(billRes.status, 200);
  assert.strictEqual(billRes.json.already_paid, true);
  assert.strictEqual(billRes.json.exit_authorized, true);
  assert.strictEqual(billRes.json.payment_id, canonicalPaymentId);
  console.log(`✓ Neon DB Payment Record Confirmed: payment_id=${billRes.json.payment_id} strictly matches ${canonicalPaymentId}\n`);

  // STEP 6: Asynchronous Webhook with Identical Payment ID
  console.log('--- STEP 6: SIGNED RAW-BODY WEBHOOK (IDENTICAL PAYMENT ID) ---');
  const rawWebhookPayload = Buffer.from(JSON.stringify({
    event: 'payment.captured',
    payload: {
      payment: {
        entity: {
          id: canonicalPaymentId,
          order_id: orderId,
          amount: 10000,
          currency: 'INR',
          status: 'captured',
          notes: { session_id: sessionId }
        }
      }
    }
  }));

  const webhookSig = computeWebhookSignature(rawWebhookPayload);
  const webhookRes = await request(`${PROD_URL}/api/payments/webhook`, 'POST', rawWebhookPayload, {
    'Content-Type': 'application/json',
    'x-razorpay-signature': webhookSig
  });
  assert.strictEqual(webhookRes.status, 200);
  assert.strictEqual(webhookRes.json.success, true);
  assert.strictEqual(webhookRes.json.duplicate, true);
  assert.strictEqual(webhookRes.json.idempotent, true);
  console.log(`✓ Webhook Delivered & Idempotently Handled: duplicate=true, idempotent=true.\n`);

  // STEP 7: Barrier Exit & Slot Vacancy Release
  console.log('--- STEP 7: BARRIER EXIT & BAY VACANCY RELEASE ---');
  const exitRes = await request(`${PROD_URL}/api/sessions/${sessionId}/exit`, 'POST', {
    exit_pass_signature: exitPass.signature,
    operator_id: 'OP-PROD-BARRIER-01'
  });
  assert.strictEqual(exitRes.status, 200);
  assert.strictEqual(exitRes.json.success, true);
  assert.strictEqual(exitRes.json.status, 'COMPLETED');
  assert.strictEqual(exitRes.json.slot_freed, assignedSlot);
  console.log(`✓ Vehicle Exit Complete: Slot ${assignedSlot} freed.`);

  // Verify final slot status
  const slotsAfter = await request(`${PROD_URL}/api/slots`);
  const slotObjAfter = slotsAfter.json.slots.find(s => s.slot_id === assignedSlot);
  assert.strictEqual(slotObjAfter.is_occupied, 0);
  assert.strictEqual(slotObjAfter.current_session_id, null);
  assert.strictEqual(slotsAfter.json.stats.totalOccupied, 0);
  assert.strictEqual(slotsAfter.json.stats.totalVacant, 28);
  console.log(`✓ Final Facility State: All 28 bays vacant (0 occupied).\n`);

  // STEP 8: Idempotent Duplicate Exit
  console.log('--- STEP 8: IDEMPOTENT DUPLICATE EXIT PROTECTION ---');
  const dupExitRes = await request(`${PROD_URL}/api/sessions/${sessionId}/exit`, 'POST', {
    operator_id: 'OP-PROD-BARRIER-01'
  });
  assert.strictEqual(dupExitRes.status, 200);
  assert.strictEqual(dupExitRes.json.idempotent, true);
  console.log('✓ Duplicate Exit Handled Idempotently: Zero double-release.\n');

  console.log('========================================================================');
  console.log('🎉 ALL PRODUCTION POST-CUTOVER VERIFICATION STEPS PASSED WITH 100% PARITY!');
  console.log('========================================================================');
}

main().catch(err => {
  console.error('❌ PRODUCTION VERIFICATION ERROR:', err);
  process.exit(1);
});
