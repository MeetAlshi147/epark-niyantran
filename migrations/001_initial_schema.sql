-- ==============================================================================
-- eParkNiyantran: Migration 001 - Initial PostgreSQL Schema
-- Compatible with PostgreSQL 14+ / Cloud SQL for PostgreSQL
-- ==============================================================================

-- 1. Vehicles Registry
CREATE TABLE IF NOT EXISTS vehicles (
  plate VARCHAR(20) PRIMARY KEY,
  category VARCHAR(10) NOT NULL,
  owner_name VARCHAR(120),
  phone VARCHAR(30),
  make_model VARCHAR(120),
  color VARCHAR(50),
  rc_status VARCHAR(30) DEFAULT 'ACTIVE',
  is_banned INTEGER DEFAULT 0,
  ban_until TIMESTAMPTZ,
  has_pending_fine INTEGER DEFAULT 0,
  pending_fine_amount NUMERIC(10,2) DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Parking Slots & IoT Hardware State
CREATE TABLE IF NOT EXISTS slots (
  slot_id VARCHAR(20) PRIMARY KEY,
  category VARCHAR(10) NOT NULL,
  zone VARCHAR(60) NOT NULL,
  is_occupied INTEGER DEFAULT 0,
  current_session_id VARCHAR(60),
  sensor_status VARCHAR(30) DEFAULT 'ONLINE',
  hardware_esp32_id VARCHAR(60)
);

-- 3. Parking Sessions
CREATE TABLE IF NOT EXISTS sessions (
  session_id VARCHAR(60) PRIMARY KEY,
  vehicle_plate VARCHAR(20) NOT NULL REFERENCES vehicles(plate),
  slot_id VARCHAR(20) NOT NULL REFERENCES slots(slot_id),
  category VARCHAR(10) NOT NULL,
  entry_time TIMESTAMPTZ NOT NULL,
  exit_time TIMESTAMPTZ,
  status VARCHAR(30) NOT NULL,
  tariff_version VARCHAR(30) NOT NULL,
  duration_seconds INTEGER DEFAULT 0,
  tier_label VARCHAR(60),
  basic_amount NUMERIC(10,2) DEFAULT 0,
  fine_amount NUMERIC(10,2) DEFAULT 0,
  total_amount NUMERIC(10,2) DEFAULT 0,
  agency_share NUMERIC(10,2) DEFAULT 0,
  facility_share NUMERIC(10,2) DEFAULT 0,
  operator_entry_id VARCHAR(60) NOT NULL,
  operator_exit_id VARCHAR(60),
  five_min_reminder_sent INTEGER DEFAULT 0,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 4. Evidence (License Plate Photos & OCR Confidence)
CREATE TABLE IF NOT EXISTS evidence (
  evidence_id VARCHAR(60) PRIMARY KEY,
  session_id VARCHAR(60) NOT NULL REFERENCES sessions(session_id),
  capture_type VARCHAR(30) NOT NULL,
  image_data TEXT,
  ocr_raw VARCHAR(30),
  ocr_confidence NUMERIC(5,4),
  manual_correction INTEGER DEFAULT 0,
  corrected_by_operator_id VARCHAR(60),
  notes TEXT,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 5. Payments & Razorpay Reconciliation
CREATE TABLE IF NOT EXISTS payments (
  payment_id VARCHAR(60) PRIMARY KEY,
  session_id VARCHAR(60) NOT NULL REFERENCES sessions(session_id),
  vehicle_plate VARCHAR(20) NOT NULL,
  provider_ref VARCHAR(100),
  amount NUMERIC(10,2) NOT NULL,
  status VARCHAR(30) NOT NULL,
  method VARCHAR(50) NOT NULL,
  confirmation_timestamp TIMESTAMPTZ,
  reconciliation_status VARCHAR(30) DEFAULT 'VERIFIED',
  signature_hash VARCHAR(120)
);

-- 6. Notifications & SMS Outbox
CREATE TABLE IF NOT EXISTS notifications (
  notification_id VARCHAR(60) PRIMARY KEY,
  session_id VARCHAR(60),
  recipient_phone VARCHAR(30) NOT NULL,
  message_type VARCHAR(40) NOT NULL,
  message_body TEXT NOT NULL,
  dlt_template_id VARCHAR(60),
  status VARCHAR(30) NOT NULL,
  scheduled_time TIMESTAMPTZ NOT NULL,
  sent_time TIMESTAMPTZ,
  retry_count INTEGER DEFAULT 0,
  failure_reason TEXT
);

-- 7. Audit Trail Events
CREATE TABLE IF NOT EXISTS audit_events (
  audit_id VARCHAR(60) PRIMARY KEY,
  entity_type VARCHAR(40) NOT NULL,
  entity_id VARCHAR(60) NOT NULL,
  action VARCHAR(60) NOT NULL,
  operator_id VARCHAR(60) NOT NULL,
  old_value TEXT,
  new_value TEXT,
  reason TEXT,
  timestamp TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. Tariff and Gateway Configurations
CREATE TABLE IF NOT EXISTS tariff_configs (
  config_key VARCHAR(60) PRIMARY KEY,
  config_value TEXT NOT NULL,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- Indexes for Query Performance & High Concurrency
CREATE INDEX IF NOT EXISTS idx_sessions_vehicle ON sessions(vehicle_plate);
CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status);
CREATE INDEX IF NOT EXISTS idx_slots_occupied ON slots(is_occupied, category);
CREATE INDEX IF NOT EXISTS idx_audit_timestamp ON audit_events(timestamp DESC);
CREATE INDEX IF NOT EXISTS idx_notifications_status ON notifications(status, scheduled_time);
