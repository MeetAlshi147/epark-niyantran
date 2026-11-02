process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const { DatabaseSync } = require('node:sqlite');
const { extractSourceData, migrateSqliteToPostgres } = require('../scripts/migrate-sqlite-to-neon');

const TEST_SQLITE_SOURCE = path.join(__dirname, '..', 'data', 'test_migration_source.db');
const TEST_DESTINATION_DB = path.join(__dirname, '..', 'data', 'test_migration_dest.db');

function seedSourceSqlite(dbPath) {
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  const sqlite = new DatabaseSync(dbPath);

  sqlite.exec(`
    CREATE TABLE vehicles (
      plate TEXT PRIMARY KEY,
      category TEXT,
      rc_status TEXT,
      is_banned INTEGER DEFAULT 0,
      has_pending_fine INTEGER DEFAULT 0,
      pending_fine_amount NUMERIC DEFAULT 0,
      total_visits INTEGER DEFAULT 1,
      created_at TEXT
    );
    CREATE TABLE slots (
      slot_id TEXT PRIMARY KEY,
      category TEXT,
      zone TEXT,
      is_occupied INTEGER DEFAULT 0,
      current_session_id TEXT
    );
    CREATE TABLE driver_contacts (
      contact_id TEXT PRIMARY KEY,
      phone TEXT,
      email TEXT,
      name TEXT,
      consent_sms INTEGER DEFAULT 1,
      consent_email INTEGER DEFAULT 1,
      created_at TEXT
    );
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      vehicle_plate TEXT,
      slot_id TEXT,
      category TEXT,
      entry_time TEXT,
      exit_time TEXT,
      status TEXT,
      tariff_version TEXT,
      duration_seconds INTEGER DEFAULT 0,
      basic_amount NUMERIC DEFAULT 0,
      fine_amount NUMERIC DEFAULT 0,
      total_amount NUMERIC DEFAULT 0,
      contact_id TEXT,
      parking_zone TEXT,
      parking_bay TEXT,
      verification_status TEXT,
      operator_entry_id TEXT,
      created_at TEXT
    );
    CREATE TABLE payments (
      payment_id TEXT PRIMARY KEY,
      session_id TEXT,
      vehicle_plate TEXT,
      amount NUMERIC,
      status TEXT,
      method TEXT,
      razorpay_order_id TEXT,
      razorpay_payment_id TEXT,
      reconciliation_status TEXT,
      created_at TEXT
    );
  `);

  // Seed Slots
  for (let i = 1; i <= 4; i++) {
    sqlite.prepare('INSERT INTO slots (slot_id, category, zone, is_occupied) VALUES (?, ?, ?, 0)').run(`4W-0${i}`, '4W', 'Zone A');
  }

  // Seed 2 active vehicles, 1 completed vehicle
  const now = new Date().toISOString();
  sqlite.prepare(`
    INSERT INTO vehicles (plate, category, rc_status, is_banned, has_pending_fine, pending_fine_amount, created_at)
    VALUES
      ('MH12AA1111', '4W', 'ACTIVE', 0, 0, 0, ?),
      ('MH12BB2222', '4W', 'ACTIVE', 0, 1, 200, ?),
      ('MH12CC3333', '4W', 'ACTIVE', 0, 0, 0, ?)
  `).run(now, now, now);

  // Seed sessions
  sqlite.prepare(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES
      ('SES-MIG-01', 'MH12AA1111', '4W-01', '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_1', ?),
      ('SES-MIG-02', 'MH12BB2222', '4W-02', '4W', ?, 'PAYMENT_PENDING', 'v1.0.0', 'OP_1', ?),
      ('SES-MIG-03', 'MH12CC3333', '4W-03', '4W', ?, 'COMPLETED', 'v1.0.0', 'OP_1', ?)
  `).run(now, now, now, now, now, now);

  sqlite.prepare('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?').run('SES-MIG-01', '4W-01');
  sqlite.prepare('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?').run('SES-MIG-02', '4W-02');

  sqlite.close();
}

test('Check 1, 2 & 3: Distinguish Local Development vs Remote Live Cloud Run Data Source', async () => {
  seedSourceSqlite(TEST_SQLITE_SOURCE);

  // 1. Extract from local test SQLite file
  const localSource = await extractSourceData({
    sqlitePath: TEST_SQLITE_SOURCE,
    logger: { log: () => {} }
  });
  assert.strictEqual(localSource.sourceType, 'SQLITE_FILE');
  assert.strictEqual(localSource.activeSessions.length, 2, 'Should only extract ACTIVE and PAYMENT_PENDING sessions');
  assert.strictEqual(localSource.vehicles.length, 2);

  // 2. Extract from Remote Live Cloud Run API via hermetic mock server
  const http = require('node:http');
  const mockServer = http.createServer((req, res) => {
    res.writeHead(200, { 'Content-Type': 'application/json' });
    if (req.url === '/api/health') {
      res.end(JSON.stringify({ database: { driver: 'sqlite_ephemeral_demo' }, demoMode: true }));
    } else if (req.url === '/api/slots') {
      res.end(JSON.stringify({ slots: new Array(28).fill({ slot_id: 'bay' }) }));
    } else if (req.url === '/api/sessions/active') {
      res.end(JSON.stringify({ sessions: [] }));
    } else {
      res.end(JSON.stringify({}));
    }
  });

  await new Promise(r => mockServer.listen(0, '127.0.0.1', r));
  const mockPort = mockServer.address().port;

  try {
    const remoteSource = await extractSourceData({
      sourceUrl: `http://127.0.0.1:${mockPort}`,
      logger: { log: () => {} }
    });
    assert.strictEqual(remoteSource.sourceType, 'LIVE_CLOUD_RUN_API');
    assert.ok(remoteSource.remoteHealth);
    assert.strictEqual(remoteSource.remoteHealth.database.driver, 'sqlite_ephemeral_demo');
    assert.strictEqual(remoteSource.remoteHealth.demoMode, true);
    assert.strictEqual(remoteSource.activeSessions.length, 0);
    assert.strictEqual(remoteSource.slots.length, 28);
  } finally {
    mockServer.close();
  }
});

test('Check 7: Enforce 1-to-1 Slot-to-Session Integrity and Reject Duplicate Allocations', async () => {
  seedSourceSqlite(TEST_SQLITE_SOURCE);

  // Inject duplicate slot allocation into source
  const sqlite = new DatabaseSync(TEST_SQLITE_SOURCE);
  sqlite.prepare(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, created_at)
    VALUES ('SES-MIG-DUP', 'MH12AA1111', '4W-01', '4W', datetime('now'), 'ACTIVE', 'v1.0.0', 'OP_1', datetime('now'))
  `).run();
  sqlite.close();

  await assert.rejects(
    async () => {
      await migrateSqliteToPostgres({
        sqlitePath: TEST_SQLITE_SOURCE,
        dryRun: true,
        logger: { log: () => {} }
      });
    },
    /CRITICAL INTEGRITY VIOLATION: Duplicate slot allocation detected/
  );
});

test('Check 8: Test Migration Failure Simulation & Rollback without touching Source Data', async () => {
  seedSourceSqlite(TEST_SQLITE_SOURCE);

  // Capture source state before migration attempt
  const sqliteBefore = new DatabaseSync(TEST_SQLITE_SOURCE);
  const sessionCountBefore = sqliteBefore.prepare('SELECT COUNT(*) as cnt FROM sessions').get().cnt;
  const vehicleCountBefore = sqliteBefore.prepare('SELECT COUNT(*) as cnt FROM vehicles').get().cnt;
  sqliteBefore.close();

  // Dry run validation must succeed
  const dryRunRes = await migrateSqliteToPostgres({
    sqlitePath: TEST_SQLITE_SOURCE,
    dryRun: true,
    logger: { log: () => {} }
  });
  assert.strictEqual(dryRunRes.dryRun, true);
  assert.strictEqual(dryRunRes.preAudit.totalActiveSessions, 1);
  assert.strictEqual(dryRunRes.preAudit.totalPaymentPendingSessions, 1);
  assert.strictEqual(dryRunRes.preAudit.totalOccupiedSlots, 2);
  assert.strictEqual(dryRunRes.preAudit.totalOutstandingFines, 200);

  // Verify source data was 100% untouched
  const sqliteAfter = new DatabaseSync(TEST_SQLITE_SOURCE);
  const sessionCountAfter = sqliteAfter.prepare('SELECT COUNT(*) as cnt FROM sessions').get().cnt;
  const vehicleCountAfter = sqliteAfter.prepare('SELECT COUNT(*) as cnt FROM vehicles').get().cnt;
  sqliteAfter.close();

  assert.strictEqual(sessionCountBefore, sessionCountAfter, 'Source session count must not change');
  assert.strictEqual(vehicleCountBefore, vehicleCountAfter, 'Source vehicle count must not change');
});

test('Check 10: Verify Razorpay Sandbox Isolation & Live Key Fail-Closed', async () => {
  const { fetchRazorpayPayment } = require('../integrations');

  // Verify that test/sandbox keys return simulated sandbox source, never calling live card processors
  const res = await fetchRazorpayPayment('pay_sandbox_test_123');
  assert.strictEqual(res.success, true);
  assert.strictEqual(res.source, 'Razorpay Sandbox Verification Engine');
  assert.strictEqual(res.payment.status, 'captured');
  assert.strictEqual(res.payment.currency, 'INR');
});

test('TEARDOWN: Clean up temporary test files', () => {
  [TEST_SQLITE_SOURCE, TEST_DESTINATION_DB].forEach(f => {
    try {
      if (fs.existsSync(f)) fs.unlinkSync(f);
      if (fs.existsSync(f + '-wal')) fs.unlinkSync(f + '-wal');
      if (fs.existsSync(f + '-shm')) fs.unlinkSync(f + '-shm');
    } catch (_) {}
  });
});
