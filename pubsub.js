/**
 * eParkNiyantran - Google Cloud Pub/Sub & Transactional Outbox Messaging
 * Implements decoupled, reliable event-driven architecture for vehicle registration
 * and asynchronous multi-channel notification dispatching.
 */

const crypto = require('node:crypto');
const logger = require('./logger');
const { db, recordAudit } = require('./database');
const { sendSmsViaGateway } = require('./integrations');
const { sendEmailConfirmation } = require('./email');

let PubSubClient = null;
try {
  const { PubSub } = require('@google-cloud/pubsub');
  PubSubClient = PubSub;
} catch (e) {
  logger.warn('Google Cloud Pub/Sub SDK not loaded, using in-memory transactional outbox worker');
}

const REGISTRATION_TOPIC_NAME = process.env.PUBSUB_TOPIC_REGISTRATION || 'vehicle-registration-events';
const NOTIFICATION_TOPIC_NAME = process.env.PUBSUB_TOPIC_NOTIFICATION || 'parking-notification-events';

/**
 * Record an event into the Transactional Outbox table
 * Must be called within the same database transaction (or with tx wrapper) as the entity creation
 */
async function recordOutboxEvent(dbOrTx, { eventType, aggregateType = 'SESSION', aggregateId, payload }) {
  const eventId = 'EVT-' + Date.now() + '-' + crypto.randomBytes(4).toString('hex').toUpperCase();
  const serialized = typeof payload === 'string' ? payload : JSON.stringify(payload);
  const now = new Date().toISOString();

  await dbOrTx.run(`
    INSERT INTO outbox_events (event_id, event_type, aggregate_type, aggregate_id, payload, status, retry_count, created_at)
    VALUES (?, ?, ?, ?, ?, 'PENDING', 0, ?)
  `, eventId, eventType, aggregateType, aggregateId, serialized, now);

  return { eventId, eventType, aggregateId, status: 'PENDING' };
}

/**
 * Publish a single outbox event to Google Cloud Pub/Sub (or process locally in demo/test)
 */
async function publishOutboxEvent(eventOrId) {
  let eventRecord = eventOrId;
  if (typeof eventOrId === 'string') {
    eventRecord = await db.get('SELECT * FROM outbox_events WHERE event_id = ?', eventOrId);
    if (!eventRecord) {
      throw new Error(`Outbox event ${eventOrId} not found`);
    }
  }

  const payloadObj = typeof eventRecord.payload === 'string'
    ? JSON.parse(eventRecord.payload)
    : (eventRecord.payload || {});

  const projectId = process.env.GCP_PROJECT_ID || 'epark-niyantran-2026';
  let pubsubPublished = false;
  let messageId = null;

  // Attempt real Google Cloud Pub/Sub if SDK is present and not running unit tests
  if (PubSubClient && process.env.NODE_ENV !== 'test' && process.env.ENABLE_PUBSUB_REAL === 'true') {
    try {
      const pubsub = new PubSubClient({ projectId });
      const topic = pubsub.topic(REGISTRATION_TOPIC_NAME);
      const dataBuffer = Buffer.from(JSON.stringify(payloadObj));
      messageId = await topic.publishMessage({
        data: dataBuffer,
        attributes: {
          eventType: eventRecord.event_type,
          sessionId: payloadObj.session_id || '',
          timestamp: new Date().toISOString()
        }
      });
      pubsubPublished = true;
      logger.info(`Event published to Google Cloud Pub/Sub topic [${REGISTRATION_TOPIC_NAME}], messageId: ${messageId}`);
    } catch (pubsubErr) {
      logger.warn(`Google Cloud Pub/Sub publish error: ${pubsubErr.message}. Falling back to reliable outbox worker.`);
    }
  }

  // Update outbox event status
  const now = new Date().toISOString();
  await db.run(`
    UPDATE outbox_events
    SET status = ?, published_at = ?, retry_count = retry_count + 1
    WHERE event_id = ?
  `, pubsubPublished ? 'PUBLISHED' : 'PROCESSED_LOCAL', now, eventRecord.event_id);

  // Trigger Notification Worker to process notifications for this registration event
  const notificationResult = await processNotificationEvent(payloadObj);

  return {
    success: true,
    eventId: eventRecord.event_id,
    pubsubPublished,
    pubsubMessageId: messageId,
    notificationResult
  };
}

/**
 * Notification Worker: Idempotently processes a vehicle registration event
 * Dispatches both SMS and Email confirmations and records delivery state.
 */
async function processNotificationEvent(eventPayload = {}) {
  const session_id = eventPayload.session_id || eventPayload.sessionId;
  const registration_number = eventPayload.registration_number || eventPayload.vehicle_plate || eventPayload.plate || '';
  const parking_zone = eventPayload.parking_zone || eventPayload.zone || 'Zone B';
  const parking_bay = eventPayload.parking_bay || eventPayload.slot_id || eventPayload.slotId || '4W-B01';
  const entry_timestamp = eventPayload.entry_timestamp || eventPayload.entry_time || new Date().toISOString();
  const driver_phone = eventPayload.driver_phone || eventPayload.driverPhone || eventPayload.phone;
  const driver_email = eventPayload.driver_email || eventPayload.driverEmail || eventPayload.email;
  const vehicle_make_model = eventPayload.vehicle_make_model || eventPayload.make_model || 'Standard Vehicle';
  const results = { sms: null, email: null };

  if (!session_id) {
    return { success: false, error: 'Missing session_id in event payload' };
  }

  // 1. Dispatch SMS Confirmation (if phone provided & not already sent)
  if (driver_phone) {
    const existingSms = await db.get(
      "SELECT notification_id FROM notifications WHERE session_id = ? AND channel = 'SMS' AND message_type = 'ENTRY_WELCOME'",
      session_id
    );

    if (existingSms) {
      logger.info(`SMS already dispatched for session ${session_id} (idempotency check passed)`);
      results.sms = { status: 'ALREADY_SENT', notificationId: existingSms.notification_id };
    } else {
      const formattedTime = new Date(entry_timestamp || Date.now()).toLocaleTimeString('en-IN', { hour: '2-digit', minute: '2-digit' });
      const welcomeMsg = `[eParkNiyantran] Welcome ${registration_number}! Slot: ${parking_bay} (${parking_zone}). Entry: ${formattedTime}. Slabs: <15m Nil, <60m ₹100, <90m ₹250, <180m ₹500, >180m ₹1000+Ban.`;
      
      const smsRes = await sendSmsViaGateway(session_id, driver_phone, 'ENTRY_WELCOME', welcomeMsg);
      results.sms = smsRes;
    }
  }

  // 2. Dispatch Email Confirmation (if email provided & not already sent)
  if (driver_email) {
    const existingEmail = await db.get(
      "SELECT notification_id FROM notifications WHERE session_id = ? AND channel = 'EMAIL' AND message_type = 'ENTRY_WELCOME'",
      session_id
    );

    if (existingEmail) {
      logger.info(`Email already dispatched for session ${session_id} (idempotency check passed)`);
      results.email = { status: 'ALREADY_SENT', notificationId: existingEmail.notification_id };
    } else {
      const emailRes = await sendEmailConfirmation({
        sessionId: session_id,
        plate: registration_number,
        email: driver_email,
        bay: parking_bay,
        zone: parking_zone,
        entryTime: entry_timestamp || new Date().toISOString(),
        makeModel: vehicle_make_model || 'Vehicle'
      });
      results.email = emailRes;
    }
  }

  return { success: true, results };
}

/**
 * Flush pending outbox events (Background Outbox Sweeper)
 */
async function processPendingOutboxEvents() {
  try {
    const pendingEvents = await db.all(
      "SELECT * FROM outbox_events WHERE status = 'PENDING' ORDER BY created_at ASC LIMIT 20"
    );

    for (const evt of pendingEvents) {
      try {
        await publishOutboxEvent(evt);
      } catch (err) {
        logger.error(`Error processing outbox event ${evt.event_id}`, err);
        await db.run(
          "UPDATE outbox_events SET status = 'FAILED', last_error = ?, retry_count = retry_count + 1 WHERE event_id = ?",
          err.message, evt.event_id
        );
      }
    }
  } catch (err) {
    // Database busy or tables initializing
  }
}

module.exports = {
  recordOutboxEvent,
  publishOutboxEvent,
  processNotificationEvent,
  processPendingOutboxEvents,
  REGISTRATION_TOPIC_NAME,
  NOTIFICATION_TOPIC_NAME
};
