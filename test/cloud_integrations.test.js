process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const http = require('node:http');

const { db, initializeDatabase } = require('../database');
const {
  validateImagePayload,
  uploadVehicleEvidence,
  getEvidenceReadUrl,
  MAX_IMAGE_SIZE_BYTES
} = require('../storage');
const {
  recordOutboxEvent,
  publishOutboxEvent,
  standardizeRegistrationEvent,
  sanitizeRecipientEmail,
  setPubSubClientForTesting,
  REGISTRATION_TOPIC_NAME,
  NOTIFICATION_TOPIC_NAME
} = require('../pubsub');
const {
  REGISTRATION_EVENTS_SCHEMA,
  sanitizeEventForBigQuery,
  insertRegistrationEvent,
  getBigQueryDdlSql,
  checkBigQueryHealth,
  hashPhoneNumber,
  maskPhone,
  maskEmail
} = require('../bigquery');
const { startServer } = require('../server');

// Valid 1x1 PNG bytes: 89 50 4E 47 0D 0A 1A 0A ...
const VALID_PNG_BUFFER = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
  0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4,
  0x89, 0x00, 0x00, 0x00, 0x0a, 0x49, 0x44, 0x41,
  0x54, 0x78, 0x9c, 0x63, 0x00, 0x01, 0x00, 0x00,
  0x05, 0x00, 0x01, 0x0d, 0x0a, 0x2d, 0xb4, 0x00,
  0x00, 0x00, 0x00, 0x49, 0x45, 0x4e, 0x44, 0xae,
  0x42, 0x60, 0x82
]);

// Valid JPEG header bytes: FF D8 FF E0
const VALID_JPEG_BUFFER = Buffer.from([
  0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46,
  0x49, 0x46, 0x00, 0x01, 0x01, 0x01, 0x00, 0x48,
  0xff, 0xd9
]);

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

// ==============================================================================
// 1. Google Cloud Storage Evidence Service Tests
// ==============================================================================
test('Cloud Storage: validates image magic bytes and rejects corrupted or oversized files', () => {
  // Valid PNG
  const pngCheck = validateImagePayload(VALID_PNG_BUFFER, 'image/png');
  assert.strictEqual(pngCheck.valid, true);
  assert.strictEqual(pngCheck.mimeType, 'image/png');

  // Valid JPEG
  const jpegCheck = validateImagePayload(VALID_JPEG_BUFFER, 'image/jpeg');
  assert.strictEqual(jpegCheck.valid, true);
  assert.strictEqual(jpegCheck.mimeType, 'image/jpeg');

  // Corrupted / invalid buffer
  const corruptBuffer = Buffer.from('NOT_AN_IMAGE_FILE_PAYLOAD');
  const corruptCheck = validateImagePayload(corruptBuffer, 'image/jpeg');
  assert.strictEqual(corruptCheck.valid, false);

  // Empty buffer
  const emptyCheck = validateImagePayload(Buffer.alloc(0), 'image/jpeg');
  assert.strictEqual(emptyCheck.valid, false);

  // Oversized buffer (>10MB)
  const oversizedBuffer = Buffer.alloc(MAX_IMAGE_SIZE_BYTES + 1024);
  const oversizedCheck = validateImagePayload(oversizedBuffer, 'image/jpeg');
  assert.strictEqual(oversizedCheck.valid, false);
});

test('Cloud Storage: uploads evidence to hierarchical path and returns private URI with local fallback', async () => {
  const sessionId = 'SES-TEST-GCS-01';
  const uploadResult = await uploadVehicleEvidence({
    sessionId,
    plate: '22BH6517AA',
    imageBuffer: VALID_PNG_BUFFER,
    mimeType: 'image/png',
    captureType: 'ENTRY_FRONT'
  });

  assert.strictEqual(uploadResult.success, true);
  assert.ok(uploadResult.objectPath.startsWith('27-11-2026/') || uploadResult.objectPath.includes('number_plate'));
  assert.ok(uploadResult.objectPath.includes('22BH6517AA'));
  assert.ok(uploadResult.uri.includes('22BH6517AA') || uploadResult.uri.includes('number_plate'));
  assert.strictEqual(uploadResult.sizeBytes, VALID_PNG_BUFFER.length);

  // Read URL test: should return local endpoint or signed URL
  const readUrlInfo = await getEvidenceReadUrl(uploadResult.bucket, uploadResult.objectPath);
  assert.ok(readUrlInfo.url);
  assert.strictEqual(readUrlInfo.type, 'LOCAL_ENDPOINT');
});

// ==============================================================================
// 2. Google Cloud Pub/Sub & Transactional Outbox Tests
// ==============================================================================
test('Pub/Sub: standardizes event payload and guarantees all 7 mandatory fields', () => {
  const raw = {
    session_id: 'SES-PUB-999',
    plate: '22BH6517AA',
    slot_id: '4W-02',
    vahan_verified: true,
    evidence_object: 'gs://epark-vehicle-evidence-2026/evidence.jpg',
    entry_time: '2026-10-29T10:00:00.000Z'
  };

  const std = standardizeRegistrationEvent(raw);

  // All 7 required fields:
  assert.ok(std.event_id, 'event_id must be present');
  assert.strictEqual(std.registration_id, 'SES-PUB-999');
  assert.strictEqual(std.plate_number, '22BH6517AA');
  assert.strictEqual(std.verification_status, 'VERIFIED');
  assert.strictEqual(std.parking_slot, '4W-02');
  assert.strictEqual(std.timestamp, '2026-10-29T10:00:00.000Z');
  assert.strictEqual(std.evidence_uri, 'gs://epark-vehicle-evidence-2026/evidence.jpg');
});

test('Pub/Sub: idempotent publishing ignores already PUBLISHED events to prevent duplicates', async () => {
  const testEventId = 'EVT-TEST-IDEMP-' + Date.now();
  const testSessionId = 'SES-IDEMP-01';

  // Insert event with status = 'PUBLISHED'
  await db.run(`
    INSERT INTO outbox_events (event_id, event_type, aggregate_type, aggregate_id, payload, status, retry_count, created_at, published_at)
    VALUES (?, 'vehicle.registration.created', 'SESSION', ?, '{"session_id":"${testSessionId}"}', 'PUBLISHED', 1, ?, ?)
  `, testEventId, testSessionId, new Date().toISOString(), new Date().toISOString());

  // Attempt re-publish
  const res = await publishOutboxEvent(testEventId);

  assert.strictEqual(res.success, true);
  assert.strictEqual(res.alreadyPublished, true);
  assert.strictEqual(res.eventId, testEventId);

  // Clean up
  await db.run('DELETE FROM outbox_events WHERE event_id = ?', testEventId);
});

test('Pub/Sub: transactional outbox records event atomically and updates status', async () => {
  const sessionId = 'SES-OUTBOX-TEST-' + Date.now();
  const outbox = await recordOutboxEvent(db, {
    eventType: 'vehicle.registration.created',
    aggregateType: 'SESSION',
    aggregateId: sessionId,
    payload: {
      session_id: sessionId,
      plate_number: 'MH12AB1234',
      verification_status: 'VERIFIED',
      parking_slot: '4W-01',
      timestamp: new Date().toISOString(),
      evidence_uri: 'local://evidence.jpg'
    }
  });

  assert.strictEqual(outbox.status, 'PENDING');
  assert.ok(outbox.eventId);

  // Publish outbox event
  const pubRes = await publishOutboxEvent(outbox.eventId);
  assert.strictEqual(pubRes.success, true);
  assert.strictEqual(pubRes.eventId, outbox.eventId);

  // Verify status updated in database
  const row = await db.get('SELECT * FROM outbox_events WHERE event_id = ?', outbox.eventId);
  assert.ok(row.status === 'PUBLISHED' || row.status === 'PROCESSED_LOCAL');
  assert.ok(row.published_at);
  assert.strictEqual(row.retry_count, 1);

  // Clean up
  await db.run('DELETE FROM outbox_events WHERE event_id = ?', outbox.eventId);
});

test('Pub/Sub: sanitizeRecipientEmail normalizes valid emails and rejects masked/anonymized strings', () => {
  assert.strictEqual(sanitizeRecipientEmail('customer1@gmail.com'), 'customer1@gmail.com');
  assert.strictEqual(sanitizeRecipientEmail('  Rahul.Sharma@Gmail.COM '), 'rahul.sharma@gmail.com');
  assert.strictEqual(sanitizeRecipientEmail('meetalshi19@gmail.com'), 'meetalshi19@gmail.com');

  // Must strictly reject masked emails (which contain bullet points or asterisks)
  assert.strictEqual(sanitizeRecipientEmail('r••••l@gmail.com'), null);
  assert.strictEqual(sanitizeRecipientEmail('c*r@test.com'), null);
  assert.strictEqual(sanitizeRecipientEmail('m••••••••9@gmail.com'), null);

  // Must reject invalid / missing strings
  assert.strictEqual(sanitizeRecipientEmail(''), null);
  assert.strictEqual(sanitizeRecipientEmail(null), null);
  assert.strictEqual(sanitizeRecipientEmail('notanemail'), null);
});

test('Pub/Sub: dual-topic notification publishes to customer and never to admin email fallback', async () => {
  const sessionId = 'SES-CUST-NOTIF-' + Date.now();
  const customerEmail = 'customer1@gmail.com';
  const customerName = 'Rahul Sharma';

  const outbox = await recordOutboxEvent(db, {
    eventType: 'vehicle.registration.created',
    aggregateType: 'SESSION',
    aggregateId: sessionId,
    payload: {
      session_id: sessionId,
      plate_number: 'MH12AB1234',
      verification_status: 'VERIFIED',
      parking_slot: '4W-05',
      parking_zone: 'Zone B',
      customer_name: customerName,
      driver_email: customerEmail,
      driver_phone: '+91 9876543210',
      timestamp: new Date().toISOString(),
      evidence_uri: 'local://evidence.jpg'
    }
  });

  const pubRes = await publishOutboxEvent(outbox.eventId);
  assert.strictEqual(pubRes.success, true);
  assert.ok(pubRes.notificationResult);
  assert.strictEqual(pubRes.notificationResult.success, true);
  // Email was processed for genuine customer
  assert.ok(pubRes.notificationResult.results.email);
  assert.strictEqual(pubRes.notificationResult.results.email.recipient, customerEmail);
  assert.notStrictEqual(pubRes.notificationResult.results.email.recipient, 'eparkniyantran@gmail.com');

  // Clean up
  await db.run('DELETE FROM outbox_events WHERE event_id = ?', outbox.eventId);
  await db.run('DELETE FROM notifications WHERE session_id = ?', sessionId);
});

test('Pub/Sub: outbox recovers cleanly from partial publishing failure without duplicate BigQuery events', async () => {
  const sessionId = 'SES-PARTIAL-FAIL-' + Date.now();
  const customerEmail = 'driver@gmail.com';

  let regTopicPublishCount = 0;
  let notifTopicPublishCount = 0;
  let shouldNotifFail = true;

  const mockPubSubClient = function() {
    return {
      topic: (topicName) => {
        if (topicName === REGISTRATION_TOPIC_NAME) {
          return {
            publishMessage: async () => {
              regTopicPublishCount++;
              return 'msg-reg-id-1001';
            }
          };
        }
        if (topicName === NOTIFICATION_TOPIC_NAME) {
          return {
            publishMessage: async () => {
              notifTopicPublishCount++;
              if (shouldNotifFail) {
                throw new Error('Simulated transient network timeout on notification topic');
              }
              return 'msg-notif-id-2002';
            }
          };
        }
        return { publishMessage: async () => 'msg-default' };
      }
    };
  };

  setPubSubClientForTesting(mockPubSubClient);
  process.env.TEST_PUBSUB_ACTIVE = 'true';
  process.env.ENABLE_PUBSUB = 'true';

  try {
    const outbox = await recordOutboxEvent(db, {
      eventType: 'vehicle.registration.created',
      aggregateType: 'SESSION',
      aggregateId: sessionId,
      payload: {
        session_id: sessionId,
        plate_number: 'MH12AB1234',
        verification_status: 'VERIFIED',
        parking_slot: '4W-05',
        parking_zone: 'Zone B',
        customer_name: 'Rohit Sharma',
        driver_email: customerEmail,
        timestamp: new Date().toISOString()
      }
    });

    // 1. Initial Attempt: Topic 1 succeeds, Topic 2 fails
    const firstAttempt = await publishOutboxEvent(outbox.eventId);
    assert.strictEqual(firstAttempt.pubsubPublished, true);
    assert.strictEqual(firstAttempt.notificationPubsubPublished, false);
    assert.strictEqual(regTopicPublishCount, 1);
    assert.strictEqual(notifTopicPublishCount, 1);

    // Assert DB row is marked FAILED and retains _registration_published in payload
    const failedRow = await db.get('SELECT * FROM outbox_events WHERE event_id = ?', outbox.eventId);
    assert.strictEqual(failedRow.status, 'FAILED');
    assert.ok(failedRow.last_error.includes('Notification: Simulated transient network timeout'));
    const failedPayload = JSON.parse(failedRow.payload);
    assert.strictEqual(failedPayload._registration_published, true);
    assert.strictEqual(failedPayload._registration_msg_id, 'msg-reg-id-1001');

    // 2. Retry Attempt: Notification topic is now healthy
    shouldNotifFail = false;
    const retryAttempt = await publishOutboxEvent(outbox.eventId);
    assert.strictEqual(retryAttempt.pubsubPublished, true);
    assert.strictEqual(retryAttempt.notificationPubsubPublished, true);

    // CRITICAL ASSERTION: Topic 1 (BigQuery) was SKIPPED on retry, count remains 1!
    assert.strictEqual(regTopicPublishCount, 1, 'BigQuery topic must NOT be republished on retry');
    assert.strictEqual(notifTopicPublishCount, 2, 'Notification topic must be re-attempted and succeed');

    // Assert DB row is now marked PUBLISHED
    const publishedRow = await db.get('SELECT * FROM outbox_events WHERE event_id = ?', outbox.eventId);
    assert.strictEqual(publishedRow.status, 'PUBLISHED');
    assert.strictEqual(publishedRow.last_error, null);
    assert.ok(publishedRow.published_at);

    // Clean up
    await db.run('DELETE FROM outbox_events WHERE event_id = ?', outbox.eventId);
    await db.run('DELETE FROM notifications WHERE session_id = ?', sessionId);
  } finally {
    delete process.env.TEST_PUBSUB_ACTIVE;
    delete process.env.ENABLE_PUBSUB;
    setPubSubClientForTesting(null);
  }
});

// ==============================================================================
// 3. Google Cloud BigQuery Analytics Integration Tests
// ==============================================================================
test('BigQuery: schema defines all operational fields and enforces strict privacy protection', () => {
  assert.ok(Array.isArray(REGISTRATION_EVENTS_SCHEMA));
  const fieldNames = REGISTRATION_EVENTS_SCHEMA.map(f => f.name);

  // Confirm essential analytics columns
  assert.ok(fieldNames.includes('event_id'));
  assert.ok(fieldNames.includes('registration_id'));
  assert.ok(fieldNames.includes('plate_number'));
  assert.ok(fieldNames.includes('verification_status'));
  assert.ok(fieldNames.includes('parking_slot'));
  assert.ok(fieldNames.includes('parking_zone'));
  assert.ok(fieldNames.includes('entry_timestamp'));
  assert.ok(fieldNames.includes('masked_driver_phone'));
  assert.ok(fieldNames.includes('masked_driver_email'));
  assert.ok(fieldNames.includes('driver_phone_hash'));

  // Confirm raw PII columns DO NOT exist
  assert.strictEqual(fieldNames.includes('driver_phone'), false, 'Raw driver phone must NOT be in BigQuery schema');
  assert.strictEqual(fieldNames.includes('driver_email'), false, 'Raw driver email must NOT be in BigQuery schema');
});

test('BigQuery: sanitization masks personal contact data and computes salted cohort hash', () => {
  const rawEvent = {
    event_id: 'EVT-BQ-01',
    session_id: 'SES-BQ-01',
    plate_number: '22BH6517AA',
    driver_phone: '+91 98230 12345',
    driver_email: 'customer.driver@gmail.com',
    parking_slot: '4W-05',
    zone: 'Zone B',
    vahan_verified: true,
    entry_time: '2026-10-29T10:30:00.000Z'
  };

  const sanitized = sanitizeEventForBigQuery(rawEvent);

  assert.strictEqual(sanitized.event_id, 'EVT-BQ-01');
  assert.strictEqual(sanitized.registration_id, 'SES-BQ-01');
  assert.strictEqual(sanitized.plate_number, '22BH6517AA');
  assert.strictEqual(sanitized.verification_status, 'VERIFIED');
  assert.strictEqual(sanitized.parking_slot, '4W-05');
  assert.strictEqual(sanitized.parking_zone, 'Zone B');

  // Verify privacy masking
  assert.ok(sanitized.masked_driver_phone.includes('••••'));
  assert.ok(sanitized.masked_driver_email.includes('••••'));
  assert.strictEqual(sanitized.masked_driver_phone.includes('12345'), false);

  // Verify irreversible HMAC phone hash
  assert.ok(sanitized.driver_phone_hash);
  assert.strictEqual(sanitized.driver_phone_hash.length, 64); // SHA-256 hex
  assert.strictEqual(hashPhoneNumber('+91 98230 12345'), sanitized.driver_phone_hash);

  // Verify raw phone/email are not in sanitized row
  assert.strictEqual(sanitized.driver_phone, undefined);
  assert.strictEqual(sanitized.driver_email, undefined);
});

test('BigQuery: insertRegistrationEvent returns deduplicationId and handles local buffer mode', async () => {
  const testPayload = {
    event_id: 'EVT-BQ-DEDUP-' + Date.now(),
    session_id: 'SES-BQ-DEDUP-01',
    plate_number: '22BH6517AA',
    parking_slot: '4W-02',
    vahan_verified: true,
    driver_phone: '9823012345'
  };

  const result = await insertRegistrationEvent(testPayload);
  assert.strictEqual(result.success, true);
  assert.strictEqual(result.deduplicationId, testPayload.event_id);
  assert.ok(result.dataset);
  assert.ok(result.table);
});

test('BigQuery: SQL DDL generates partitioned, clustered table and deduplication analytical view', () => {
  const ddl = getBigQueryDdlSql('epark-niyantran-2026');

  // Verify Dataset creation in asia-south1
  assert.ok(ddl.includes('CREATE SCHEMA IF NOT EXISTS `epark-niyantran-2026.parking_operations`'));
  assert.ok(ddl.includes("location = 'asia-south1'"));

  // Verify Partitioning by DATE(entry_timestamp)
  assert.ok(ddl.includes('PARTITION BY DATE(entry_timestamp)'));

  // Verify Clustering by parking_zone, plate_number
  assert.ok(ddl.includes('CLUSTER BY parking_zone, plate_number'));

  // Verify Deduplication View
  assert.ok(ddl.includes('CREATE OR REPLACE VIEW `epark-niyantran-2026.parking_operations.v_registration_events_deduped`'));
  assert.ok(ddl.includes('PARTITION BY event_id'));
});

// ==============================================================================
// 4. End-to-End API Registration Flow with Cloud Telemetry
// ==============================================================================
test('End-to-End API: POST /api/sessions/entry commits to DB first, publishes outbox, and returns telemetry', async () => {
  // Ensure vehicle is not banned and clean test slot
  await db.run("UPDATE vehicles SET is_banned = 0, ban_until = NULL WHERE plate = '22BH6517AA'");
  await db.run("UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = '4W-01'");

  const res = await makeRequest('POST', '/api/sessions/entry', {
    plate: '22BH6517AA',
    category: '4W',
    driverMobile: '9823012345',
    driverEmail: 'customer@gmail.com',
    phoneVerified: true,
    emailVerified: true
  });

  assert.strictEqual(res.statusCode, 201);
  assert.strictEqual(res.body.success, true);

  const session = res.body.session;
  assert.ok(session.session_id);
  assert.strictEqual(session.vehicle_plate, '22BH6517AA');
  assert.strictEqual(session.vahan_verified, true);

  // Evidence storage status
  assert.ok(session.evidence_storage);
  assert.ok(session.evidence_storage.status);
  assert.ok(session.evidence_storage.uri);

  // Pub/Sub status
  assert.ok(session.pubsub);
  assert.strictEqual(session.pubsub.topic, REGISTRATION_TOPIC_NAME);

  // BigQuery status
  assert.ok(session.bigquery);
  assert.strictEqual(session.bigquery.dataset, 'parking_operations');
  assert.strictEqual(session.bigquery.table, 'registration_events');

  // Verify row was stored in DB first
  const dbSession = await db.get('SELECT * FROM sessions WHERE session_id = ?', session.session_id);
  assert.ok(dbSession);
  assert.strictEqual(dbSession.vehicle_plate, '22BH6517AA');

  // Clean up
  await db.run('DELETE FROM notifications WHERE session_id = ?', session.session_id);
  await db.run('DELETE FROM evidence WHERE session_id = ?', session.session_id);
  await db.run('DELETE FROM outbox_events WHERE aggregate_id = ?', session.session_id);
  await db.run('DELETE FROM sessions WHERE session_id = ?', session.session_id);
  await db.run("UPDATE slots SET is_occupied = 0, current_session_id = NULL WHERE slot_id = '4W-01'");
});

test('Health Check API: reports database, gateway, and cloudServices status transparently', async () => {
  const res = await makeRequest('GET', '/api/health');
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.status, 'UP');

  // Cloud services observability
  assert.ok(res.body.cloudServices);
  assert.ok(res.body.cloudServices.storage);
  assert.ok(res.body.cloudServices.pubsub);
  assert.ok(res.body.cloudServices.bigquery);
});

test('Evidence Signed URL API: generates signed or local access url for evidence path', async () => {
  const res = await makeRequest('GET', '/api/evidence/signed-url?objectPath=vehicle-evidence/2026/10/29/SES-1/test.jpg');
  assert.strictEqual(res.statusCode, 200);
  assert.strictEqual(res.body.success, true);
  assert.ok(res.body.url);
});
