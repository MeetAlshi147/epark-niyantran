process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');

const { db, initializeDatabase } = require('../database');
const {
  processOcrCandidate,
  normalizePlate,
  isValidIndianPlate,
  lookupMparivahan,
  getStateFromPlate,
  formatPlateDisplay,
  extractPlateCandidate,
  recognizePlateFromImage
} = require('../ocr');
const {
  normalizeIndianMobile,
  maskPhoneNumber,
  maskEmailAddress,
  sendMobileOtp,
  verifyMobileOtp,
  sendEmailVerification,
  verifyEmailCode
} = require('../otp');
const {
  validateImagePayload,
  uploadVehicleEvidence
} = require('../storage');
const {
  recordOutboxEvent,
  publishOutboxEvent,
  processNotificationEvent,
  REGISTRATION_TOPIC_NAME
} = require('../pubsub');
const { startServer } = require('../server');

// 1x1 Transparent PNG buffer for testing image payloads
const SAMPLE_PNG_BASE64 = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=';
const SAMPLE_PNG_BUFFER = Buffer.from(SAMPLE_PNG_BASE64, 'base64');
const SAMPLE_DATA_URL = `data:image/png;base64,${SAMPLE_PNG_BASE64}`;

let runningServer = null;
let testPort = null;

test.before(async () => {
  await initializeDatabase();
  runningServer = await startServer(0, '127.0.0.1');
  testPort = runningServer.address().port;
});

test.after((done) => {
  if (runningServer) {
    if (typeof runningServer.closeAllConnections === 'function') {
      runningServer.closeAllConnections();
    }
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
      req.write(typeof body === 'string' ? body : JSON.stringify(body));
    }
    req.end();
  });
}

test('Registration Module: OCR and Plate Normalization', async () => {
  // Test normalization
  const norm1 = normalizePlate('mh 12 ab 1234');
  assert.strictEqual(norm1, 'MH12AB1234');

  // Letter O to 0 in digits series via processOcrCandidate
  const ocrCand = processOcrCandidate('MH12AB12O4');
  assert.strictEqual(ocrCand.normalized, 'MH12AB1204');

  // Plate syntax validation
  assert.strictEqual(isValidIndianPlate('MH12AB1234'), true);
  assert.strictEqual(isValidIndianPlate('DL01CA9988'), true);
  assert.strictEqual(isValidIndianPlate('22BH6517AA'), true);
  assert.strictEqual(isValidIndianPlate('22BH6517'), true);
  assert.strictEqual(isValidIndianPlate('INVALID_PLATE'), false);

  // Bharat Series Normalization & Extraction
  assert.strictEqual(normalizePlate('IND 22 BH 6517 AA'), '22BH6517AA');
  assert.strictEqual(formatPlateDisplay('22BH6517AA'), '22 BH 6517 AA');
  assert.strictEqual(extractPlateCandidate('IND 22 BH 6517 AA\nshutterstock.com - 2144472845'), '22BH6517AA');
  assert.strictEqual(extractPlateCandidate('2 2 B H 6 5 1 7 AA'), '22BH6517AA');

  // State detection
  assert.strictEqual(getStateFromPlate('MH12AB1234'), 'Maharashtra');
  assert.strictEqual(getStateFromPlate('DL01CA9988'), 'Delhi');
  assert.strictEqual(getStateFromPlate('KA05MJ4020'), 'Karnataka');
  assert.strictEqual(getStateFromPlate('HR26DK8372'), 'Haryana');
  assert.strictEqual(getStateFromPlate('22BH6517AA'), 'Bharat Series (Central/All-India)');

  // VAHAN 6-field complete record lookup
  const vahan = lookupMparivahan('MH12AB1234');
  assert.strictEqual(vahan.found, true);
  assert.strictEqual(vahan.data.plate, 'MH12AB1234');
  assert.strictEqual(vahan.data.makeModel, 'Hyundai Creta SX (Petrol)');
  assert.strictEqual(vahan.data.vehicleClass, 'LMV (Car/SUV)');
  assert.strictEqual(vahan.data.fuelType, 'Petrol');
  assert.strictEqual(vahan.data.registrationState, 'Maharashtra');
  assert.strictEqual(vahan.data.rcStatus, 'ACTIVE');

  // Bharat Series VAHAN lookup
  const bhVahan = lookupMparivahan('22BH6517AA');
  assert.strictEqual(bhVahan.found, true);
  assert.strictEqual(bhVahan.data.plate, '22BH6517AA');
  assert.strictEqual(bhVahan.data.registrationState, 'Bharat Series (Central/All-India)');

  // OCR recognition fallback for sample image
  const ocrRes = await recognizePlateFromImage(SAMPLE_DATA_URL, 'MH12AB1234');
  assert.ok(ocrRes.normalized);
  assert.ok(ocrRes.confidence > 0.8);
});

test('Registration Module: Driver Contact, Phone Normalization & Privacy Masking', () => {
  // Phone normalization (+91, 10-digit)
  const normPhone1 = normalizeIndianMobile('9823012345');
  assert.strictEqual(normPhone1.valid, true);
  assert.strictEqual(normPhone1.e164, '+919823012345');

  const normPhone2 = normalizeIndianMobile('+91 98230 12345');
  assert.strictEqual(normPhone2.valid, true);
  assert.strictEqual(normPhone2.e164, '+919823012345');

  const normPhone3 = normalizeIndianMobile('09823012345');
  assert.strictEqual(normPhone3.valid, true);
  assert.strictEqual(normPhone3.e164, '+919823012345');

  const normInvalid = normalizeIndianMobile('12345');
  assert.strictEqual(normInvalid.valid, false);

  // Masking
  assert.strictEqual(maskPhoneNumber('+919823012345'), '+91 98•••• ••45');
  assert.strictEqual(maskEmailAddress('customer@gmail.com'), 'c••••r@gmail.com');
  assert.strictEqual(maskEmailAddress('user@domain.com'), 'u••••r@domain.com');
});

test('Registration Module: Mobile OTP Lifecycle (Send, Verify, Cooldown & Retry Limit)', async () => {
  const testPhone = '+919823077777';
  await db.run("DELETE FROM otp_verifications WHERE destination = ?", testPhone);

  // 1. Send OTP
  const sendRes = await sendMobileOtp(testPhone);
  assert.strictEqual(sendRes.success, true);
  assert.ok(sendRes.debugCode);
  assert.strictEqual(sendRes.debugCode.length, 6);

  // 2. Cooldown enforcement: Sending again immediately should fail with cooldown
  const cooldownRes = await sendMobileOtp(testPhone);
  assert.strictEqual(cooldownRes.success, false);
  assert.ok(cooldownRes.cooldownRemaining > 0);

  // 3. Verify OTP with incorrect code
  const wrongRes = await verifyMobileOtp(testPhone, '000000');
  assert.strictEqual(wrongRes.success, false);
  assert.strictEqual(Boolean(wrongRes.verified), false);

  // 4. Verify OTP with correct code
  const validRes = await verifyMobileOtp(testPhone, sendRes.debugCode);
  assert.strictEqual(validRes.success, true);
  assert.strictEqual(validRes.verified, true);
  assert.strictEqual(validRes.phone, testPhone);

  // 5. Check persistence in driver_contacts
  const contact = await db.get('SELECT * FROM driver_contacts WHERE phone = ?', testPhone);
  assert.ok(contact);
  assert.strictEqual(Boolean(contact.mobile_verified), true);
});

test('Registration Module: Email Verification Lifecycle', async () => {
  const testEmail = 'driver.test@eparkniyantran.in';
  await db.run("DELETE FROM otp_verifications WHERE destination = ?", testEmail);

  // 1. Send email verification
  const emailRes = await sendEmailVerification(testEmail);
  assert.strictEqual(emailRes.success, true);
  assert.ok(emailRes.debugCode);
  assert.strictEqual(emailRes.debugCode.length, 6);

  // 2. Verify with incorrect code
  const invalidVerify = await verifyEmailCode(testEmail, '999999');
  assert.strictEqual(invalidVerify.success, false);

  // 3. Verify with correct code
  const validVerify = await verifyEmailCode(testEmail, emailRes.debugCode);
  assert.strictEqual(validVerify.success, true);
  assert.strictEqual(validVerify.verified, true);
});

test('Registration Module: Image Evidence Storage & Validation', async () => {
  // Validation: valid image buffer
  const validCheck = validateImagePayload(SAMPLE_PNG_BUFFER, 'image/png');
  assert.strictEqual(validCheck.valid, true);
  assert.strictEqual(validCheck.mimeType, 'image/png');

  // Validation: reject invalid buffer
  const invalidCheck = validateImagePayload(Buffer.from('not an image'), 'application/pdf');
  assert.strictEqual(invalidCheck.valid, false);

  // Local Storage Fallback Upload
  const uploadRes = await uploadVehicleEvidence({
    sessionId: 'SES-TEST-001',
    plate: 'MH12AB1234',
    imageBuffer: SAMPLE_PNG_BUFFER,
    mimeType: 'image/png',
    captureType: 'ENTRY_FRONT'
  });

  assert.ok(uploadRes.uri);
  assert.ok(uploadRes.objectPath);
  assert.ok(['LOCAL_DEMO', 'LOCAL_FALLBACK_PENDING_SYNC', 'GCS_STORED', 'LOCAL_FALLBACK'].includes(uploadRes.storageMode));

  if (uploadRes.localPath && fs.existsSync(uploadRes.localPath)) {
    try { fs.unlinkSync(uploadRes.localPath); } catch {}
  }
});

test('Registration Module: Transactional Outbox & Cloud Pub/Sub Pipeline', async () => {
  const testSessionId = 'SES-PUB-TEST-' + Date.now();

  // 1. Record Outbox Event
  const outbox = await recordOutboxEvent(db, {
    eventType: 'vehicle.registration.created',
    aggregateType: 'SESSION',
    aggregateId: testSessionId,
    payload: {
      session_id: testSessionId,
      vehicle_plate: 'MH12AB1234',
      category: '4W',
      slot_id: '4W-B01',
      driverPhone: '+919823012345',
      driverEmail: 'test.driver@eparkniyantran.in'
    }
  });

  assert.ok(outbox.eventId);
  assert.strictEqual(outbox.status, 'PENDING');

  // Verify in database
  const row = await db.get('SELECT * FROM outbox_events WHERE event_id = ?', outbox.eventId);
  assert.ok(row);
  assert.strictEqual(row.event_type, 'vehicle.registration.created');

  // 2. Publish Outbox Event
  const pubRes = await publishOutboxEvent(outbox.eventId);
  assert.strictEqual(pubRes.success, true);

  const updatedRow = await db.get('SELECT * FROM outbox_events WHERE event_id = ?', outbox.eventId);
  assert.ok(['PUBLISHED', 'PROCESSED_LOCAL'].includes(updatedRow.status));

  // 3. Process Notification Worker (Idempotent)
  const notifRes = await processNotificationEvent({
    session_id: testSessionId,
    vehicle_plate: 'MH12AB1234',
    slot_id: '4W-B01',
    driverPhone: '+919823012345',
    driverEmail: 'test.driver@eparkniyantran.in'
  });

  assert.strictEqual(notifRes.success, true);
  assert.ok(notifRes.results.sms);
  assert.ok(notifRes.results.email);

  // Check notifications table
  const notifs = await db.all('SELECT * FROM notifications WHERE session_id = ?', testSessionId);
  assert.ok(notifs.length >= 1);

  // Clean up
  await db.run('DELETE FROM outbox_events WHERE aggregate_id = ?', testSessionId);
  await db.run('DELETE FROM notifications WHERE session_id = ?', testSessionId);
});

test('Registration Module: Full End-to-End POST /api/sessions/entry Flow', async () => {
  // Free slots for test
  await db.run("UPDATE slots SET is_occupied = 0, current_session_id = NULL");

  // Clean up test plate records and clear ban
  const testPlate = 'MH12AB1234';
  await db.run("UPDATE vehicles SET is_banned = 0, ban_until = NULL WHERE plate = ?", testPlate);
  await db.run("DELETE FROM notifications WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate = ?)", testPlate);
  await db.run("DELETE FROM evidence WHERE session_id IN (SELECT session_id FROM sessions WHERE vehicle_plate = ?)", testPlate);
  await db.run("DELETE FROM payments WHERE vehicle_plate = ?", testPlate);
  await db.run("DELETE FROM sessions WHERE vehicle_plate = ?", testPlate);

  const entryPayload = {
    plate: testPlate,
    category: '4W',
    preferredZone: 'Zone B',
    driverMobile: '+919823012345',
    driverEmail: 'customer@gmail.com',
    mobileVerified: true,
    emailVerified: true,
    evidenceImage: SAMPLE_DATA_URL,
    captureMethod: 'UPLOAD',
    make_model: 'Hyundai Creta SX',
    vehicle_class: 'LMV (Car/SUV)',
    fuel_type: 'Petrol',
    registration_state: 'Maharashtra',
    rc_status: 'Active'
  };

  const res = await makeRequest('POST', '/api/sessions/entry', entryPayload, {
    'X-Operator-Id': 'OP-TEST-01'
  });

  assert.strictEqual(res.statusCode, 201, 'Should return HTTP 201 Created');
  const body = res.body;
  assert.strictEqual(body.success, true);
  assert.ok(body.session);
  assert.strictEqual(body.session.vehicle_plate, testPlate);
  assert.ok(body.session.slot_id.startsWith('4W-'));
  assert.ok(body.session.zone.includes('Zone B'));
  assert.strictEqual(body.session.category, '4W');
  assert.strictEqual(body.session.make_model, 'Hyundai Creta SX');
  assert.strictEqual(body.session.vehicle_class, 'LMV (Car/SUV)');
  assert.strictEqual(body.session.fuel_type, 'Petrol');
  assert.strictEqual(body.session.registration_state, 'Maharashtra');

  // Verify privacy masking
  assert.ok(body.session.masked_phone.includes('••••'));
  assert.ok(body.session.masked_email.includes('••••'));
  assert.strictEqual(body.session.mobile_verified, true);
  assert.strictEqual(body.session.email_verified, true);

  // Verify cloud integration responses
  assert.ok(body.session.evidence_storage.uri);
  assert.strictEqual(body.session.pubsub.topic, REGISTRATION_TOPIC_NAME);
  assert.ok(body.session.notifications);

  // Verify slot is occupied in DB
  const slot = await db.get("SELECT * FROM slots WHERE slot_id = ?", body.session.slot_id);
  assert.strictEqual(slot.is_occupied, 1);
  assert.strictEqual(slot.current_session_id, body.session.session_id);

  // Clean up
  await db.run("DELETE FROM notifications WHERE session_id = ?", body.session.session_id);
  await db.run("DELETE FROM evidence WHERE session_id = ?", body.session.session_id);
  await db.run("UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = ?", body.session.slot_id);
  await db.run("DELETE FROM sessions WHERE session_id = ?", body.session.session_id);
});
