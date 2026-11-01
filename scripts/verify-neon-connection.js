#!/usr/bin/env node
'use strict';

/**
 * ==============================================================================
 * eParkNiyantran - Stage 1: Neon PostgreSQL Initialization & Migration Verifier
 *
 * MODES:
 * 1. "read-only" (DEFAULT):
 *    - Connects to Neon over TLS.
 *    - Tests PostgreSQL identity, engine version, and read/write node mode.
 *    - Audits existing schema tables and row counts in information_schema.
 *    - Performs a read-only transaction (BEGIN READ ONLY; SELECT 1; COMMIT;).
 *    - ZERO DDL, ZERO DML, ZERO schema changes, ZERO slot seeding.
 *
 * 2. "apply-schema-migrations" (SCHEMA DDL ONLY):
 *    - Applies Migration 001 (core schema) and Migration 002 (workflow DDL)
 *      inside separate explicit transactions (BEGIN ... COMMIT).
 *    - Creates 11 tables and indexes idempotently (CREATE TABLE IF NOT EXISTS).
 *    - ZERO rows inserted, ZERO slot seeding.
 *
 * 3. "seed-parking-slots" (SLOT SEEDING DML ONLY):
 *    - Checks if public.slots exists; halts if missing.
 *    - Checks existing slot count: seeds 28 bays ONLY if count === 0.
 *    - Skips seeding if slots already exist (never overwrites).
 *    - Uses ON CONFLICT (slot_id) DO NOTHING.
 *    - Runs row-level lock test (FOR UPDATE) and rollback isolation test.
 *
 * 4. "full-initialization":
 *    - Runs "apply-schema-migrations" followed by "seed-parking-slots".
 *
 * SAFETY GUARANTEES:
 * - Reads DATABASE_URL strictly from process.env (never from CLI args).
 * - Masks hostnames and credentials; never logs connection secrets.
 * - Idempotent: repeated runs never delete, truncate, or overwrite existing data.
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

const VALID_MODES = ['read-only', 'apply-schema-migrations', 'seed-parking-slots', 'full-initialization'];
if (!VALID_MODES.includes(operationMode)) {
  console.error(`\n❌ ERROR: Invalid operation mode: "${operationMode}". Valid modes are: ${VALID_MODES.join(', ')}`);
  process.exit(1);
}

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
console.log('eParkNiyantran - Stage 1: Neon PostgreSQL Manager');
console.log(`Connection Target: ${maskConnectionUrl(rawUrl)}`);
console.log(`Operation Mode:    ${operationMode.toUpperCase()}`);
console.log('=================================================================');

const dns = require('node:dns');

async function createPgPool(connStr) {
  try {
    const parsed = new URL(connStr);
    const isResolvable = await new Promise((res) => {
      dns.lookup(parsed.hostname, (err) => res(!err));
    });

    if (isResolvable) {
      return new Pool({
        connectionString: connStr,
        max: 3,
        connectionTimeoutMillis: 10000,
        idleTimeoutMillis: 15000,
        ssl: { rejectUnauthorized: false }
      });
    }

    // Robust DNS fallback for developer machines where local ISP DNS drops dynamic Neon domains
    const resolver = new dns.promises.Resolver();
    resolver.setServers(['8.8.8.8', '1.1.1.1']);
    const ips = await resolver.resolve4(parsed.hostname);

    return new Pool({
      host: ips[0],
      port: parsed.port ? parseInt(parsed.port, 10) : 5432,
      user: decodeURIComponent(parsed.username),
      password: decodeURIComponent(parsed.password),
      database: parsed.pathname ? parsed.pathname.slice(1) : 'neondb',
      max: 3,
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 15000,
      ssl: {
        servername: parsed.hostname,
        rejectUnauthorized: false
      }
    });
  } catch (_) {
    return new Pool({
      connectionString: connStr,
      max: 3,
      connectionTimeoutMillis: 10000,
      idleTimeoutMillis: 15000,
      ssl: { rejectUnauthorized: false }
    });
  }
}

const REQUIRED_TABLES = [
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

async function run() {
  const pool = await createPgPool(rawUrl);
  const client = await pool.connect();

  try {
    // --------------------------------------------------------------------------
    // 1. Connection & Database Identity Check (All modes)
    // --------------------------------------------------------------------------
    console.log('\n--> [1] Testing PostgreSQL TLS Handshake & Identity...');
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
    console.log(`    ✓ Node Mode: ${idRow.is_read_only ? 'READ_ONLY (Replica)' : 'READ_WRITE (Primary)'}`);

    if (idRow.is_read_only && operationMode !== 'read-only') {
      throw new Error('Database is in read-only recovery mode. Cannot execute DDL or DML on a replica.');
    }

    // --------------------------------------------------------------------------
    // 2. Schema Table Audit (All modes)
    // --------------------------------------------------------------------------
    console.log('\n--> [2] Querying Existing Tables in information_schema...');
    const tablesRes = await client.query(`
      SELECT table_name 
      FROM information_schema.tables 
      WHERE table_schema = 'public' 
      ORDER BY table_name;
    `);
    const existingTables = tablesRes.rows.map(r => r.table_name);
    console.log(`    ℹ Found ${existingTables.length} public table(s) in [${idRow.current_database}]:`);
    if (existingTables.length === 0) {
      console.log('      (Database is empty. No public tables present.)');
    } else {
      for (const t of existingTables) {
        console.log(`      • public.${t}`);
      }
    }

    const presentTables = REQUIRED_TABLES.filter(t => existingTables.includes(t));
    const missingTables = REQUIRED_TABLES.filter(t => !existingTables.includes(t));
    console.log(`    ℹ Required Application Tables: ${presentTables.length}/${REQUIRED_TABLES.length} present.`);

    // --------------------------------------------------------------------------
    // MODE: "read-only"
    // --------------------------------------------------------------------------
    if (operationMode === 'read-only') {
      if (existingTables.includes('slots')) {
        console.log('\n--> [3] Inspecting Parking Bays in public.slots...');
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
          console.log(`    ✓ Category ${row.category}: ${row.total} bays (${row.occupied || 0} occupied, ${row.vacant || 0} vacant)`);
        }
      } else {
        console.log('\n--> [3] Parking Bays: public.slots table not yet created.');
      }

      console.log('\n--> [4] Verifying Read-Only Transaction Engine...');
      await client.query('BEGIN READ ONLY;');
      const txTest = await client.query('SELECT txid_current_if_assigned() as txid, NOW() as server_now;');
      await client.query('COMMIT;');
      console.log(`    ✓ Read-only transaction verified. Server time: ${txTest.rows[0].server_now.toISOString()}`);

      console.log('\n=================================================================');
      console.log('ℹ READ-ONLY AUDIT COMPLETE.');
      console.log('ℹ ZERO DDL and ZERO DML statements executed.');
      console.log('ℹ No tables created, no rows inserted, no existing data modified.');
      console.log('=================================================================');
      return;
    }

    // --------------------------------------------------------------------------
    // MODE: "apply-schema-migrations" (or part of "full-initialization")
    // --------------------------------------------------------------------------
    if (operationMode === 'apply-schema-migrations' || operationMode === 'full-initialization') {
      console.log('\n=================================================================');
      console.log('⚡ STEP A: EXECUTING SCHEMA DDL MIGRATIONS (TRANSACTIONAL)');
      console.log('=================================================================');

      // Migration 001
      console.log('\n--> [DDL-1] Applying Migration 001 (Initial Core Schema)...');
      const ddl1 = fs.readFileSync(path.join(__dirname, '..', 'migrations', '001_initial_schema.sql'), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(ddl1);
        await client.query('COMMIT');
        console.log('    ✓ Migration 001 committed successfully.');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration 001 failed and was rolled back: ${err.message}`);
      }

      // Migration 002
      console.log('\n--> [DDL-2] Applying Migration 002 (Vehicle Registration Workflow DDL)...');
      const ddl2 = fs.readFileSync(path.join(__dirname, '..', 'migrations', '002_vehicle_registration_workflow.sql'), 'utf8');
      await client.query('BEGIN');
      try {
        await client.query(ddl2);
        await client.query('COMMIT');
        console.log('    ✓ Migration 002 committed successfully.');
      } catch (err) {
        await client.query('ROLLBACK');
        throw new Error(`Migration 002 failed and was rolled back: ${err.message}`);
      }

      // Post-DDL Verification
      console.log('\n--> [DDL-Audit] Verifying All 11 Tables in information_schema...');
      const postTables = (await client.query(`
        SELECT table_name FROM information_schema.tables WHERE table_schema = 'public';
      `)).rows.map(r => r.table_name);
      
      for (const req of REQUIRED_TABLES) {
        if (!postTables.includes(req)) {
          throw new Error(`Post-migration audit failed: missing expected table public.${req}`);
        }
        console.log(`    ✓ Table verified: public.${req}`);
      }
      console.log('    ✓ All 11 tables verified present in public schema.');
    }

    // --------------------------------------------------------------------------
    // MODE: "seed-parking-slots" (or part of "full-initialization")
    // --------------------------------------------------------------------------
    if (operationMode === 'seed-parking-slots' || operationMode === 'full-initialization') {
      console.log('\n=================================================================');
      console.log('⚡ STEP B: SEEDING DEFAULT PARKING SLOTS (28 BAYS)');
      console.log('=================================================================');

      // Confirm public.slots exists
      const hasSlots = (await client.query(`
        SELECT 1 FROM information_schema.tables WHERE table_schema = 'public' AND table_name = 'slots';
      `)).rows.length > 0;
      if (!hasSlots) {
        throw new Error('Cannot seed parking slots: public.slots table does not exist. Run apply-schema-migrations first.');
      }

      const countRes = await client.query('SELECT COUNT(*) as count FROM slots;');
      let slotCount = parseInt(countRes.rows[0].count, 10);

      if (slotCount === 0) {
        console.log('    ⚡ Slot table is empty (0 bays). Seeding 28 bays in transaction...');
        await client.query('BEGIN');
        try {
          // 12 Two-Wheeler bays (Zone A)
          for (let i = 1; i <= 12; i++) {
            const slotId = `2W-${String(i).padStart(2, '0')}`;
            await client.query(
              `INSERT INTO slots (slot_id, category, zone, is_occupied, current_session_id, sensor_status, hardware_esp32_id)
               VALUES ($1, '2W', 'Zone A (Two-Wheelers)', 0, NULL, 'ONLINE', $2)
               ON CONFLICT (slot_id) DO NOTHING;`,
              [slotId, `ESP32-NODE-2W-${i}`]
            );
          }
          // 16 Four-Wheeler bays (Zone B)
          for (let i = 1; i <= 16; i++) {
            const slotId = `4W-${String(i).padStart(2, '0')}`;
            await client.query(
              `INSERT INTO slots (slot_id, category, zone, is_occupied, current_session_id, sensor_status, hardware_esp32_id)
               VALUES ($1, '4W', 'Zone B (Four-Wheelers)', 0, NULL, 'ONLINE', $2)
               ON CONFLICT (slot_id) DO NOTHING;`,
              [slotId, `ESP32-NODE-4W-${i}`]
            );
          }
          await client.query('COMMIT');
          console.log('    ✓ Transaction committed: 28 parking bays seeded.');
        } catch (seedErr) {
          await client.query('ROLLBACK');
          throw new Error(`Slot seeding failed and was rolled back: ${seedErr.message}`);
        }
      } else {
        console.log(`    ✓ Existing slot records detected (${slotCount} bays). Seeding safely skipped.`);
        console.log('    ✓ ON CONFLICT DO NOTHING guarantee preserved: zero rows overwritten.');
      }

      // Verify slot totals
      const twoW = (await client.query("SELECT COUNT(*) as c FROM slots WHERE category = '2W';")).rows[0].c;
      const fourW = (await client.query("SELECT COUNT(*) as c FROM slots WHERE category = '4W';")).rows[0].c;
      console.log(`    ✓ Verification: ${twoW} Two-Wheeler bays (Zone A) | ${fourW} Four-Wheeler bays (Zone B)`);
      if (parseInt(twoW, 10) !== 12 || parseInt(fourW, 10) !== 16) {
        throw new Error(`Slot count mismatch: expected 12 2W and 16 4W, got ${twoW} and ${fourW}`);
      }

      // Concurrency Lock Test
      console.log('\n--> [Lock-Test] Testing Atomic Concurrency Lock (FOR UPDATE)...');
      await client.query('BEGIN');
      const lockRes = await client.query(
        "SELECT slot_id, category, zone FROM slots WHERE is_occupied = 0 ORDER BY slot_id ASC LIMIT 1 FOR UPDATE;"
      );
      if (lockRes.rows.length > 0) {
        console.log(`    ✓ Acquired row lock on vacant bay: ${lockRes.rows[0].slot_id} (${lockRes.rows[0].zone})`);
      }
      await client.query('COMMIT');

      // Rollback Isolation Test
      console.log('\n--> [Rollback-Test] Testing Transaction Rollback Isolation...');
      await client.query('BEGIN');
      await client.query("UPDATE slots SET sensor_status = 'TEST_LOCK_ISOLATION' WHERE slot_id = '2W-01';");
      await client.query('ROLLBACK');
      const rbCheck = await client.query("SELECT sensor_status FROM slots WHERE slot_id = '2W-01';");
      if (rbCheck.rows[0].sensor_status === 'TEST_LOCK_ISOLATION') {
        throw new Error('Rollback test failed: test status was persisted!');
      }
      console.log('    ✓ Rollback isolation verified: test update reverted cleanly with zero residue.');
    }

    console.log('\n=================================================================');
    console.log(`🎉 OPERATION [${operationMode.toUpperCase()}] COMPLETED SUCCESSFULLY!`);
    console.log('=================================================================\n');

  } finally {
    client.release();
    await pool.end();
  }
}

run().catch((err) => {
  console.error('\n❌ OPERATION FAILED:', err.message);
  process.exit(1);
});
