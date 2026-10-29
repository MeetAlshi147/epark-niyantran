#!/usr/bin/env node
'use strict';

/**
 * ==============================================================================
 * eParkNiyantran - Stage 0: Neon PostgreSQL Connectivity & Schema Verifier
 *
 * MODES:
 * 1. "read-only" (DEFAULT):
 *    - Connects to Neon over TLS.
 *    - Tests PostgreSQL identity, engine version, and read/write capability.
 *    - Audits existing schema tables and row counts in information_schema.
 *    - Performs a read-only transaction (BEGIN READ ONLY; SELECT 1; COMMIT;).
 *    - ZERO schema changes, ZERO table creation, ZERO slot seeding.
 *
 * 2. "apply-migrations-and-seed" (REQUIRES EXPLICIT APPROVAL / INPUT):
 *    - Applies Migration 001 and 002 inside explicit transactions.
 *    - Seeds 28 default bays only if table is empty (skips if populated).
 *    - Tests row-level locking (FOR UPDATE) and rollback isolation.
 *
 * SAFETY GUARANTEES:
 * - Reads DATABASE_URL strictly from process.env (never from CLI args).
 * - Masks hostnames and credentials; never logs connection secrets.
 * - Never drops or truncates existing parking sessions or slots.
 * ==============================================================================
 */

const { Pool } = require('pg');
const fs = require('fs');
const path = require('path');

const rawUrl = process.env.DATABASE_URL;

if (!rawUrl) {
  console.error('\n❌ ERROR: DATABASE_URL environment variable is not set.');
  console.error('Usage: DATABASE_URL="postgresql://user:pass@host/neondb?sslmode=require" node scripts/verify-neon-connection.js\n');
  process.exit(1);
}

// Determine operation mode (default: read-only)
const modeArg = process.argv.find(a => a.startsWith('--mode='));
const cliMode = modeArg ? modeArg.split('=')[1] : null;
const operationMode = process.env.OPERATION_MODE || cliMode || 'read-only';

// Mask connection URL safely for diagnostic logging
function maskConnectionUrl(connStr) {
  try {
    const parsed = new URL(connStr);
    const host = parsed.hostname;
    const maskedHost = host.length > 10
      ? host.substring(0, 4) + '••••' + host.substring(host.lastIndexOf('.'))
      : host;
    return `postgresql://${parsed.username ? '••••:••••@' : ''}${maskedHost}:${parsed.port || 5432}${parsed.pathname}`;
  } catch (_) {
    return 'postgresql://••••:••••@••••:5432/••••';
  }
}

console.log('=================================================================');
console.log('eParkNiyantran - Neon PostgreSQL Verifier (Stage 0)');
console.log(`Connection Target: ${maskConnectionUrl(rawUrl)}`);
console.log(`Operation Mode:    ${operationMode.toUpperCase()}`);
console.log('=================================================================');

const pool = new Pool({
  connectionString: rawUrl,
  max: 3,
  connectionTimeoutMillis: 10000, // 10s accommodates Neon serverless cold wake
  idleTimeoutMillis: 15000,
  ssl: { rejectUnauthorized: false }
});

async function runVerification() {
  const client = await pool.connect();

  try {
    // --------------------------------------------------------------------------
    // PHASE 1: TLS Handshake & Database Identity Check (Read-Only)
    // --------------------------------------------------------------------------
    console.log('\n--> [1/4] Testing PostgreSQL TLS Handshake & Database Identity...');
    const idRes = await client.query(`
      SELECT 
        version(), 
        current_database(), 
        current_user, 
        inet_server_addr()::text as server_ip,
        pg_is_in_recovery() as is_read_only;
    `);
    const idRow = idRes.rows[0];
    const engineShort = idRow.version.split(' on ')[0];
    console.log(`    ✓ TLS Handshake: ESTABLISHED`);
    console.log(`    ✓ Database: [${idRow.current_database}] | Connected User: [${idRow.current_user}]`);
    console.log(`    ✓ Engine Version: ${engineShort}`);
    console.log(`    ✓ Target Node Mode: ${idRow.is_read_only ? 'READ_ONLY (Replica)' : 'READ_WRITE (Primary)'}`);

    if (idRow.is_read_only) {
      throw new Error('Database is in read-only recovery mode. A read-write primary endpoint is required for eParkNiyantran.');
    }

    // --------------------------------------------------------------------------
    // PHASE 2: Schema Inspection (Read-Only)
    // --------------------------------------------------------------------------
    console.log('\n--> [2/4] Inspecting Existing Public Schema Tables...');
    const tableQuery = `
      SELECT table_name 
      FROM information_schema.tables 
      WHERE table_schema = 'public' 
      ORDER BY table_name;
    `;
    const tablesRes = await client.query(tableQuery);
    const existingTables = tablesRes.rows.map(r => r.table_name);
    
    console.log(`    ℹ Found ${existingTables.length} public table(s) in database [${idRow.current_database}]:`);
    if (existingTables.length === 0) {
      console.log('      (Database is completely empty. No application tables present.)');
    } else {
      for (const t of existingTables) {
        console.log(`      • public.${t}`);
      }
    }

    const requiredTables = [
      'audit_events',
      'driver_contacts',
      'evidence',
      'notifications',
      'otp_verifications',
      'outbox_events',
      'payments',
      'sessions',
      'slots',
      'tariff_configs',
      'vehicles'
    ];
    const missingTables = requiredTables.filter(t => !existingTables.includes(t));
    const presentTables = requiredTables.filter(t => existingTables.includes(t));

    console.log(`    ℹ Required Tables Status: ${presentTables.length}/${requiredTables.length} present.`);
    if (missingTables.length > 0) {
      console.log(`    ℹ Tables pending migration: ${missingTables.join(', ')}`);
    }

    // If slots table already exists, inspect bay occupancy
    if (existingTables.includes('slots')) {
      console.log('\n--> [3/4] Inspecting Existing Parking Bays in public.slots...');
      const slotStats = await client.query(`
        SELECT 
          category,
          COUNT(*) as total,
          SUM(CASE WHEN is_occupied = 1 THEN 1 ELSE 0 END) as occupied,
          SUM(CASE WHEN is_occupied = 0 THEN 1 ELSE 0 END) as vacant
        FROM slots 
        GROUP BY category
        ORDER BY category;
      `);
      for (const row of slotStats.rows) {
        console.log(`    ✓ Category ${row.category}: ${row.total} bays (${row.occupied} occupied, ${row.vacant} vacant)`);
      }
    } else {
      console.log('\n--> [3/4] Parking Bays: public.slots table not yet created.');
    }

    // --------------------------------------------------------------------------
    // PHASE 3: Read-Only Transaction Safety Test
    // --------------------------------------------------------------------------
    console.log('\n--> [4/4] Verifying Transaction Engine & Isolation...');
    await client.query('BEGIN READ ONLY;');
    const txTest = await client.query('SELECT txid_current_if_assigned() as txid, NOW() as server_now;');
    await client.query('COMMIT;');
    console.log(`    ✓ Read-only transaction completed cleanly. Server time: ${txTest.rows[0].server_now.toISOString()}`);

    // --------------------------------------------------------------------------
    // CONDITIONAL PHASE 4: Migrations & Seeding (ONLY when explicitly requested)
    // --------------------------------------------------------------------------
    if (operationMode === 'apply-migrations-and-seed') {
      console.log('\n=================================================================');
      console.log('⚡ APPLYING MIGRATIONS & SEEDING (EXPLICIT USER APPROVAL ACTIVE)');
      console.log('=================================================================');

      // Migration 001
      console.log('\n--> [MIG-1] Executing Migration 001 (Core Schema DDL)...');
      const ddl1 = fs.readFileSync(path.join(__dirname, '..', 'migrations', '001_initial_schema.sql'), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(ddl1);
        await client.query('COMMIT');
        console.log('    ✓ Migration 001 committed successfully.');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration 001 failed: ${err.message}`);
      }

      // Migration 002
      console.log('\n--> [MIG-2] Executing Migration 002 (Registration Workflow DDL)...');
      const ddl2 = fs.readFileSync(path.join(__dirname, '..', 'migrations', '002_vehicle_registration_workflow.sql'), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(ddl2);
        await client.query('COMMIT');
        console.log('    ✓ Migration 002 committed successfully.');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration 002 failed: ${err.message}`);
      }

      // Slot Seeding
      console.log('\n--> [SEED] Checking Slot Seeding Status...');
      const countRes = await client.query('SELECT COUNT(*) as count FROM slots;');
      let slotCount = parseInt(countRes.rows[0].count, 10);

      if (slotCount === 0) {
        console.log('    ⚡ Seeding 28 bays in transaction...');
        await client.query('BEGIN');
        try {
          for (let i = 1; i <= 12; i++) {
            await client.query(
              `INSERT INTO slots (slot_id, category, zone, is_occupied, current_session_id, sensor_status, hardware_esp32_id)
               VALUES ($1, '2W', 'Zone A (Two-Wheelers)', 0, NULL, 'ONLINE', $2) ON CONFLICT (slot_id) DO NOTHING;`,
              [`2W-${String(i).padStart(2, '0')}`, `ESP32-NODE-2W-${i}`]
            );
          }
          for (let i = 1; i <= 16; i++) {
            await client.query(
              `INSERT INTO slots (slot_id, category, zone, is_occupied, current_session_id, sensor_status, hardware_esp32_id)
               VALUES ($1, '4W', 'Zone B (Four-Wheelers)', 0, NULL, 'ONLINE', $2) ON CONFLICT (slot_id) DO NOTHING;`,
              [`4W-${String(i).padStart(2, '0')}`, `ESP32-NODE-4W-${i}`]
            );
          }
          await client.query('COMMIT');
          console.log('    ✓ Seeded 28 parking bays.');
        } catch (seedErr) {
          await client.query('ROLLBACK');
          throw new Error(`Slot seeding failed: ${seedErr.message}`);
        }
      } else {
        console.log(`    ✓ Existing slots detected (${slotCount} bays). Seeding safely skipped.`);
      }

      // Row-Level Lock Test
      console.log('\n--> [LOCK] Testing Concurrency Row Lock (FOR UPDATE)...');
      await client.query('BEGIN');
      const lockRes = await client.query(
        "SELECT slot_id, category, zone FROM slots WHERE is_occupied = 0 ORDER BY slot_id ASC LIMIT 1 FOR UPDATE;"
      );
      if (lockRes.rows.length > 0) {
        console.log(`    ✓ Acquired lock on slot: ${lockRes.rows[0].slot_id}`);
      }
      await client.query('COMMIT');

      // Rollback Isolation Test
      console.log('\n--> [ROLLBACK] Testing Rollback Isolation...');
      await client.query('BEGIN');
      await client.query("UPDATE slots SET sensor_status = 'TEST_ISOLATION' WHERE slot_id = '2W-01';");
      await client.query('ROLLBACK');
      const rbCheck = await client.query("SELECT sensor_status FROM slots WHERE slot_id = '2W-01';");
      if (rbCheck.rows[0].sensor_status === 'TEST_ISOLATION') {
        throw new Error('Rollback test failed: test status was persisted!');
      }
      console.log('    ✓ Rollback isolation verified: zero test residue.');
    } else {
      console.log('\n=================================================================');
      console.log('ℹ READ-ONLY VERIFICATION COMPLETE.');
      console.log('ℹ No tables were created, no migrations applied, no slots seeded.');
      console.log('ℹ To apply migrations and seed data, re-run with operation_mode: "apply-migrations-and-seed".');
      console.log('=================================================================');
    }

    console.log('\n🎉 ALL CHECKS PASSED SUCCESSFULLY!\n');
  } finally {
    client.release();
    await pool.end();
  }
}

runVerification().catch((err) => {
  console.error('\n❌ VERIFICATION FAILED:', err.message);
  process.exit(1);
});
