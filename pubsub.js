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
const { insertRegistrationEvent } = require('./bigquery');

let PubSubClient = null;
try {
  const { PubSub } = require('@google-cloud/pubsub');
  PubSubClient = PubSub;
} catch (e) {
  logger.warn('Google Cloud Pub/Sub SDK not loaded, using in-memory transactional outbox worker');
}

function setPubSubClientForTesting(client) {
  PubSubClient = client;
}

const REGISTRATION_TOPIC_NAME = process.env.PUBSUB_TOPIC_REGISTRATION || 'vehicle-registration-events';
const NOTIFICATION_TOPIC_NAME = process.env.PUBSUB_TOPIC_NOTIFICATION || 'parking-email-notifications';

/**
 * Validates and normalizes recipient email for notification dispatch.
 * Rejects masked/anonymized strings (e.g. containing bullets) to ensure only genuine customer emails are used.
 */
function sanitizeRecipientEmail(rawEmail) {
  if (!rawEmail || typeof rawEmail !== 'string') return null;
  const cleaned = rawEmail.trim().toLowerCase();
  if (cleaned.includes('•') || cleaned.includes('*')) return null;
  const emailRegex = /^[a-zA-Z0-9._%+-]+@[a-zA-Z0-9.-]+\.[a-zA-Z]{2,}$/;
  if (!emailRegex.test(cleaned)) return null;
  return cleaned;
}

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
 * Standardize event payload to match BigQuery schema 1-to-1 while stripping raw PII
 */
function standardizeRegistrationEvent(rawPayload = {}) {
  const { maskPhone, maskEmail, hashPhoneNumber } = require('./bigquery');

  const eventId = rawPayload.event_id || rawPayload.eventId || `EVT-${Date.now()}`;
  const registrationId = rawPayload.registration_id || rawPayload.session_id || rawPayload.sessionId || '';
  const plateNumber = (rawPayload.plate_number || rawPayload.registration_number || rawPayload.vehicle_plate || rawPayload.plate || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  const verificationStatus = rawPayload.verification_status || (rawPayload.vahan_verified ? 'VERIFIED' : 'UNVERIFIED');
  const parkingSlot = rawPayload.parking_slot || rawPayload.parking_bay || rawPayload.slot_id || null;
  const parkingZone = rawPayload.parking_zone || rawPayload.zone || null;
  const vehicleCategory = rawPayload.vehicle_category || rawPayload.category || '4W';
  const timestamp = rawPayload.timestamp || rawPayload.entry_timestamp || rawPayload.entry_time || new Date().toISOString();
  const evidenceUri = rawPayload.evidence_uri || rawPayload.evidence_object || null;
  const rawPhone = rawPayload.driver_phone || rawPayload.driverPhone || rawPayload.phone || null;
  const rawEmail = rawPayload.driver_email || rawPayload.driverEmail || rawPayload.email || null;

  return {
    event_id: eventId,
    registration_id: registrationId,
    plate_number: plateNumber,
    verification_status: verificationStatus,
    parking_slot: parkingSlot,
    parking_zone: parkingZone,
    vehicle_category: vehicleCategory,
    evidence_uri: evidenceUri,
    timestamp: new Date(timestamp).toISOString(),
    entry_timestamp: new Date(timestamp).toISOString(),
    created_at: new Date(rawPayload.created_at || timestamp).toISOString(),
    masked_driver_phone: rawPayload.masked_driver_phone || maskPhone(rawPhone),
    masked_driver_email: rawPayload.masked_driver_email || maskEmail(rawEmail),
    driver_phone_hash: rawPayload.driver_phone_hash || hashPhoneNumber(rawPhone),
    ocr_confidence: rawPayload.ocr_confidence !== undefined ? parseFloat(rawPayload.ocr_confidence) : 0.95,
    manual_correction: Boolean(rawPayload.manual_correction),
    operator_id: rawPayload.operator_id || 'ATTENDANT-01'
  };
}

/**
 * Publish a single outbox event to Google Cloud Pub/Sub with retry handling and idempotency
 */
async function publishOutboxEvent(eventOrId) {
  let eventRecord = eventOrId;
  if (typeof eventOrId === 'string') {
    eventRecord = await db.get('SELECT * FROM outbox_events WHERE event_id = ?', eventOrId);
    if (!eventRecord) {
      throw new Error(`Outbox event ${eventOrId} not found`);
    }
  }

  // Idempotency: If this event is already PUBLISHED, return immediately to prevent duplicate downstream delivery
  if (eventRecord.status === 'PUBLISHED') {
    logger.info(`Outbox event [${eventRecord.event_id}] already marked as PUBLISHED (idempotent skip)`);
    return {
      success: true,
      eventId: eventRecord.event_id,
      pubsubPublished: true,
      alreadyPublished: true
    };
  }

  const rawPayload = typeof eventRecord.payload === 'string'
    ? JSON.parse(eventRecord.payload)
    : (eventRecord.payload || {});

  const standardizedEvent = standardizeRegistrationEvent(rawPayload);

  const projectId = process.env.GCP_PROJECT_ID || 'epark-niyantran-2026';
  let pubsubPublished = false;
  let messageId = null;
  let lastPublishError = null;

  const isPubSubEnabled = process.env.ENABLE_PUBSUB === 'true' || process.env.ENABLE_PUBSUB_REAL === 'true';

  // Topic 1: Standardized BigQuery Ingestion Stream (Masked PII)
  if (rawPayload._registration_published) {
    pubsubPublished = true;
    messageId = rawPayload._registration_msg_id || 'ALREADY_PUBLISHED';
  } else if (PubSubClient && (process.env.NODE_ENV !== 'test' || process.env.TEST_PUBSUB_ACTIVE === 'true') && isPubSubEnabled) {
    const maxRetries = 3;
    let attempt = 0;

    while (attempt < maxRetries && !pubsubPublished) {
      attempt++;
      try {
        const pubsub = new PubSubClient({ projectId });
        const topic = pubsub.topic(REGISTRATION_TOPIC_NAME);
        const dataBuffer = Buffer.from(JSON.stringify(standardizedEvent));

        messageId = await topic.publishMessage({
          data: dataBuffer,
          attributes: {
            eventType: eventRecord.event_type || 'vehicle.registration.created',
            eventId: standardizedEvent.event_id,
            registrationId: standardizedEvent.registration_id,
            plateNumber: standardizedEvent.plate_number,
            verificationStatus: standardizedEvent.verification_status,
            parkingSlot: standardizedEvent.parking_slot || '',
            timestamp: standardizedEvent.timestamp
          }
        });

        pubsubPublished = true;
        rawPayload._registration_published = true;
        rawPayload._registration_msg_id = messageId;
        logger.info(`Event [${standardizedEvent.event_id}] published to Pub/Sub topic [${REGISTRATION_TOPIC_NAME}], messageId: ${messageId}`);
      } catch (pubsubErr) {
        lastPublishError = pubsubErr;
        logger.warn(`Pub/Sub registration publish attempt ${attempt}/${maxRetries} failed: ${pubsubErr.message}`);
        if (attempt < maxRetries) {
          const backoffMs = Math.pow(2, attempt) * 100 + Math.floor(Math.random() * 50);
          await new Promise(r => setTimeout(r, backoffMs));
        }
      }
    }
  }

  // Topic 2: Customer Notification Event Stream (Unmasked genuine customer email)
  let notificationPubsubPublished = false;
  let notificationMessageId = null;
  let lastNotifError = null;
  const rawCustomerEmail = rawPayload.driver_email || rawPayload.driverEmail || rawPayload.email || null;
  const customerEmail = sanitizeRecipientEmail(rawCustomerEmail);

  if (customerEmail) {
    if (rawPayload._notification_published) {
      notificationPubsubPublished = true;
      notificationMessageId = rawPayload._notification_msg_id || 'ALREADY_PUBLISHED';
    } else if (PubSubClient && (process.env.NODE_ENV !== 'test' || process.env.TEST_PUBSUB_ACTIVE === 'true') && isPubSubEnabled) {
      try {
        const pubsub = new PubSubClient({ projectId });
        const notifTopic = pubsub.topic(NOTIFICATION_TOPIC_NAME);

        const notificationPayload = {
          session_id: standardizedEvent.registration_id || rawPayload.session_id,
          registration_id: standardizedEvent.registration_id || rawPayload.registration_id,
          customer_name: rawPayload.customer_name || rawPayload.owner_name || 'Valued Customer',
          driver_phone: rawPayload.driver_phone || rawPayload.driverMobile || rawPayload.phone || null,
          email: customerEmail,
          plate_number: standardizedEvent.plate_number,
          vehicle_category: standardizedEvent.vehicle_category || rawPayload.vehicle_category || rawPayload.category || '4W',
          vehicle_class: rawPayload.vehicle_class || (standardizedEvent.vehicle_category === '2W' ? '2W (Two-Wheeler / Motorcycle)' : 'LMV (Car/SUV)'),
          parking_slot: standardizedEvent.parking_slot,
          parking_zone: standardizedEvent.parking_zone || 'Zone B',
          vehicle_make_model: rawPayload.vehicle_make_model || rawPayload.make_model || 'Standard Vehicle',
          verification_status: standardizedEvent.verification_status || 'VERIFIED',
          evidence_uri: standardizedEvent.evidence_uri || rawPayload.evidence_uri || null,
          entry_timestamp: standardizedEvent.entry_timestamp || new Date().toISOString()
        };

        const notifBuffer = Buffer.from(JSON.stringify(notificationPayload));
        notificationMessageId = await notifTopic.publishMessage({
          data: notifBuffer,
          attributes: {
            eventType: 'parking.email.confirmation',
            sessionId: notificationPayload.session_id,
            recipientEmail: notificationPayload.email,
            plateNumber: notificationPayload.plate_number
          }
        });
        notificationPubsubPublished = true;
        rawPayload._notification_published = true;
        rawPayload._notification_msg_id = notificationMessageId;
        logger.info(`Notification event for [${notificationPayload.session_id}] published to [${NOTIFICATION_TOPIC_NAME}] for recipient [${customerEmail}], messageId: ${notificationMessageId}`);
      } catch (notifErr) {
        lastNotifError = notifErr;
        logger.warn(`Failed to publish to notification topic [${NOTIFICATION_TOPIC_NAME}]: ${notifErr.message}`);
      }
    }
  }

  // Determine atomic outbox status across both topics
  let finalStatus = 'PROCESSED_LOCAL';
  let finalError = null;

  if (PubSubClient && (process.env.NODE_ENV !== 'test' || process.env.TEST_PUBSUB_ACTIVE === 'true') && isPubSubEnabled) {
    const regOk = pubsubPublished;
    const notifOk = !customerEmail || notificationPubsubPublished;

    if (regOk && notifOk) {
      finalStatus = 'PUBLISHED';
    } else {
      finalStatus = 'FAILED';
      finalError = [
        lastPublishError ? `Registration: ${lastPublishError.message}` : null,
        lastNotifError ? `Notification: ${lastNotifError.message}` : null
      ].filter(Boolean).join('; ');
    }
  }

  // Update outbox event atomically with destination progress tracking
  const now = new Date().toISOString();
  await db.run(`
    UPDATE outbox_events
    SET status = ?, published_at = ?, retry_count = retry_count + 1, last_error = ?, payload = ?
    WHERE event_id = ?
  `, finalStatus,
     (finalStatus === 'PUBLISHED' || finalStatus === 'PROCESSED_LOCAL') ? now : null,
     finalError,
     JSON.stringify(rawPayload),
     eventRecord.event_id
  );

  // BigQuery Ingestion: Select SINGLE primary path to prevent duplicate ingestion
  let bigqueryResult = null;
  if (process.env.BIGQUERY_INGESTION_MODE === 'direct' && process.env.ENABLE_BIGQUERY === 'true') {
    try {
      bigqueryResult = await insertRegistrationEvent(standardizedEvent);
    } catch (bqErr) {
      logger.warn(`BigQuery direct stream notice for event ${standardizedEvent.event_id}: ${bqErr.message}`);
    }
  } else {
    bigqueryResult = {
      success: true,
      mode: 'PUBSUB_SUBSCRIPTION',
      status: pubsubPublished ? 'DELIVERED_VIA_PUBSUB' : 'LOCAL_BUFFER',
      subscription: 'vehicle-registration-bq-sub',
      table: process.env.BIGQUERY_TABLE || 'registration_events'
    };
  }

  // Trigger Notification Worker to process notifications for this registration event
  const notificationResult = await processNotificationEvent({
    ...standardizedEvent,
    session_id: standardizedEvent.registration_id || rawPayload.session_id,
    customer_name: rawPayload.customer_name || rawPayload.owner_name,
    driver_phone: rawPayload.driver_phone,
    driver_email: customerEmail
  });

  return {
    success: true,
    eventId: eventRecord.event_id,
    pubsubPublished,
    pubsubMessageId: messageId,
    notificationPubsubPublished,
    notificationMessageId,
    bigqueryResult,
    notificationResult
  };
}

/**
 * Notification Worker: Idempotently processes a vehicle registration event
 * Dispatches both SMS and Email confirmations and records delivery state.
 */
async function processNotificationEvent(eventPayload = {}) {
  const session_id = eventPayload.session_id || eventPayload.sessionId || eventPayload.registration_id;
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
      "SELECT * FROM outbox_events WHERE status = 'PENDING' OR (status = 'FAILED' AND retry_count < 5) ORDER BY created_at ASC LIMIT 20"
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
  standardizeRegistrationEvent,
  sanitizeRecipientEmail,
  setPubSubClientForTesting,
  REGISTRATION_TOPIC_NAME,
  NOTIFICATION_TOPIC_NAME
};
