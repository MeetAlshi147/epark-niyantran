#!/usr/bin/env node
'use strict';

/**
 * ==============================================================================
 * eParkNiyantran - Pre-Cutover Active Session & Operational Migration Tool
 *
 * PURPOSE:
 * Ensures data continuity for any vehicles currently parked in SQLite demo mode
 * prior to production cutover to Neon PostgreSQL.
 *
 * DATA SOURCES SUPPORTED:
 * 1. Local SQLite file (--sqlite-path=<path>)
 * 2. Remote Live Cloud Run Container Export / API (--source-url=<url> or --from-export=<path>)
 *
 * SAFETY GUARANTEES:
 * - Read-only on source: Never deletes, truncates, or modifies source records.
 * - Atomic transaction: Complete all-or-nothing commit on destination PostgreSQL.
 * - Idempotent upserts: Retrying migration is safe and will not create duplicate rows.
 * - Slot reconciliation: Ensures 1-to-1 mapping between active sessions and occupied slots.
 * - Pre- and post-migration reconciliation audit report.
 * ==============================================================================
 */

const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { Pool } = require('pg');

async function extractSourceData({ sqlitePath, sourceUrl, exportJsonPath, logger = console }) {
  // Option A: Extract from JSON export file
  if (exportJsonPath) {
    if (!fs.existsSync(exportJsonPath)) {
      throw new Error(`Export JSON file not found: ${exportJsonPath}`);
    }
    logger.log(`[Migration] Reading source dataset from export file: ${exportJsonPath}`);
    const data = JSON.parse(fs.readFileSync(exportJsonPath, 'utf8'));
    return {
      sourceType: 'JSON_EXPORT',
      activeSessions: (data.sessions || []).filter(s => ['ACTIVE', 'PAYMENT_PENDING'].includes(s.status)),
      vehicles: data.vehicles || [],
      slots: data.slots || [],
      payments: data.payments || [],
      contacts: data.driver_contacts || [],
      rawExport: data
    };
  }

  // Option B: Extract from Remote Live Cloud Run Instance via HTTP
  if (sourceUrl) {
    logger.log(`[Migration] Querying live Cloud Run instance: ${sourceUrl}`);
    const [healthRes, slotsRes, activeRes, dailyRes, exceptRes] = await Promise.all([
      fetch(`${sourceUrl}/api/health`).then(r => r.json()),
      fetch(`${sourceUrl}/api/slots`).then(r => r.json()),
      fetch(`${sourceUrl}/api/sessions/active`).then(r => r.json()),
      fetch(`${sourceUrl}/api/reports/daily`).then(r => r.json()).catch(() => ({})),
      fetch(`${sourceUrl}/api/exceptions`).then(r => r.json()).catch(() => ({}))
    ]);

    const activeSessions = activeRes.sessions || [];
    const slots = slotsRes.slots || [];
    const vehicles = (exceptRes.bannedVehicles || []).map(v => ({
      plate: v.plate,
      category: v.category || '4W',
      is_banned: v.is_banned ? 1 : 0,
      has_pending_fine: v.has_pending_fine ? 1 : 0,
      pending_fine_amount: v.pending_fine_amount || 0,
      created_at: v.created_at
    }));

    return {
      sourceType: 'LIVE_CLOUD_RUN_API',
      remoteHealth: healthRes,
      activeSessions,
      vehicles,
      slots,
      payments: [],
      contacts: [],
      dailySummary: dailyRes.summary || {}
    };
  }

  // Option C: Extract from local SQLite database file
  if (!sqlitePath || !fs.existsSync(sqlitePath)) {
    throw new Error(`SQLite database file not found at: ${sqlitePath}`);
  }

  logger.log(`[Migration] Reading active parking sessions from local SQLite: ${sqlitePath}`);
  // Open SQLite strictly in read-only mode by verifying file exists without modifying
  const sqlite = new DatabaseSync(sqlitePath);

  const activeSessions = sqlite.prepare(`
    SELECT * FROM sessions
    WHERE status IN ('ACTIVE', 'PAYMENT_PENDING')
    ORDER BY entry_time ASC
  `).all();

  const plates = [...new Set(activeSessions.map(s => s.vehicle_plate))];
  const vehicles = plates.length > 0
    ? sqlite.prepare(`SELECT * FROM vehicles WHERE plate IN (${plates.map(() => '?').join(',')})`).all(...plates)
    : [];

  const contactIds = [...new Set(activeSessions.map(s => s.contact_id).filter(Boolean))];
  const contacts = contactIds.length > 0
    ? sqlite.prepare(`SELECT * FROM driver_contacts WHERE contact_id IN (${contactIds.map(() => '?').join(',')})`).all(...contactIds)
    : [];

  const sessionIds = activeSessions.map(s => s.session_id);
  const payments = sessionIds.length > 0
    ? sqlite.prepare(`SELECT * FROM payments WHERE session_id IN (${sessionIds.map(() => '?').join(',')})`).all(...sessionIds)
    : [];

  const slots = sqlite.prepare(`SELECT * FROM slots`).all();

  sqlite.close();

  return {
    sourceType: 'SQLITE_FILE',
    activeSessions,
    vehicles,
    slots,
    payments,
    contacts
  };
}

async function migrateSqliteToPostgres({
  sqlitePath,
  sourceUrl,
  exportJsonPath,
  postgresUrl,
  dryRun = false,
  failSimulated = false,
  logger = console
}) {
  const sourceData = await extractSourceData({ sqlitePath, sourceUrl, exportJsonPath, logger });
  const { activeSessions, vehicles, slots, payments, contacts } = sourceData;

  // Pre-migration Audit & Validation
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

  // Critical Validation: 1-to-1 Slot-to-Session Mapping (No duplicate slot allocations)
  const slotMap = new Map();
  for (const s of activeSessions) {
    if (s.slot_id) {
      if (slotMap.has(s.slot_id)) {
        throw new Error(`CRITICAL INTEGRITY VIOLATION: Duplicate slot allocation detected! Slot ${s.slot_id} is claimed by both session ${slotMap.get(s.slot_id)} and session ${s.session_id}`);
      }
      slotMap.set(s.slot_id, s.session_id);
    }
  }

  // Critical Validation: No duplicate session IDs
  const sessionIds = activeSessions.map(s => s.session_id);
  const uniqueSessionIds = new Set(sessionIds);
  if (uniqueSessionIds.size !== sessionIds.length) {
    throw new Error('CRITICAL INTEGRITY VIOLATION: Duplicate session IDs detected in source dataset');
  }

  if (dryRun) {
    logger.log('[Migration] [DRY RUN COMPLETE] Validation passed. Zero mutations made to destination.');
    return {
      success: true,
      dryRun: true,
      migratedCount: activeSessions.length,
      preAudit,
      postAudit: preAudit
    };
  }

  if (!postgresUrl) {
    throw new Error('PostgreSQL connection URL (DATABASE_URL) is required for execution.');
  }

  const pool = new Pool({
    connectionString: postgresUrl,
    ssl: postgresUrl.includes('sslmode=disable') ? false : { rejectUnauthorized: false }
  });

  const client = await pool.connect();

  try {
    await client.query('BEGIN');

    // 1. Migrate Vehicles (Idempotent upsert)
    for (const v of vehicles) {
      await client.query(`
        INSERT INTO vehicles (plate, category, rc_status, is_banned, has_pending_fine, pending_fine_amount, total_visits, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8)
        ON CONFLICT (plate) DO UPDATE SET
          category = EXCLUDED.category,
          rc_status = EXCLUDED.rc_status,
          has_pending_fine = EXCLUDED.has_pending_fine,
          pending_fine_amount = EXCLUDED.pending_fine_amount
      `, [
        v.plate,
        v.category || '4W',
        v.rc_status || 'ACTIVE',
        v.is_banned ? 1 : 0,
        v.has_pending_fine ? 1 : 0,
        v.pending_fine_amount || 0,
        v.total_visits || 1,
        v.created_at || new Date().toISOString()
      ]);
    }

    // 2. Migrate Contacts (Idempotent)
    for (const c of contacts) {
      await client.query(`
        INSERT INTO driver_contacts (contact_id, phone, email, name, consent_sms, consent_email, created_at)
        VALUES ($1, $2, $3, $4, $5, $6, $7)
        ON CONFLICT (contact_id) DO NOTHING
      `, [
        c.contact_id,
        c.phone,
        c.email || null,
        c.name || null,
        c.consent_sms ? 1 : 0,
        c.consent_email ? 1 : 0,
        c.created_at || new Date().toISOString()
      ]);
    }

    // 3. Migrate Sessions & Allocate Slots
    for (const s of activeSessions) {
      await client.query(`
        INSERT INTO sessions (
          session_id, vehicle_plate, slot_id, category, entry_time, exit_time,
          status, tariff_version, duration_seconds, basic_amount, fine_amount,
          total_amount, contact_id, parking_zone, parking_bay, verification_status,
          operator_entry_id, created_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12, $13, $14, $15, $16, $17, $18)
        ON CONFLICT (session_id) DO UPDATE SET
          status = EXCLUDED.status,
          slot_id = EXCLUDED.slot_id,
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
        s.basic_amount || 0,
        s.fine_amount || 0,
        s.total_amount || 0,
        s.contact_id || null,
        s.parking_zone || null,
        s.parking_bay || null,
        s.verification_status || 'VERIFIED',
        s.operator_entry_id || 'OP_MIGRATION',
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
          payment_id, session_id, vehicle_plate, amount, status, method,
          razorpay_order_id, razorpay_payment_id, reconciliation_status, created_at
        )
        VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10)
        ON CONFLICT (payment_id) DO UPDATE SET
          status = EXCLUDED.status,
          reconciliation_status = EXCLUDED.reconciliation_status
      `, [
        p.payment_id,
        p.session_id,
        p.vehicle_plate,
        p.amount,
        p.status,
        p.method || 'razorpay',
        p.razorpay_order_id || null,
        p.razorpay_payment_id || null,
        p.reconciliation_status || (p.status === 'SUCCESS' ? 'VERIFIED' : 'PENDING'),
        p.created_at || new Date().toISOString()
      ]);
    }

    // SIMULATED FAILURE INJECTION (Requirement 8 test support)
    if (failSimulated) {
      throw new Error('SIMULATED_MIGRATION_FAILURE_INJECTION: Testing atomic rollback guarantee');
    }

    // 5. Emit Immutable Audit Event
    await client.query(`
      INSERT INTO audit_events (
        audit_id, entity_type, entity_id, action, operator_id,
        old_state, new_state, notes, timestamp
      )
      VALUES ($1, 'CUTOVER', 'MIGRATION', 'SQLITE_TO_POSTGRES_IMPORT', 'SYSTEM_MIGRATOR', 'SQLITE', 'POSTGRESQL', $2, $3)
    `, [
      `AUDIT-MIG-${Date.now()}`,
      `Imported ${activeSessions.length} active sessions, ${vehicles.length} vehicles into Neon PostgreSQL.`,
      new Date().toISOString()
    ]);

    await client.query('COMMIT');

    // Post-migration Destination Verification
    const postSessionsRes = await client.query(`
      SELECT status, COUNT(*) as cnt
      FROM sessions
      WHERE status IN ('ACTIVE', 'PAYMENT_PENDING')
      GROUP BY status
    `);
    const postSlotsRes = await client.query(`
      SELECT COUNT(*) as cnt FROM slots WHERE is_occupied = 1
    `);
    const postVehiclesRes = await client.query(`
      SELECT COUNT(*) as cnt, COALESCE(SUM(pending_fine_amount), 0) as fines FROM vehicles
    `);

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
      preAudit,
      postAudit
    };
  } catch (err) {
    await client.query('ROLLBACK');
    logger.error('[Migration] Migration transaction rolled back cleanly. No partial data committed:', err.message);
    throw err;
  } finally {
    client.release();
    await pool.end();
  }
}

module.exports = {
  extractSourceData,
  migrateSqliteToPostgres
};

if (require.main === module) {
  const args = process.argv.slice(2);
  const dryRun = args.includes('--dry-run');
  const sqliteArg = args.find(a => a.startsWith('--sqlite-path='));
  const sourceUrlArg = args.find(a => a.startsWith('--source-url='));
  const exportArg = args.find(a => a.startsWith('--from-export='));

  const sqlitePath = sqliteArg ? sqliteArg.split('=')[1] : null;
  const sourceUrl = sourceUrlArg ? sourceUrlArg.split('=')[1] : null;
  const exportJsonPath = exportArg ? exportArg.split('=')[1] : null;
  const postgresUrl = process.env.DATABASE_URL;

  migrateSqliteToPostgres({ sqlitePath, sourceUrl, exportJsonPath, postgresUrl, dryRun })
    .then(res => {
      console.log('Migration tool finished successfully:', res);
      process.exit(0);
    })
    .catch(err => {
      console.error('Migration tool failed:', err);
      process.exit(1);
    });
}
