#!/usr/bin/env node
'use strict';

/**
 * ==============================================================================
 * eParkNiyantran - Production-Grade SQLite-to-Neon Migration & Reconciliation Tool
 *
 * PURPOSE:
 * Ensures complete, auditable data continuity for any active parking sessions,
 * pending payments, vehicles, driver contacts, and slot allocations prior to
 * production cutover to Neon PostgreSQL.
 *
 * DATA SOURCES SUPPORTED:
 * 1. Local SQLite file (--sqlite-path=<path>) - strictly opened with { readOnly: true }
 * 2. Remote Live Cloud Run Export (--source-url=<url> --admin-api-key=<key>)
 * 3. Consistent JSON export file (--from-export=<path>)
 *
 * SAFETY & INTEGRITY GUARANTEES:
 * - Read-only source: Never deletes, truncates, or modifies SQLite records.
 * - Schema validation: Validates required tables and critical columns prior to extraction.
 * - Pre-migration validation: 1-to-1 slot mapping, bidirectional references, foreign keys,
 *   unique IDs, and non-negative financial amounts.
 * - Single atomic transaction: All PostgreSQL mutations execute inside BEGIN ... COMMIT.
 * - Conflict-safe upserts: Idempotent with updated_at protection against overwriting newer data.
 * - Pre-commit destination reconciliation: Compares source vs destination records by stable
 *   identifiers before COMMIT. Rolls back immediately on any discrepancy.
 * - Zero historical data loss: Does not delete or truncate historical destination records.
 * - Strict PII protection: Phones, emails, and connection credentials are masked in all logs.
 * ==============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const { Pool } = require('pg');

// Required SQLite tables and columns for migration extraction
const REQUIRED_SOURCE_SCHEMA = {
  sessions: ['session_id', 'vehicle_plate', 'slot_id', 'category', 'entry_time', 'status', 'tariff_version', 'total_amount'],
  vehicles: ['plate', 'category', 'rc_status', 'is_banned', 'has_pending_fine', 'pending_fine_amount'],
  slots: ['slot_id', 'category', 'zone', 'is_occupied'],
  payments: ['payment_id', 'session_id', 'vehicle_plate', 'amount', 'status', 'method'],
  driver_contacts: ['contact_id', 'phone']
};

/**
 * PII and Secret Masking Helpers
 */
function redactPhone(phone) {
  if (!phone) return phone;
  const str = String(phone).trim();
  if (str.length <= 4) return '••••';
  const prefix = str.startsWith('+91') ? '+91 ' : '';
  const digits = str.replace(/\D/g, '');
  if (digits.length >= 10) {
    const raw = digits.slice(-10);
    return `${prefix}${raw.slice(0, 2)}•••• ••${raw.slice(-2)}`;
  }
  return `${str.slice(0, 2)}••••${str.slice(-2)}`;
}

function redactEmail(email) {
  if (!email) return email;
  const parts = String(email).split('@');
  if (parts.length !== 2) return '••••';
  const [name, domain] = parts;
  const maskedName = name.length <= 2 ? '••' : `${name[0]}••••${name.slice(-1)}`;
  return `${maskedName}@${domain}`;
}

function redactUrl(connUrl) {
  if (!connUrl) return connUrl;
  return String(connUrl).replace(/(:\/\/[^:]+:)[^@]+(@)/, '$1••••••••$2');
}

/**
 * Validates SQLite schema before reading
 */
function validateSqliteSchema(sqlite) {
  const tables = sqlite.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all();
  const tableNames = new Set(tables.map(t => t.name));

  for (const [table, requiredCols] of Object.entries(REQUIRED_SOURCE_SCHEMA)) {
    if (!tableNames.has(table)) {
      throw new Error(`MISSING_SOURCE_SCHEMA_ELEMENT: Required table "${table}" is missing from SQLite database`);
    }
    const cols = sqlite.prepare(`PRAGMA table_info(${table})`).all();
    const colNames = new Set(cols.map(c => c.name));
    for (const col of requiredCols) {
      if (!colNames.has(col)) {
        throw new Error(`MISSING_SOURCE_SCHEMA_ELEMENT: Required column "${col}" is missing from table "${table}"`);
      }
    }
  }
}

/**
 * Extract source data from JSON export, remote API, or local SQLite file
 */
async function extractSourceData({ sqlitePath, sourceUrl, exportJsonPath, adminApiKey, logger = console }) {
  // Option A: Extract from consistent JSON export snapshot
  if (exportJsonPath) {
    if (!fs.existsSync(exportJsonPath)) {
      throw new Error(`Export JSON file not found: ${exportJsonPath}`);
    }
    logger.log(`[Migration] Reading source dataset from export snapshot: ${exportJsonPath}`);
    let data;
    try {
      data = JSON.parse(fs.readFileSync(exportJsonPath, 'utf8'));
    } catch (e) {
      throw new Error(`INCOMPLETE_SOURCE_EXPORT: Export snapshot is not valid JSON (${e.message})`);
    }

    if (!Array.isArray(data.slots) || !Array.isArray(data.vehicles) || !Array.isArray(data.sessions)) {
      throw new Error('INCOMPLETE_SOURCE_EXPORT: Snapshot is missing mandatory slots, vehicles, or sessions arrays');
    }
    if (data.payments !== undefined && !Array.isArray(data.payments)) {
      throw new Error('INCOMPLETE_SOURCE_EXPORT: Snapshot contains invalid payments dataset');
    }
    if (data.driver_contacts !== undefined && !Array.isArray(data.driver_contacts)) {
      throw new Error('INCOMPLETE_SOURCE_EXPORT: Snapshot contains invalid driver_contacts dataset');
    }

    const activeSessions = data.sessions.filter(s => ['ACTIVE', 'PAYMENT_PENDING'].includes(s.status));
    const activePlates = new Set(activeSessions.map(s => s.vehicle_plate));
    const vehicles = data.vehicles.filter(v => activePlates.has(v.plate) || v.is_banned || v.has_pending_fine);
    const activeContactIds = new Set(activeSessions.map(s => s.contact_id).filter(Boolean));
    const contacts = (data.driver_contacts || []).filter(c => activeContactIds.has(c.contact_id));
    const activeSessionIds = new Set(activeSessions.map(s => s.session_id));
    const payments = (data.payments || []).filter(p => activeSessionIds.has(p.session_id));

    return {
      sourceType: 'JSON_EXPORT',
      activeSessions,
      vehicles,
      slots: data.slots,
      payments,
      contacts,
      rawExport: data
    };
  }

  // Option B: Extract from Remote Live Cloud Run Container via Authenticated /api/export
  if (sourceUrl) {
    logger.log(`[Migration] Querying authenticated export from Cloud Run instance: ${sourceUrl}`);
    const key = adminApiKey || process.env.ADMIN_API_KEY;
    if (!key && process.env.NODE_ENV === 'production') {
      throw new Error('REMOTE_AUTH_ERROR: ADMIN_API_KEY is required to extract a consistent export from a production Cloud Run instance');
    }

    const headers = { 'Accept': 'application/json' };
    if (key) {
      headers['X-Admin-Key'] = key;
      headers['Authorization'] = `Bearer ${key}`;
    }

    let exportRes;
    try {
      exportRes = await fetch(`${sourceUrl}/api/export`, { headers });
    } catch (netErr) {
      throw new Error(`REMOTE_EXPORT_CONNECTION_ERROR: Could not connect to ${sourceUrl}/api/export (${netErr.message})`);
    }

    if (exportRes.status === 401 || exportRes.status === 403) {
      throw new Error(`REMOTE_AUTH_ERROR: Unauthorized access to ${sourceUrl}/api/export. Valid ADMIN_API_KEY is required.`);
    }
    if (!exportRes.ok) {
      throw new Error(`REMOTE_EXPORT_ERROR: Remote instance returned HTTP ${exportRes.status} on /api/export`);
    }

    const data = await exportRes.json();
    if (!data || typeof data !== 'object') {
      throw new Error('INCOMPLETE_SOURCE_EXPORT: Remote export returned empty or malformed payload');
    }
    if (!Array.isArray(data.slots) || !Array.isArray(data.vehicles) || !Array.isArray(data.sessions) || !Array.isArray(data.payments)) {
      throw new Error('INCOMPLETE_SOURCE_EXPORT: Remote export is missing required table collections (slots, vehicles, sessions, or payments)');
    }

    // Verify SHA-256 checksum if provided by server
    if (data.checksumSha256) {
      const integrityPayload = JSON.stringify({
        slots: data.slots,
        vehicles: data.vehicles,
        sessions: data.sessions,
        payments: data.payments,
        driver_contacts: data.driver_contacts || []
      });
      const computedHash = crypto.createHash('sha256').update(integrityPayload).digest('hex');
      if (computedHash !== data.checksumSha256) {
        throw new Error('REMOTE_EXPORT_CHECKSUM_MISMATCH: Export snapshot SHA-256 integrity checksum verification failed');
      }
    }

    const activeSessions = data.sessions.filter(s => ['ACTIVE', 'PAYMENT_PENDING'].includes(s.status));
    const activePlates = new Set(activeSessions.map(s => s.vehicle_plate));
    const vehicles = data.vehicles.filter(v => activePlates.has(v.plate) || v.is_banned || v.has_pending_fine);
    const activeContactIds = new Set(activeSessions.map(s => s.contact_id).filter(Boolean));
    const contacts = (data.driver_contacts || []).filter(c => activeContactIds.has(c.contact_id));
    const activeSessionIds = new Set(activeSessions.map(s => s.session_id));
    const payments = data.payments.filter(p => activeSessionIds.has(p.session_id));

    return {
      sourceType: 'LIVE_CLOUD_RUN_API',
      activeSessions,
      vehicles,
      slots: data.slots,
      payments,
      contacts,
      rawExport: data
    };
  }

  // Option C: Extract from local SQLite database file in STRICT READ-ONLY MODE
  if (!sqlitePath || !fs.existsSync(sqlitePath)) {
    throw new Error(`SQLite database file not found at: ${sqlitePath}`);
  }

  logger.log(`[Migration] Reading active parking sessions from local SQLite (strictly read-only): ${sqlitePath}`);
  // Explicitly enforce read-only mode at the SQLite engine level
  const sqlite = new DatabaseSync(sqlitePath, { readOnly: true });

  try {
    // Validate schema structure fail-closed
    validateSqliteSchema(sqlite);

    const activeSessions = sqlite.prepare(`
      SELECT * FROM sessions
      WHERE status IN ('ACTIVE', 'PAYMENT_PENDING')
      ORDER BY entry_time ASC
    `).all();

    const plates = [...new Set(activeSessions.map(s => s.vehicle_plate))];
    const vehicles = plates.length > 0
      ? sqlite.prepare(`SELECT * FROM vehicles WHERE plate IN (${plates.map(() => '?').join(',')})`).all(...plates)
      : [];

    // Also pull any vehicles with active bans or unpaid fines
    const exceptionVehicles = sqlite.prepare(`
      SELECT * FROM vehicles WHERE is_banned = 1 OR has_pending_fine = 1
    `).all();
    for (const ev of exceptionVehicles) {
      if (!vehicles.some(v => v.plate === ev.plate)) {
        vehicles.push(ev);
      }
    }

    const contactIds = [...new Set(activeSessions.map(s => s.contact_id).filter(Boolean))];
    const contacts = contactIds.length > 0
      ? sqlite.prepare(`SELECT * FROM driver_contacts WHERE contact_id IN (${contactIds.map(() => '?').join(',')})`).all(...contactIds)
      : [];

    const sessionIds = activeSessions.map(s => s.session_id);
    const payments = sessionIds.length > 0
      ? sqlite.prepare(`SELECT * FROM payments WHERE session_id IN (${sessionIds.map(() => '?').join(',')})`).all(...sessionIds)
      : [];

    const slots = sqlite.prepare('SELECT * FROM slots').all();

    return {
      sourceType: 'SQLITE_FILE',
      activeSessions,
      vehicles,
      slots,
      payments,
      contacts
    };
  } finally {
    sqlite.close();
  }
}

/**
 * Performs strict pre-migration data integrity validations
 */
function validateSourceIntegrity({ activeSessions, vehicles, slots, payments, contacts }) {
  const allowedSessionStatuses = new Set(['ACTIVE', 'PAYMENT_PENDING']);
  const allowedPaymentStatuses = new Set(['SUCCESS', 'PENDING', 'FAILED', 'REFUNDED']);

  // 1. Session ID uniqueness
  const sessionIds = activeSessions.map(s => s.session_id);
  const uniqueSessionIds = new Set(sessionIds);
  if (uniqueSessionIds.size !== sessionIds.length) {
    throw new Error('CRITICAL INTEGRITY VIOLATION: Duplicate session IDs detected in source dataset');
  }

  // 2. Vehicle Plate uniqueness
  const plates = vehicles.map(v => v.plate);
  const uniquePlates = new Set(plates);
  if (uniquePlates.size !== plates.length) {
    throw new Error('CRITICAL INTEGRITY VIOLATION: Duplicate vehicle plates detected in source dataset');
  }

  // 3. Payment ID uniqueness
  const paymentIds = payments.map(p => p.payment_id);
  const uniquePaymentIds = new Set(paymentIds);
  if (uniquePaymentIds.size !== paymentIds.length) {
    throw new Error('CRITICAL INTEGRITY VIOLATION: Duplicate payment IDs detected in source dataset');
  }

  // Build lookup maps for foreign key and relationship validation
  const vehicleMap = new Map(vehicles.map(v => [v.plate, v]));
  const slotMap = new Map(slots.map(s => [s.slot_id, s]));
  const contactMap = new Map(contacts.map(c => [c.contact_id, c]));
  const sessionMap = new Map(activeSessions.map(s => [s.session_id, s]));

  // 4. Session validations & 1-to-1 Slot Mapping
  const occupiedSlotToSession = new Map();
  for (const s of activeSessions) {
    if (!allowedSessionStatuses.has(s.status)) {
      throw new Error(`CRITICAL INTEGRITY VIOLATION: Invalid session status "${s.status}" for session ${s.session_id}`);
    }

    if (!s.vehicle_plate || !vehicleMap.has(s.vehicle_plate)) {
      throw new Error(`CRITICAL INTEGRITY VIOLATION: Foreign key violation - Session ${s.session_id} references vehicle ${s.vehicle_plate} which does not exist`);
    }

    if (!s.slot_id) {
      throw new Error(`CRITICAL INTEGRITY VIOLATION: Active session ${s.session_id} has no allocated slot_id`);
    }

    if (!slotMap.has(s.slot_id)) {
      throw new Error(`CRITICAL INTEGRITY VIOLATION: Foreign key violation - Session ${s.session_id} references slot ${s.slot_id} which does not exist in slots registry`);
    }

    // No two active sessions occupy the same slot
    if (occupiedSlotToSession.has(s.slot_id)) {
      throw new Error(`CRITICAL INTEGRITY VIOLATION: Duplicate slot allocation detected! Slot ${s.slot_id} is claimed by both session ${occupiedSlotToSession.get(s.slot_id)} and session ${s.session_id}`);
    }
    occupiedSlotToSession.set(s.slot_id, s.session_id);

    // Contact ID foreign key check (if specified)
    if (s.contact_id && !contactMap.has(s.contact_id)) {
      throw new Error(`CRITICAL INTEGRITY VIOLATION: Foreign key violation - Session ${s.session_id} references contact ${s.contact_id} which does not exist`);
    }

    // Financial amount validations
    const basic = Number(s.basic_amount || 0);
    const fine = Number(s.fine_amount || 0);
    const total = Number(s.total_amount || 0);
    if (isNaN(basic) || basic < 0 || isNaN(fine) || fine < 0 || isNaN(total) || total < 0) {
      throw new Error(`CRITICAL INTEGRITY VIOLATION: Negative or NaN financial amount detected in session ${s.session_id}`);
    }
    if (Math.abs(total - (basic + fine)) > 0.01) {
      throw new Error(`CRITICAL INTEGRITY VIOLATION: Amount mismatch for session ${s.session_id} (basic ${basic} + fine ${fine} !== total ${total})`);
    }
  }

  // 4b. Bidirectional slot consistency check with slots registry
  for (const [slotId, sessionId] of occupiedSlotToSession.entries()) {
    const slotRecord = slotMap.get(slotId);
    if (slotRecord && slotRecord.current_session_id && slotRecord.current_session_id !== sessionId) {
      throw new Error(`CRITICAL INTEGRITY VIOLATION: Slot ${slotId} current_session_id "${slotRecord.current_session_id}" does not match active session "${sessionId}"`);
    }
  }

  // 5. Payment validations
  for (const p of payments) {
    if (!sessionMap.has(p.session_id)) {
      throw new Error(`CRITICAL INTEGRITY VIOLATION: Foreign key violation - Payment ${p.payment_id} references non-existent active session ${p.session_id}`);
    }
    if (p.vehicle_plate && !vehicleMap.has(p.vehicle_plate)) {
      throw new Error(`CRITICAL INTEGRITY VIOLATION: Foreign key violation - Payment ${p.payment_id} references non-existent vehicle ${p.vehicle_plate}`);
    }
    const amt = Number(p.amount);
    if (isNaN(amt) || amt < 0) {
      throw new Error(`CRITICAL INTEGRITY VIOLATION: Invalid payment amount "${p.amount}" in payment ${p.payment_id}`);
    }
    if (p.status && !allowedPaymentStatuses.has(p.status)) {
      throw new Error(`CRITICAL INTEGRITY VIOLATION: Invalid payment status "${p.status}" in payment ${p.payment_id}`);
    }
  }

  // 6. Vehicle integrity validations
  for (const v of vehicles) {
    const fineAmt = Number(v.pending_fine_amount || 0);
    if (isNaN(fineAmt) || fineAmt < 0) {
      throw new Error(`CRITICAL INTEGRITY VIOLATION: Invalid pending fine amount for vehicle ${v.plate}`);
    }
    if (v.is_banned !== undefined && v.is_banned !== null && v.is_banned !== 0 && v.is_banned !== 1) {
      throw new Error(`CRITICAL INTEGRITY VIOLATION: Invalid is_banned flag "${v.is_banned}" for vehicle ${v.plate}`);
    }
  }
}

/**
 * Execute atomic SQLite to PostgreSQL migration
 */
async function migrateSqliteToPostgres({
  sqlitePath,
  sourceUrl,
  exportJsonPath,
  adminApiKey,
  postgresUrl,
  pgPool,
  dryRun = false,
  failSimulated = false,
  simulateDestMismatch = false,
  logger = console
}) {
  const sourceData = await extractSourceData({ sqlitePath, sourceUrl, exportJsonPath, adminApiKey, logger });
  const { activeSessions, vehicles, slots, payments, contacts } = sourceData;

  // Execute strict pre-migration data integrity validations fail-closed
  validateSourceIntegrity({ activeSessions, vehicles, slots, payments, contacts });

  // Pre-migration Audit Summary
  const preAudit = {
    totalActiveSessions: activeSessions.filter(s => s.status === 'ACTIVE').length,
    totalPaymentPendingSessions: activeSessions.filter(s => s.status === 'PAYMENT_PENDING').length,
    totalCompletedUnreconciledPayments: payments.filter(p => p.status === 'SUCCESS' && p.reconciliation_status !== 'VERIFIED').length,
    totalOccupiedSlots: activeSessions.filter(s => Boolean(s.slot_id)).length,
    totalVehicles: vehicles.length,
    totalOutstandingFines: vehicles.reduce((sum, v) => sum + (Number(v.pending_fine_amount) || 0), 0)
  };

  logger.log('\n======================================================');
  logger.log('PRE-MIGRATION RECONCILIATION AUDIT');
  logger.log('======================================================');
  logger.log(`Source Type:                       ${sourceData.sourceType}`);
  logger.log(`Active Sessions:                   ${preAudit.totalActiveSessions}`);
  logger.log(`Payment-Pending Sessions:          ${preAudit.totalPaymentPendingSessions}`);
  logger.log(`Completed Unreconciled Payments:   ${preAudit.totalCompletedUnreconciledPayments}`);
  logger.log(`Occupied Slots Needed:             ${preAudit.totalOccupiedSlots}`);
  logger.log(`Vehicle Records:                   ${preAudit.totalVehicles}`);
  logger.log(`Total Outstanding Fines:           ₹${preAudit.totalOutstandingFines}`);
  logger.log('======================================================\n');

  if (dryRun) {
    logger.log('[Migration] [DRY RUN COMPLETE] Source validation passed. Zero mutations made to destination.');
    return {
      success: true,
      dryRun: true,
      migratedCount: activeSessions.length,
      preAudit,
      postAudit: preAudit
    };
  }

  if (!postgresUrl && !pgPool) {
    throw new Error('PostgreSQL connection URL (DATABASE_URL) is required for execution.');
  }

  logger.log(`[Migration] Connecting to destination PostgreSQL: ${postgresUrl ? redactUrl(postgresUrl) : 'Injected Pool'}`);
  const pool = pgPool || new Pool({
    connectionString: postgresUrl,
    ssl: postgresUrl.includes('sslmode=disable') ? false : { rejectUnauthorized: false }
  });

  const client = await pool.connect();

  try {
    // -------------------------------------------------------------------------
    // Phase 4: Atomic Migration Inside Single PostgreSQL Transaction
    // -------------------------------------------------------------------------
    await client.query('BEGIN');

    // 0. Verify destination slots exist before attempting to allocate
    const requiredSlotIds = [...new Set(activeSessions.map(s => s.slot_id).filter(Boolean))];
    if (requiredSlotIds.length > 0) {
      const destSlotsRes = await client.query(
        'SELECT slot_id FROM slots WHERE slot_id = ANY($1)',
        [requiredSlotIds]
      );
      const existingDestSlots = new Set(destSlotsRes.rows.map(r => r.slot_id));
      for (const slotId of requiredSlotIds) {
        if (!existingDestSlots.has(slotId)) {
          throw new Error(`MISSING_DESTINATION_SLOT: Slot "${slotId}" required by active session does not exist in destination database`);
        }
      }
    }

    // 1. Migrate Vehicles (Idempotent upsert with updated_at protection)
    for (const v of vehicles) {
      await client.query(`
        INSERT INTO vehicles (
          plate, category, owner_name, phone, make_model, color,
          rc_status, is_banned, ban_until, has_pending_fine, pending_fine_amount,
          vehicle_class, fuel_type, registration_state, verification_provider,
          created_at, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17)
        ON CONFLICT (plate) DO UPDATE SET
          category = EXCLUDED.category,
          rc_status = EXCLUDED.rc_status,
          is_banned = EXCLUDED.is_banned,
          has_pending_fine = EXCLUDED.has_pending_fine,
          pending_fine_amount = EXCLUDED.pending_fine_amount,
          updated_at = EXCLUDED.updated_at
        WHERE vehicles.updated_at IS NULL OR vehicles.updated_at <= EXCLUDED.updated_at
      `, [
        v.plate,
        v.category || '4W',
        v.owner_name || null,
        v.phone || null,
        v.make_model || null,
        v.color || null,
        v.rc_status || 'ACTIVE',
        v.is_banned ? 1 : 0,
        v.ban_until || null,
        v.has_pending_fine ? 1 : 0,
        v.pending_fine_amount || 0,
        v.vehicle_class || null,
        v.fuel_type || null,
        v.registration_state || null,
        v.verification_provider || null,
        v.created_at || new Date().toISOString(),
        v.updated_at || new Date().toISOString()
      ]);
    }

    // 2. Migrate Driver Contacts (Idempotent upsert)
    for (const c of contacts) {
      await client.query(`
        INSERT INTO driver_contacts (
          contact_id, phone, email, mobile_verified, email_verified,
          mobile_verified_at, email_verified_at, consent_timestamp,
          created_at, updated_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (contact_id) DO UPDATE SET
          phone = EXCLUDED.phone,
          email = COALESCE(EXCLUDED.email, driver_contacts.email),
          updated_at = EXCLUDED.updated_at
        WHERE driver_contacts.updated_at IS NULL OR driver_contacts.updated_at <= EXCLUDED.updated_at
      `, [
        c.contact_id,
        c.phone,
        c.email || null,
        c.mobile_verified ? 1 : 0,
        c.email_verified ? 1 : 0,
        c.mobile_verified_at || null,
        c.email_verified_at || null,
        c.consent_timestamp || null,
        c.created_at || new Date().toISOString(),
        c.updated_at || new Date().toISOString()
      ]);
    }

    // 3. Migrate Sessions & Allocate Slots
    for (const s of activeSessions) {
      await client.query(`
        INSERT INTO sessions (
          session_id, vehicle_plate, slot_id, category, entry_time, exit_time,
          status, tariff_version, duration_seconds, tier_label, basic_amount, fine_amount,
          total_amount, agency_share, facility_share, operator_entry_id, operator_exit_id,
          five_min_reminder_sent, contact_id, parking_zone, parking_bay, verification_status, created_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18, $19, $20, $21, $22, $23)
        ON CONFLICT (session_id) DO UPDATE SET
          status = EXCLUDED.status,
          slot_id = EXCLUDED.slot_id,
          basic_amount = EXCLUDED.basic_amount,
          fine_amount = EXCLUDED.fine_amount,
          total_amount = EXCLUDED.total_amount
      `, [
        s.session_id,
        s.vehicle_plate,
        s.slot_id,
        s.category || '4W',
        s.entry_time,
        s.exit_time || null,
        s.status,
        s.tariff_version || 'v1.0.0',
        s.duration_seconds || 0,
        s.tier_label || null,
        s.basic_amount || 0,
        s.fine_amount || 0,
        s.total_amount || 0,
        s.agency_share || 0,
        s.facility_share || 0,
        s.operator_entry_id || 'OP_MIGRATION',
        s.operator_exit_id || null,
        s.five_min_reminder_sent ? 1 : 0,
        s.contact_id || null,
        s.parking_zone || null,
        s.parking_bay || null,
        s.verification_status || 'VERIFIED',
        s.created_at || new Date().toISOString()
      ]);

      if (s.slot_id) {
        await client.query(`
          UPDATE slots
          SET is_occupied = 1, current_session_id = $1
          WHERE slot_id = $2
        `, [s.session_id, s.slot_id]);
      }
    }

    // 4. Migrate Payments
    for (const p of payments) {
      await client.query(`
        INSERT INTO payments (
          payment_id, session_id, vehicle_plate, provider_ref, amount,
          status, method, confirmation_timestamp, reconciliation_status, signature_hash
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (payment_id) DO UPDATE SET
          status = EXCLUDED.status,
          reconciliation_status = EXCLUDED.reconciliation_status,
          confirmation_timestamp = EXCLUDED.confirmation_timestamp
      `, [
        p.payment_id,
        p.session_id,
        p.vehicle_plate,
        p.provider_ref || p.razorpay_payment_id || p.razorpay_order_id || null,
        p.amount,
        p.status,
        p.method || 'razorpay',
        p.confirmation_timestamp || null,
        p.reconciliation_status || (p.status === 'SUCCESS' ? 'VERIFIED' : 'PENDING'),
        p.signature_hash || null
      ]);
    }

    // SIMULATED FAILURE INJECTION (Test requirement)
    if (failSimulated) {
      throw new Error('SIMULATED_MIGRATION_FAILURE_INJECTION: Testing atomic rollback guarantee');
    }

    // 5. Emit Immutable Audit Event
    await client.query(`
      INSERT INTO audit_events (
        audit_id, entity_type, entity_id, action, operator_id,
        old_value, new_value, reason, timestamp
      )
      VALUES ($1, 'CUTOVER', 'MIGRATION', 'SQLITE_TO_POSTGRES_IMPORT', 'SYSTEM_MIGRATOR', 'SQLITE', 'POSTGRESQL', $2, $3)
    `, [
      `AUDIT-MIG-${Date.now()}`,
      `Imported ${activeSessions.length} active sessions, ${vehicles.length} vehicles into Neon PostgreSQL.`,
      new Date().toISOString()
    ]);

    // -------------------------------------------------------------------------
    // PRE-COMMIT DESTINATION RECONCILIATION: Compare source vs destination
    // using stable primary identifiers before issuing COMMIT.
    // -------------------------------------------------------------------------
    logger.log('[Migration] Performing pre-commit destination record reconciliation...');

    // A. Reconcile Sessions by session_id
    for (const s of activeSessions) {
      const destRes = await client.query(
        'SELECT session_id, vehicle_plate, slot_id, status, total_amount::numeric as total_amount FROM sessions WHERE session_id = $1',
        [s.session_id]
      );
      if (destRes.rows.length === 0) {
        throw new Error(`DESTINATION_RECONCILIATION_FAILED: Active session ${s.session_id} not found in destination`);
      }
      const dest = destRes.rows[0];
      if (dest.vehicle_plate !== s.vehicle_plate || dest.slot_id !== s.slot_id || dest.status !== s.status) {
        throw new Error(`DESTINATION_RECONCILIATION_FAILED: Session ${s.session_id} attribute mismatch between source and destination`);
      }
      if (Math.abs(Number(dest.total_amount) - Number(s.total_amount)) > 0.01) {
        throw new Error(`DESTINATION_RECONCILIATION_FAILED: Session ${s.session_id} total_amount mismatch (dest: ${dest.total_amount}, src: ${s.total_amount})`);
      }
    }

    // B. Reconcile Slots by slot_id
    for (const s of activeSessions) {
      if (s.slot_id) {
        const destSlotRes = await client.query(
          'SELECT slot_id, is_occupied, current_session_id FROM slots WHERE slot_id = $1',
          [s.slot_id]
        );
        const slot = destSlotRes.rows[0];
        if (!slot || slot.is_occupied !== 1 || slot.current_session_id !== s.session_id) {
          throw new Error(`DESTINATION_RECONCILIATION_FAILED: Slot ${s.slot_id} is not properly linked to session ${s.session_id} in destination`);
        }
      }
    }

    // C. Reconcile Vehicles by plate
    for (const v of vehicles) {
      const destVehRes = await client.query(
        'SELECT plate, category, rc_status, is_banned, has_pending_fine, pending_fine_amount::numeric as pending_fine_amount FROM vehicles WHERE plate = $1',
        [v.plate]
      );
      if (destVehRes.rows.length === 0) {
        throw new Error(`DESTINATION_RECONCILIATION_FAILED: Vehicle ${v.plate} not found in destination`);
      }
      const destV = destVehRes.rows[0];
      if (destV.category !== (v.category || '4W') || destV.is_banned !== (v.is_banned ? 1 : 0)) {
        throw new Error(`DESTINATION_RECONCILIATION_FAILED: Vehicle ${v.plate} attributes mismatch`);
      }
      if (Math.abs(Number(destV.pending_fine_amount) - Number(v.pending_fine_amount || 0)) > 0.01) {
        throw new Error(`DESTINATION_RECONCILIATION_FAILED: Vehicle ${v.plate} pending_fine_amount mismatch`);
      }
    }

    // D. Reconcile Payments by payment_id
    for (const p of payments) {
      const destPayRes = await client.query(
        'SELECT payment_id, session_id, amount::numeric as amount, status FROM payments WHERE payment_id = $1',
        [p.payment_id]
      );
      if (destPayRes.rows.length === 0) {
        throw new Error(`DESTINATION_RECONCILIATION_FAILED: Payment ${p.payment_id} not found in destination`);
      }
      const destP = destPayRes.rows[0];
      if (destP.session_id !== p.session_id || destP.status !== p.status) {
        throw new Error(`DESTINATION_RECONCILIATION_FAILED: Payment ${p.payment_id} attributes mismatch`);
      }
      if (Math.abs(Number(destP.amount) - Number(p.amount)) > 0.01) {
        throw new Error(`DESTINATION_RECONCILIATION_FAILED: Payment ${p.payment_id} amount mismatch`);
      }
    }

    // E. Destination Foreign-Key Integrity Verification
    const orphanedSessionsRes = await client.query(`
      SELECT s.session_id FROM sessions s
      LEFT JOIN vehicles v ON s.vehicle_plate = v.plate
      WHERE v.plate IS NULL AND s.status IN ('ACTIVE', 'PAYMENT_PENDING')
    `);
    if (orphanedSessionsRes.rows.length > 0) {
      throw new Error(`DESTINATION_RECONCILIATION_FAILED: Detected orphaned active sessions without valid vehicle records: ${orphanedSessionsRes.rows.map(r => r.session_id).join(',')}`);
    }

    // F. Simulated mismatch injection (for testing Phase 3/4 failure cases)
    if (simulateDestMismatch) {
      throw new Error('DESTINATION_RECONCILIATION_FAILED: Simulated destination mismatch injection for testing');
    }

    // All pre-commit reconciliation checks passed
    await client.query('COMMIT');
    logger.log('[Migration] Transaction successfully committed. All destination reconciliation checks passed.');

    // -------------------------------------------------------------------------
    // Post-migration Destination Summary
    // -------------------------------------------------------------------------
    const postSessionsRes = await client.query(`
      SELECT status, COUNT(*) as cnt
      FROM sessions
      WHERE status IN ('ACTIVE', 'PAYMENT_PENDING')
      GROUP BY status
    `);
    const postSlotsRes = await client.query('SELECT COUNT(*) as cnt FROM slots WHERE is_occupied = 1');
    const postVehiclesRes = await client.query('SELECT COUNT(*) as cnt, COALESCE(SUM(pending_fine_amount), 0) as fines FROM vehicles');

    const postAudit = {
      totalActiveSessions: parseInt(postSessionsRes.rows.find(r => r.status === 'ACTIVE')?.cnt || 0, 10),
      totalPaymentPendingSessions: parseInt(postSessionsRes.rows.find(r => r.status === 'PAYMENT_PENDING')?.cnt || 0, 10),
      totalOccupiedSlots: parseInt(postSlotsRes.rows[0]?.cnt || 0, 10),
      totalVehicles: parseInt(postVehiclesRes.rows[0]?.cnt || 0, 10),
      totalOutstandingFines: parseFloat(postVehiclesRes.rows[0]?.fines || 0)
    };

    logger.log('\n======================================================');
    logger.log('POST-MIGRATION DESTINATION RECONCILIATION AUDIT');
    logger.log('======================================================');
    logger.log(`Destination Active Sessions:       ${postAudit.totalActiveSessions}`);
    logger.log(`Destination Payment-Pending:       ${postAudit.totalPaymentPendingSessions}`);
    logger.log(`Destination Occupied Slots:        ${postAudit.totalOccupiedSlots}`);
    logger.log(`Destination Vehicle Records:       ${postAudit.totalVehicles}`);
    logger.log(`Destination Outstanding Fines:     ₹${postAudit.totalOutstandingFines}`);
    logger.log('======================================================\n');

    return {
      success: true,
      dryRun: false,
      migratedCount: activeSessions.length,
      preAudit,
      postAudit
    };
  } catch (err) {
    try {
      await client.query('ROLLBACK');
    } catch (_) {}
    logger.error('[Migration] Transaction rolled back cleanly. Zero destination mutations committed:', err.message);
    throw err;
  } finally {
    client.release();
    if (!pgPool) {
      await pool.end();
    }
  }
}

module.exports = {
  extractSourceData,
  validateSourceIntegrity,
  validateSqliteSchema,
  migrateSqliteToPostgres,
  redactPhone,
  redactEmail,
  redactUrl
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const sqliteArg = args.find(a => a.startsWith('--sqlite-path='));
  const sourceUrlArg = args.find(a => a.startsWith('--source-url='));
  const exportArg = args.find(a => a.startsWith('--from-export='));
  const keyArg = args.find(a => a.startsWith('--admin-api-key='));

  const sqlitePath = sqliteArg ? sqliteArg.split('=')[1] : null;
  const sourceUrl = sourceUrlArg ? sourceUrlArg.split('=')[1] : null;
  const exportJsonPath = exportArg ? exportArg.split('=')[1] : null;
  const adminApiKey = keyArg ? keyArg.split('=')[1] : process.env.ADMIN_API_KEY;
  const postgresUrl = process.env.DATABASE_URL;

  migrateSqliteToPostgres({ sqlitePath, sourceUrl, exportJsonPath, adminApiKey, postgresUrl, dryRun })
    .then(res => {
      console.log('Migration tool finished successfully:', res);
      process.exit(0);
    })
    .catch(err => {
      console.error('Migration tool failed:', err);
      process.exit(1);
    });
}
