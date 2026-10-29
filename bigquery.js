/**
 * eParkNiyantran - Google Cloud BigQuery Analytics Integration
 * Manages streaming analytics for vehicle registrations, bay occupancy, and compliance.
 * Dataset: parking_operations
 * Table: registration_events
 * Location: asia-south1 (Mumbai)
 *
 * Designed with Privacy-by-Design:
 * Plaintext mobile numbers and personal email addresses are NEVER stored in BigQuery.
 * Uses masked strings and cryptographic salted hashes for cohort analytics without PII exposure.
 */

const crypto = require('node:crypto');
const logger = require('./logger');

let BigQueryClient = null;
try {
  const { BigQuery } = require('@google-cloud/bigquery');
  BigQueryClient = BigQuery;
} catch (e) {
  logger.warn('Google Cloud BigQuery SDK not loaded, using local analytics fallback');
}

const DEFAULT_DATASET_ID = 'parking_operations';
const DEFAULT_TABLE_ID = 'registration_events';
const DEFAULT_LOCATION = 'asia-south1';

// Cryptographic salt for privacy-preserving phone hashing
const PII_HASH_SALT = process.env.PII_HASH_SALT || 'epark-niyantran-privacy-salt-2026';

/**
 * BigQuery Table Schema Definition
 */
const REGISTRATION_EVENTS_SCHEMA = [
  { name: 'event_id', type: 'STRING', mode: 'REQUIRED', description: 'Unique outbox event identifier' },
  { name: 'registration_id', type: 'STRING', mode: 'REQUIRED', description: 'Parking session/ticket identifier' },
  { name: 'plate_number', type: 'STRING', mode: 'REQUIRED', description: 'Standardized vehicle registration number' },
  { name: 'verification_status', type: 'STRING', mode: 'NULLABLE', description: 'VAHAN verification status (VERIFIED/UNVERIFIED)' },
  { name: 'parking_slot', type: 'STRING', mode: 'NULLABLE', description: 'Assigned parking bay (e.g. 4W-01)' },
  { name: 'parking_zone', type: 'STRING', mode: 'NULLABLE', description: 'Assigned parking zone (Zone A / Zone B)' },
  { name: 'vehicle_category', type: 'STRING', mode: 'NULLABLE', description: 'Vehicle classification (2W/4W)' },
  { name: 'evidence_uri', type: 'STRING', mode: 'NULLABLE', description: 'GCS private evidence URI' },
  { name: 'entry_timestamp', type: 'TIMESTAMP', mode: 'REQUIRED', description: 'Time vehicle entered parking bay' },
  { name: 'created_at', type: 'TIMESTAMP', mode: 'REQUIRED', description: 'Time event was recorded' },
  { name: 'masked_driver_phone', type: 'STRING', mode: 'NULLABLE', description: 'Privacy-masked mobile number' },
  { name: 'masked_driver_email', type: 'STRING', mode: 'NULLABLE', description: 'Privacy-masked email address' },
  { name: 'driver_phone_hash', type: 'STRING', mode: 'NULLABLE', description: 'Salted cryptographic hash for cohort tracking without PII' },
  { name: 'ocr_confidence', type: 'FLOAT64', mode: 'NULLABLE', description: 'OCR recognition confidence score' },
  { name: 'manual_correction', type: 'BOOLEAN', mode: 'NULLABLE', description: 'Whether plate required manual operator edit' },
  { name: 'operator_id', type: 'STRING', mode: 'NULLABLE', description: 'Identifier of operator on duty' }
];

/**
 * Compute irreversible cryptographic hash of phone number for cohort tracking without storing PII
 */
function hashPhoneNumber(phone) {
  if (!phone) return null;
  const digits = String(phone).replace(/[^0-9]/g, '').slice(-10);
  if (!digits || digits.length < 10) return null;
  return crypto.createHmac('sha256', PII_HASH_SALT).update(digits).digest('hex');
}

/**
 * Mask mobile number (e.g. +91 98•••• ••45)
 */
function maskPhone(phone) {
  if (!phone) return null;
  const cleaned = String(phone).replace(/[^0-9+]/g, '');
  if (cleaned.length < 10) return cleaned;
  const last2 = cleaned.slice(-2);
  const first2 = cleaned.slice(0, Math.max(2, cleaned.length - 8));
  return `${first2}•••• ••${last2}`;
}

/**
 * Mask email address (e.g. c••••r@gmail.com)
 */
function maskEmail(email) {
  if (!email || !email.includes('@')) return null;
  const [local, domain] = email.trim().toLowerCase().split('@');
  if (local.length <= 2) return `${local[0]}*@${domain}`;
  return `${local[0]}••••${local.slice(-1)}@${domain}`;
}

/**
 * Sanitize and format registration event for BigQuery compliance
 * Strips raw PII and formats timestamps and types.
 */
function sanitizeEventForBigQuery(rawPayload = {}) {
  const eventId = rawPayload.event_id || rawPayload.eventId || `EVT-${Date.now()}`;
  const registrationId = rawPayload.session_id || rawPayload.registration_id || rawPayload.sessionId || '';
  const plateNumber = (rawPayload.registration_number || rawPayload.plate_number || rawPayload.vehicle_plate || rawPayload.plate || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
  
  const rawPhone = rawPayload.driver_phone || rawPayload.driverPhone || rawPayload.phone || null;
  const rawEmail = rawPayload.driver_email || rawPayload.driverEmail || rawPayload.email || null;

  const entryTimestamp = rawPayload.entry_timestamp || rawPayload.entry_time || new Date().toISOString();
  const createdAt = rawPayload.created_at || rawPayload.timestamp || new Date().toISOString();

  return {
    event_id: eventId,
    registration_id: registrationId,
    plate_number: plateNumber,
    verification_status: rawPayload.verification_status || (rawPayload.vahan_verified ? 'VERIFIED' : 'UNVERIFIED'),
    parking_slot: rawPayload.parking_slot || rawPayload.parking_bay || rawPayload.slot_id || null,
    parking_zone: rawPayload.parking_zone || rawPayload.zone || null,
    vehicle_category: rawPayload.vehicle_category || rawPayload.category || '4W',
    evidence_uri: rawPayload.evidence_uri || rawPayload.evidence_object || null,
    entry_timestamp: new Date(entryTimestamp).toISOString(),
    created_at: new Date(createdAt).toISOString(),
    masked_driver_phone: rawPayload.masked_driver_phone || maskPhone(rawPhone),
    masked_driver_email: rawPayload.masked_driver_email || maskEmail(rawEmail),
    driver_phone_hash: rawPayload.driver_phone_hash || hashPhoneNumber(rawPhone),
    ocr_confidence: rawPayload.ocr_confidence !== undefined ? parseFloat(rawPayload.ocr_confidence) : 0.95,
    manual_correction: Boolean(rawPayload.manual_correction),
    operator_id: rawPayload.operator_id || 'ATTENDANT-01'
  };
}

/**
 * Stream a vehicle registration event directly into BigQuery
 * Uses BigQuery streaming inserts with insertId for automatic 1-minute deduplication.
 */
async function insertRegistrationEvent(eventPayload) {
  const row = sanitizeEventForBigQuery(eventPayload);
  const projectId = process.env.GCP_PROJECT_ID || 'epark-niyantran-2026';
  const datasetId = process.env.BIGQUERY_DATASET || DEFAULT_DATASET_ID;
  const tableId = process.env.BIGQUERY_TABLE || DEFAULT_TABLE_ID;

  // In test environment or when BigQuery is not explicitly enabled, return simulated success
  if (process.env.NODE_ENV === 'test' || process.env.ENABLE_BIGQUERY !== 'true' || !BigQueryClient) {
    return {
      success: true,
      mode: 'LOCAL_ANALYTICS_BUFFER',
      dataset: datasetId,
      table: tableId,
      eventId: row.event_id,
      deduplicationId: row.event_id,
      sanitizedRow: row
    };
  }

  try {
    const bigquery = new BigQueryClient({ projectId });
    const dataset = bigquery.dataset(datasetId);
    const table = dataset.table(tableId);

    // Stream insert with insertId for automatic at-least-once deduplication
    await table.insert([row], {
      raw: true,
      insertId: row.event_id
    });

    logger.info(`Streamed registration event [${row.event_id}] into BigQuery [${datasetId}.${tableId}]`);
    return {
      success: true,
      mode: 'BIGQUERY_STREAMED',
      dataset: datasetId,
      table: tableId,
      eventId: row.event_id,
      deduplicationId: row.event_id
    };
  } catch (err) {
    logger.warn(`BigQuery stream insert failed for event ${row.event_id}: ${err.message}`);
    return {
      success: false,
      mode: 'FAILED',
      error: err.message,
      eventId: row.event_id,
      sanitizedRow: row
    };
  }
}

/**
 * Generate standard BigQuery SQL DDL statements for dataset and table setup
 */
function getBigQueryDdlSql(projectId = 'epark-niyantran-2026') {
  const datasetId = process.env.BIGQUERY_DATASET || DEFAULT_DATASET_ID;
  const tableId = process.env.BIGQUERY_TABLE || DEFAULT_TABLE_ID;
  const location = process.env.GCP_REGION || DEFAULT_LOCATION;

  return `
-- 1. Create Analytics Dataset in asia-south1
CREATE SCHEMA IF NOT EXISTS \`${projectId}.${datasetId}\`
OPTIONS (
  location = '${location}',
  description = 'eParkNiyantran Smart Parking Operations & Audit Analytics'
);

-- 2. Create Partitioned & Clustered Registration Events Table
CREATE TABLE IF NOT EXISTS \`${projectId}.${datasetId}.${tableId}\` (
  event_id STRING NOT NULL OPTIONS(description='Unique outbox event identifier'),
  registration_id STRING NOT NULL OPTIONS(description='Parking session ticket identifier'),
  plate_number STRING NOT NULL OPTIONS(description='Standardized vehicle registration plate'),
  verification_status STRING OPTIONS(description='VAHAN registry verification status (VERIFIED/UNVERIFIED)'),
  parking_slot STRING OPTIONS(description='Assigned parking bay identifier'),
  parking_zone STRING OPTIONS(description='Parking zone (Zone A / Zone B)'),
  vehicle_category STRING OPTIONS(description='Vehicle classification (2W / 4W)'),
  evidence_uri STRING OPTIONS(description='Google Cloud Storage private evidence URI'),
  entry_timestamp TIMESTAMP NOT NULL OPTIONS(description='Vehicle entry timestamp'),
  created_at TIMESTAMP NOT NULL OPTIONS(description='Event creation timestamp'),
  masked_driver_phone STRING OPTIONS(description='Privacy-masked driver contact number'),
  masked_driver_email STRING OPTIONS(description='Privacy-masked driver email address'),
  driver_phone_hash STRING OPTIONS(description='Salted HMAC SHA-256 phone hash for recurring cohort tracking'),
  ocr_confidence FLOAT64 OPTIONS(description='OCR plate recognition confidence score (0.0 to 1.0)'),
  manual_correction BOOL OPTIONS(description='True if attendant performed manual correction on plate'),
  operator_id STRING OPTIONS(description='Identifier of operator on duty')
)
PARTITION BY DATE(entry_timestamp)
CLUSTER BY parking_zone, plate_number
OPTIONS (
  description = 'eParkNiyantran Vehicle Registration Analytics Event Stream'
);

-- 3. Deduplication Analytical View (Guarantees Exactly-Once Analytics)
CREATE OR REPLACE VIEW \`${projectId}.${datasetId}.v_registration_events_deduped\` AS
SELECT * EXCEPT(row_num)
FROM (
  SELECT *,
    ROW_NUMBER() OVER(
      PARTITION BY event_id 
      ORDER BY created_at DESC
    ) AS row_num
  FROM \`${projectId}.${datasetId}.${tableId}\`
)
WHERE row_num = 1;
`.trim();
}

/**
 * Health check diagnostics for BigQuery integration
 */
async function checkBigQueryHealth() {
  const isEnabled = process.env.ENABLE_BIGQUERY === 'true';
  const datasetId = process.env.BIGQUERY_DATASET || DEFAULT_DATASET_ID;
  const tableId = process.env.BIGQUERY_TABLE || DEFAULT_TABLE_ID;

  if (!isEnabled) {
    return {
      status: 'DISABLED_DEMO',
      message: 'BigQuery streaming disabled. Set ENABLE_BIGQUERY=true to stream events.',
      dataset: datasetId,
      table: tableId
    };
  }

  if (!BigQueryClient) {
    return {
      status: 'SDK_UNAVAILABLE',
      message: '@google-cloud/bigquery SDK not installed in runtime.',
      dataset: datasetId,
      table: tableId
    };
  }

  return {
    status: 'READY',
    dataset: datasetId,
    table: tableId,
    location: process.env.GCP_REGION || DEFAULT_LOCATION
  };
}

module.exports = {
  REGISTRATION_EVENTS_SCHEMA,
  sanitizeEventForBigQuery,
  insertRegistrationEvent,
  getBigQueryDdlSql,
  checkBigQueryHealth,
  hashPhoneNumber,
  maskPhone,
  maskEmail,
  DEFAULT_DATASET_ID,
  DEFAULT_TABLE_ID,
  DEFAULT_LOCATION
};
