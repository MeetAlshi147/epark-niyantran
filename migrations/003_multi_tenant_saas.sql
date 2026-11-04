-- ==============================================================================
-- eParkNiyantran: Migration 003 - Multi-Tenant SaaS Architecture,
-- Organization-Based Isolation, Consolidated Role Management & Subscription Engine
-- ==============================================================================

-- 1. Organizations (Core Tenant Isolation Entity)
CREATE TABLE IF NOT EXISTS organizations (
  id VARCHAR(60) PRIMARY KEY,
  name VARCHAR(150) NOT NULL,
  slug VARCHAR(80) UNIQUE NOT NULL,
  business_type VARCHAR(60) DEFAULT 'COMMERCIAL',
  owner_name VARCHAR(120),
  contact_email VARCHAR(120) NOT NULL,
  phone VARCHAR(30),
  address TEXT,
  status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE', -- ACTIVE, SUSPENDED, PENDING_APPROVAL
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 2. Subscription Plans
CREATE TABLE IF NOT EXISTS subscription_plans (
  id VARCHAR(60) PRIMARY KEY,
  name VARCHAR(80) NOT NULL,
  code VARCHAR(40) UNIQUE NOT NULL, -- STARTER, GROWTH, ENTERPRISE
  max_facilities INTEGER NOT NULL DEFAULT 1,
  max_bays INTEGER NOT NULL DEFAULT 50,
  max_attendants INTEGER NOT NULL DEFAULT 5,
  monthly_price_inr NUMERIC(10,2) DEFAULT 0,
  features_json TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 3. Tenant Subscriptions
CREATE TABLE IF NOT EXISTS subscriptions (
  id VARCHAR(60) PRIMARY KEY,
  organization_id VARCHAR(60) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  plan_id VARCHAR(60) NOT NULL REFERENCES subscription_plans(id),
  status VARCHAR(30) NOT NULL DEFAULT 'ACTIVE', -- ACTIVE, PAST_DUE, CANCELED
  facility_limit INTEGER NOT NULL DEFAULT 1,
  bay_limit INTEGER NOT NULL DEFAULT 50,
  attendant_limit INTEGER NOT NULL DEFAULT 5,
  current_period_start TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  current_period_end TIMESTAMPTZ NOT NULL DEFAULT NOW() + INTERVAL '1 year',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_sub_org UNIQUE (organization_id)
);

-- 4. Parking Facilities (Belongs to an Organization)
CREATE TABLE IF NOT EXISTS facilities (
  id VARCHAR(60) PRIMARY KEY,
  organization_id VARCHAR(60) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name VARCHAR(150) NOT NULL,
  code VARCHAR(40) NOT NULL,
  address TEXT,
  total_capacity INTEGER DEFAULT 0,
  is_active INTEGER DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_facility_org_code UNIQUE (organization_id, code)
);

-- 5. Facility Zones (Belongs to a Facility)
CREATE TABLE IF NOT EXISTS zones (
  id VARCHAR(60) PRIMARY KEY,
  facility_id VARCHAR(60) NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
  organization_id VARCHAR(60) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  name VARCHAR(100) NOT NULL,
  code VARCHAR(40) NOT NULL,
  category VARCHAR(20) DEFAULT 'MIXED', -- 2W, 4W, EV, MIXED
  is_active INTEGER DEFAULT 1,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_zone_fac_code UNIQUE (facility_id, code)
);

-- 6. Parking Bays (Belongs to a Zone & Facility)
CREATE TABLE IF NOT EXISTS parking_bays (
  id VARCHAR(60) PRIMARY KEY,
  bay_number VARCHAR(30) NOT NULL,
  zone_id VARCHAR(60) REFERENCES zones(id) ON DELETE SET NULL,
  facility_id VARCHAR(60) NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
  organization_id VARCHAR(60) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  category VARCHAR(10) NOT NULL, -- 2W, 4W, EV
  bay_type VARCHAR(30) DEFAULT 'STANDARD', -- STANDARD, EV, RESERVED, HANDICAP
  status VARCHAR(30) DEFAULT 'VACANT', -- VACANT, OCCUPIED, RESERVED, MAINTENANCE
  is_active INTEGER DEFAULT 1,
  is_archived INTEGER DEFAULT 0,
  hardware_esp32_id VARCHAR(60),
  sensor_status VARCHAR(30) DEFAULT 'ONLINE',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_bay_fac_number UNIQUE (facility_id, bay_number)
);

-- 7. Users (Scoped to Organization, except Platform Super Admin)
CREATE TABLE IF NOT EXISTS users (
  id VARCHAR(60) PRIMARY KEY,
  organization_id VARCHAR(60) REFERENCES organizations(id) ON DELETE CASCADE,
  email VARCHAR(120) UNIQUE NOT NULL,
  username VARCHAR(60) UNIQUE NOT NULL,
  password_hash VARCHAR(255) NOT NULL,
  full_name VARCHAR(120) NOT NULL,
  phone VARCHAR(30),
  role VARCHAR(40) NOT NULL, -- PLATFORM_SUPER_ADMIN, ORGANIZATION_ADMIN, ATTENDANT
  status VARCHAR(30) DEFAULT 'ACTIVE', -- ACTIVE, SUSPENDED, PENDING_INVITE
  failed_login_attempts INTEGER DEFAULT 0,
  locked_until TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  last_login_at TIMESTAMPTZ,
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 8. User Facility Assignments (Attendant/Supervisor Shifts & Gate assignments)
CREATE TABLE IF NOT EXISTS user_facility_assignments (
  id VARCHAR(60) PRIMARY KEY,
  user_id VARCHAR(60) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  facility_id VARCHAR(60) NOT NULL REFERENCES facilities(id) ON DELETE CASCADE,
  organization_id VARCHAR(60) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  gate_name VARCHAR(60) DEFAULT 'Gate 1 (Main Inbound)',
  shift_label VARCHAR(60) DEFAULT 'General Shift',
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  CONSTRAINT uq_user_fac_assignment UNIQUE (user_id, facility_id)
);

-- 9. Single-Use Invitations
CREATE TABLE IF NOT EXISTS invitations (
  id VARCHAR(60) PRIMARY KEY,
  organization_id VARCHAR(60) NOT NULL REFERENCES organizations(id) ON DELETE CASCADE,
  facility_id VARCHAR(60) REFERENCES facilities(id) ON DELETE SET NULL,
  email VARCHAR(120) NOT NULL,
  role VARCHAR(40) NOT NULL,
  token_hash VARCHAR(128) UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  status VARCHAR(30) DEFAULT 'PENDING', -- PENDING, ACCEPTED, EXPIRED, REVOKED
  created_by VARCHAR(60),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 10. Server-Side Authentication Sessions (Revocable)
CREATE TABLE IF NOT EXISTS auth_sessions (
  id VARCHAR(60) PRIMARY KEY,
  user_id VARCHAR(60) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash VARCHAR(128) UNIQUE NOT NULL,
  organization_id VARCHAR(60),
  role VARCHAR(40) NOT NULL,
  ip_address VARCHAR(60),
  user_agent TEXT,
  expires_at TIMESTAMPTZ NOT NULL,
  revoked_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 11. Cryptographic Single-Use Password Reset Tokens
CREATE TABLE IF NOT EXISTS password_reset_tokens (
  id VARCHAR(60) PRIMARY KEY,
  user_id VARCHAR(60) NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash VARCHAR(128) UNIQUE NOT NULL,
  expires_at TIMESTAMPTZ NOT NULL,
  used_at TIMESTAMPTZ,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 12. Public Customer Onboarding Enquiries
CREATE TABLE IF NOT EXISTS customer_onboarding_requests (
  id VARCHAR(60) PRIMARY KEY,
  business_name VARCHAR(150) NOT NULL,
  business_type VARCHAR(60) DEFAULT 'COMMERCIAL',
  owner_name VARCHAR(120) NOT NULL,
  contact_email VARCHAR(120) NOT NULL,
  phone VARCHAR(30) NOT NULL,
  business_address TEXT,
  requirements_json TEXT,
  plan_code VARCHAR(40) DEFAULT 'GROWTH',
  status VARCHAR(30) DEFAULT 'PENDING', -- PENDING, APPROVED, REJECTED
  approved_organization_id VARCHAR(60),
  notes TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 12b. SaaS Governance & Platform Audit Logs
CREATE TABLE IF NOT EXISTS audit_logs (
  id VARCHAR(60) PRIMARY KEY,
  organization_id VARCHAR(60),
  actor_id VARCHAR(60),
  actor_username VARCHAR(100),
  action VARCHAR(100) NOT NULL,
  ip_address VARCHAR(45),
  details_json TEXT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- 13. Add Organization & Facility Scoping to Existing Operational Tables
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS organization_id VARCHAR(60) REFERENCES organizations(id);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS facility_id VARCHAR(60) REFERENCES facilities(id);
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS bay_id VARCHAR(60);

ALTER TABLE evidence ADD COLUMN IF NOT EXISTS organization_id VARCHAR(60) REFERENCES organizations(id);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS organization_id VARCHAR(60) REFERENCES organizations(id);
ALTER TABLE payments ADD COLUMN IF NOT EXISTS facility_id VARCHAR(60) REFERENCES facilities(id);

ALTER TABLE tariff_configs ADD COLUMN IF NOT EXISTS organization_id VARCHAR(60) REFERENCES organizations(id);
ALTER TABLE tariff_configs ADD COLUMN IF NOT EXISTS facility_id VARCHAR(60) REFERENCES facilities(id);

ALTER TABLE notifications ADD COLUMN IF NOT EXISTS organization_id VARCHAR(60) REFERENCES organizations(id);
ALTER TABLE outbox_events ADD COLUMN IF NOT EXISTS organization_id VARCHAR(60) REFERENCES organizations(id);

ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS organization_id VARCHAR(60);
ALTER TABLE audit_events ADD COLUMN IF NOT EXISTS actor_role VARCHAR(40);

-- 14. Performance & Tenant Isolation Indexes
CREATE INDEX IF NOT EXISTS idx_org_status ON organizations(status);
CREATE INDEX IF NOT EXISTS idx_facilities_org ON facilities(organization_id);
CREATE INDEX IF NOT EXISTS idx_zones_facility ON zones(facility_id);
CREATE INDEX IF NOT EXISTS idx_bays_facility ON parking_bays(facility_id, is_active, is_archived);
CREATE INDEX IF NOT EXISTS idx_bays_org ON parking_bays(organization_id);
CREATE INDEX IF NOT EXISTS idx_users_org ON users(organization_id);
CREATE INDEX IF NOT EXISTS idx_users_role ON users(role);
CREATE INDEX IF NOT EXISTS idx_invitations_token ON invitations(token_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_token ON auth_sessions(token_hash);
CREATE INDEX IF NOT EXISTS idx_sessions_org ON sessions(organization_id, status);
CREATE INDEX IF NOT EXISTS idx_payments_org ON payments(organization_id);

-- 15. Seed Subscription Plans (Idempotent)
INSERT INTO subscription_plans (id, name, code, max_facilities, max_bays, max_attendants, monthly_price_inr, features_json)
VALUES 
  ('plan_starter', 'Starter Fleet', 'STARTER', 1, 30, 3, 4999.00, '{"hsrp_ocr":true,"upi_qr":true,"analytics":false,"custom_tariffs":false}'),
  ('plan_growth', 'Growth Commercial', 'GROWTH', 5, 200, 20, 14999.00, '{"hsrp_ocr":true,"upi_qr":true,"analytics":true,"custom_tariffs":true}'),
  ('plan_enterprise', 'Enterprise Municipal', 'ENTERPRISE', 50, 5000, 200, 49999.00, '{"hsrp_ocr":true,"upi_qr":true,"analytics":true,"custom_tariffs":true,"multi_zone":true,"dedicated_support":true}')
ON CONFLICT (id) DO NOTHING;

-- 16. Seed Default Primary Organization (Zero Downtime Adoption)
INSERT INTO organizations (id, name, slug, business_type, owner_name, contact_email, phone, address, status)
VALUES (
  'org_default_campus',
  'Campus Parking Authority',
  'campus-parking',
  'EDUCATIONAL_CAMPUS',
  'Campus Administration',
  'admin@campusparking.in',
  '+91 9800000000',
  'Gate 1 Administrative Block, Campus Complex',
  'ACTIVE'
) ON CONFLICT (id) DO NOTHING;

-- Seed Default Subscription for Primary Organization
INSERT INTO subscriptions (id, organization_id, plan_id, status, facility_limit, bay_limit, attendant_limit)
VALUES (
  'sub_default_campus',
  'org_default_campus',
  'plan_enterprise',
  'ACTIVE',
  50,
  5000,
  200
) ON CONFLICT (id) DO NOTHING;

-- Seed Default Facility
INSERT INTO facilities (id, organization_id, name, code, address, total_capacity, is_active)
VALUES (
  'fac_default_gate1',
  'org_default_campus',
  'Main Campus Facility - Gate 1',
  'CAMPUS-FAC-01',
  'Gate 1 Inbound, Dual-Zone Parking Area',
  28,
  1
) ON CONFLICT (id) DO NOTHING;

-- Seed Default Zones
INSERT INTO zones (id, facility_id, organization_id, name, code, category, is_active)
VALUES 
  ('zone_default_2w', 'fac_default_gate1', 'org_default_campus', 'Zone A (Two-Wheelers)', 'ZONE-A', '2W', 1),
  ('zone_default_4w', 'fac_default_gate1', 'org_default_campus', 'Zone B (Four-Wheelers)', 'ZONE-B', '4W', 1)
ON CONFLICT (id) DO NOTHING;

-- Adopt Existing 28 Slots into Parking Bays
INSERT INTO parking_bays (id, bay_number, zone_id, facility_id, organization_id, category, bay_type, status, is_active, is_archived, hardware_esp32_id, sensor_status)
SELECT 
  s.slot_id AS id,
  s.slot_id AS bay_number,
  CASE WHEN s.category = '2W' THEN 'zone_default_2w' ELSE 'zone_default_4w' END AS zone_id,
  'fac_default_gate1' AS facility_id,
  'org_default_campus' AS organization_id,
  s.category,
  'STANDARD' AS bay_type,
  CASE WHEN s.is_occupied = 1 THEN 'OCCUPIED' ELSE 'VACANT' END AS status,
  1 AS is_active,
  0 AS is_archived,
  s.hardware_esp32_id,
  s.sensor_status
FROM slots s
ON CONFLICT (id) DO NOTHING;

-- Backfill Existing Records with Default Tenant Context
UPDATE sessions SET organization_id = 'org_default_campus', facility_id = 'fac_default_gate1', bay_id = slot_id WHERE organization_id IS NULL;
UPDATE evidence SET organization_id = 'org_default_campus' WHERE organization_id IS NULL;
UPDATE payments SET organization_id = 'org_default_campus', facility_id = 'fac_default_gate1' WHERE organization_id IS NULL;
UPDATE tariff_configs SET organization_id = 'org_default_campus', facility_id = 'fac_default_gate1' WHERE organization_id IS NULL;
UPDATE notifications SET organization_id = 'org_default_campus' WHERE organization_id IS NULL;
UPDATE outbox_events SET organization_id = 'org_default_campus' WHERE organization_id IS NULL;
UPDATE audit_events SET organization_id = 'org_default_campus' WHERE organization_id IS NULL;

-- Seed Default Platform Super Admin (superadmin / SuperAdmin2026!)
INSERT INTO users (id, organization_id, email, username, password_hash, full_name, phone, role, status)
VALUES (
  'usr_platform_super_admin',
  NULL,
  'superadmin@eparkniyantran.in',
  'superadmin',
  'scrypt$N=16384,r=8,p=1$f4212b022f540e48fb7e918cb8fa575e$bf2bf3d9bbf567040cba34b5131c52ea790aa4c21af61e8735470e988ec5bf5d95439e29954b15e9952a8b0dae3692057f40f2c1d0fd242129cdf0b6042cd732',
  'Platform Super Administrator',
  '+91 9999999999',
  'PLATFORM_SUPER_ADMIN',
  'ACTIVE'
) ON CONFLICT (id) DO NOTHING;

-- Seed Default Organization Admin (campus_admin / CampusAdmin2026!)
INSERT INTO users (id, organization_id, email, username, password_hash, full_name, phone, role, status)
VALUES (
  'usr_campus_admin',
  'org_default_campus',
  'admin@campusparking.in',
  'campus_admin',
  'scrypt$N=16384,r=8,p=1$6692c4c08be18e2a2aae5fdfcb99e9f6$895dedde2d487acae532ada7aa1b6ae3e6e134d5edb0f454c2dafdcd84b7aa16ed09f8b77640a1790b14e3ff88469317aa675e0110c04ebc8dc05e85d941a0ca',
  'Campus Operations Administrator',
  '+91 9800000001',
  'ORGANIZATION_ADMIN',
  'ACTIVE'
) ON CONFLICT (id) DO NOTHING;

-- Seed Default Gate Attendant (OP-ATTENDANT-01 / Attendant2026!)
INSERT INTO users (id, organization_id, email, username, password_hash, full_name, phone, role, status)
VALUES (
  'usr_attendant_01',
  'org_default_campus',
  'attendant@campusparking.in',
  'OP-ATTENDANT-01',
  'scrypt$N=16384,r=8,p=1$994ffdb2d6cda29fe6c9af9005775038$6f3dd12920ff6633bf128aab92f7a9c590b1ce3dde1ae3d050335f341bfa3303b6d43ef43d175b173052b1fd2f82ed9ddd63ae13fc78eef5db8149dcc73d9281',
  'Gate 1 Duty Attendant',
  '+91 9800000002',
  'ATTENDANT',
  'ACTIVE'
) ON CONFLICT (id) DO NOTHING;

-- Seed Facility Assignments
INSERT INTO user_facility_assignments (id, user_id, facility_id, organization_id, gate_name, shift_label)
VALUES 
  ('ufa_attendant_01', 'usr_attendant_01', 'fac_default_gate1', 'org_default_campus', 'Gate 1 (Main Inbound)', 'Morning Shift (08:00 - 16:00)'),
  ('ufa_campus_admin', 'usr_campus_admin', 'fac_default_gate1', 'org_default_campus', 'All Gates', 'General Management')
ON CONFLICT (id) DO NOTHING;

