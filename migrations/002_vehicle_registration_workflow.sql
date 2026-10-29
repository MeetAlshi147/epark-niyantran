-- ==============================================================================
-- eParkNiyantran: Migration 002 - Vehicle Registration, Driver Contacts,
-- Cloud Storage Evidence, Pub/Sub Outbox & Multi-Channel Notifications
-- ==============================================================================

-- 1. Driver Contacts Table (Separated from vehicle data for privacy and access control)
CREATE TABLE IF NOT EXISTS driver_contacts (
  contact_id VARCHAR(60) PRIMARY KEY,
  phone VARCHAR(30) NOT NULL,
  email VARCHAR(120),
  mobile_verified INTEGER DEFAULT 0,
  email_verified INTEGER DEFAULT 0,
  mobile_verified_at TIMESTAMPTZ,
  email_verified_at TIMESTAMPTZ,
  consent_timestamp TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Secure OTP Verification Store (Hashed OTPs, rate-limiting, and expiry tracking)
CREATE TABLE IF NOT EXISTS otp_verifications (
  otp_id VARCHAR(60) PRIMARY KEY,
  destination VARCHAR(120) NOT NULL,
  otp_type VARCHAR(20) NOT NULL,
  otp_hash VARCHAR(128) NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  attempts_count INTEGER DEFAULT 0,
  max_attempts INTEGER DEFAULT 5,
  verified INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_sent_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Transactional Outbox for Google Cloud Pub/Sub Events
CREATE TABLE IF NOT EXISTS outbox_events (
  event_id VARCHAR(60) PRIMARY KEY,
  event_type VARCHAR(60) NOT NULL,
  aggregate_type VARCHAR(40) NOT NULL,
  aggregate_id VARCHAR(60) NOT NULL,
  payload TEXT NOT NULL,
  status VARCHAR(30) NOT NULL DEFAULT 'PENDING',
  retry_count INTEGER DEFAULT 0,
  last_error TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  published_at TIMESTAMPTZ
);

-- 4. Add additional metadata columns to vehicles if they do not exist
ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS vehicle_class VARCHAR(60);
ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS fuel_type VARCHAR(30);
ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS registration_state VARCHAR(60);
ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS verification_provider VARCHAR(60);
ALTER TABLE vehicles ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

-- 5. Add driver contact reference & slot metadata to sessions
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS contact_id VARCHAR(60) REFERENCES driver_contacts(contact_id);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS parking_zone VARCHAR(60);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS parking_bay VARCHAR(20);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS verification_status VARCHAR(40) DEFAULT 'UNVERIFIED';

-- 6. Add Google Cloud Storage evidence references
ALTER TABLE evidence ADD COLUMN IF NOT EXISTS gcs_bucket VARCHAR(120);
ALTER TABLE evidence ADD COLUMN IF NOT EXISTS gcs_object_path VARCHAR(255);
ALTER TABLE evidence ADD COLUMN IF NOT EXISTS gcs_upload_status VARCHAR(30) DEFAULT 'PENDING';
ALTER TABLE evidence ADD COLUMN IF NOT EXISTS cropped_image_path VARCHAR(255);

-- 7. Add multi-channel (SMS & Email) columns to notifications
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS channel VARCHAR(20) DEFAULT 'SMS';
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS recipient_email VARCHAR(120);
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS email_subject VARCHAR(200);
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS provider_message_id VARCHAR(100);
ALTER TABLE notifications ADD COLUMN IF NOT EXISTS updated_at TIMESTAMPTZ DEFAULT NOW();

-- Indexes for Query Performance
CREATE INDEX IF NOT EXISTS idx_contacts_phone ON driver_contacts(phone);
CREATE INDEX IF NOT EXISTS idx_contacts_email ON driver_contacts(email);
CREATE INDEX IF NOT EXISTS idx_otp_destination ON otp_verifications(destination, otp_type);
CREATE INDEX IF NOT EXISTS idx_outbox_status ON outbox_events(status, created_at);
CREATE INDEX IF NOT EXISTS idx_sessions_contact ON sessions(contact_id);
