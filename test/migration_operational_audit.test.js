process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const fs = require('node:fs');
const path = require('node:path');
const http = require('node:http');
const crypto = require('node:crypto');
const { DatabaseSync } = require('node:sqlite');
const {
  extractSourceData,
  validateSourceIntegrity,
  validateSqliteSchema,
  migrateSqliteToPostgres,
  redactPhone,
  redactEmail,
  redactUrl
} = require('../scripts/migrate-sqlite-to-neon');

const TEST_SQLITE_SOURCE = path.join(__dirname, '..', 'data', 'test_migration_source.db');
const TEST_CORRUPT_SOURCE = path.join(__dirname, '..', 'data', 'test_migration_corrupt.db');

/**
 * Creates an in-memory PostgreSQL simulator that tracks tables,
 * transactions (BEGIN, COMMIT, ROLLBACK), and destination reconciliation.
 */
function createMockPgPool(initialData = {}) {
  const state = {
    slots: JSON.parse(JSON.stringify(initialData.slots || [
      { slot_id: '4W-01', category: '4W', zone: 'Zone A', is_occupied: 0, current_session_id: null },
      { slot_id: '4W-02', category: '4W', zone: 'Zone A', is_occupied: 0, current_session_id: null },
      { slot_id: '4W-03', category: '4W', zone: 'Zone A', is_occupied: 0, current_session_id: null },
      { slot_id: '4W-04', category: '4W', zone: 'Zone A', is_occupied: 0, current_session_id: null },
      { slot_id: '2W-01', category: '2W', zone: 'Zone B', is_occupied: 0, current_session_id: null }
    ])),
    vehicles: JSON.parse(JSON.stringify(initialData.vehicles || [])),
    driver_contacts: JSON.parse(JSON.stringify(initialData.driver_contacts || [])),
    sessions: JSON.parse(JSON.stringify(initialData.sessions || [])),
    payments: JSON.parse(JSON.stringify(initialData.payments || [])),
    audit_events: JSON.parse(JSON.stringify(initialData.audit_events || []))
  };

  let checkpoint = null;
  let inTransaction = false;

  const client = {
    query: async (sql, params = []) => {
      const trimmed = sql.trim();
      if (trimmed === 'BEGIN') {
        inTransaction = true;
        checkpoint = JSON.parse(JSON.stringify(state));
        return { rows: [], rowCount: 0 };
      }
      if (trimmed === 'COMMIT') {
        inTransaction = false;
        checkpoint = null;
        return { rows: [], rowCount: 0 };
      }
      if (trimmed === 'ROLLBACK') {
        if (checkpoint) {
          Object.assign(state, JSON.parse(JSON.stringify(checkpoint)));
        }
        inTransaction = false;
        checkpoint = null;
        return { rows: [], rowCount: 0 };
      }

      // Check slot existence: SELECT slot_id FROM slots WHERE slot_id = ANY($1)
      if (trimmed.includes('SELECT slot_id FROM slots WHERE slot_id = ANY($1)')) {
        const slotIds = params[0] || [];
        const matching = state.slots.filter(s => slotIds.includes(s.slot_id)).map(s => ({ slot_id: s.slot_id }));
        return { rows: matching, rowCount: matching.length };
      }

      // INSERT INTO vehicles
      if (trimmed.startsWith('INSERT INTO vehicles')) {
        const [plate, category, owner_name, phone, make_model, color, rc_status, is_banned, ban_until, has_pending_fine, pending_fine_amount, vehicle_class, fuel_type, registration_state, verification_provider, created_at, updated_at] = params;
        const existingIdx = state.vehicles.findIndex(v => v.plate === plate);
        const record = { plate, category, owner_name, phone, make_model, color, rc_status, is_banned, ban_until, has_pending_fine, pending_fine_amount, vehicle_class, fuel_type, registration_state, verification_provider, created_at, updated_at };
        if (existingIdx >= 0) {
          state.vehicles[existingIdx] = record;
        } else {
          state.vehicles.push(record);
        }
        return { rows: [], rowCount: 1 };
      }

      // INSERT INTO driver_contacts
      if (trimmed.startsWith('INSERT INTO driver_contacts')) {
        const [contact_id, phone, email, mobile_verified, email_verified, mobile_verified_at, email_verified_at, consent_timestamp, created_at, updated_at] = params;
        const existingIdx = state.driver_contacts.findIndex(c => c.contact_id === contact_id);
        const record = { contact_id, phone, email, mobile_verified, email_verified, mobile_verified_at, email_verified_at, consent_timestamp, created_at, updated_at };
        if (existingIdx >= 0) {
          state.driver_contacts[existingIdx] = record;
        } else {
          state.driver_contacts.push(record);
        }
        return { rows: [], rowCount: 1 };
      }

      // INSERT INTO sessions
      if (trimmed.startsWith('INSERT INTO sessions')) {
        const [session_id, vehicle_plate, slot_id, category, entry_time, exit_time, status, tariff_version, duration_seconds, tier_label, basic_amount, fine_amount, total_amount, agency_share, facility_share, operator_entry_id, operator_exit_id, five_min_reminder_sent, contact_id, parking_zone, parking_bay, verification_status, created_at] = params;
        const existingIdx = state.sessions.findIndex(s => s.session_id === session_id);
        const record = { session_id, vehicle_plate, slot_id, category, entry_time, exit_time, status, tariff_version, duration_seconds, tier_label, basic_amount, fine_amount, total_amount, agency_share, facility_share, operator_entry_id, operator_exit_id, five_min_reminder_sent, contact_id, parking_zone, parking_bay, verification_status, created_at };
        if (existingIdx >= 0) {
          state.sessions[existingIdx] = record;
        } else {
          state.sessions.push(record);
        }
        return { rows: [], rowCount: 1 };
      }

      // UPDATE slots SET is_occupied = 1, current_session_id = $1 WHERE slot_id = $2
      if (trimmed.startsWith('UPDATE slots')) {
        const [sessionId, slotId] = params;
        const slot = state.slots.find(s => s.slot_id === slotId);
        if (slot) {
          slot.is_occupied = 1;
          slot.current_session_id = sessionId;
        }
        return { rows: [], rowCount: slot ? 1 : 0 };
      }

      // INSERT INTO payments
      if (trimmed.startsWith('INSERT INTO payments')) {
        const [payment_id, session_id, vehicle_plate, provider_ref, amount, status, method, confirmation_timestamp, reconciliation_status, signature_hash] = params;
        const existingIdx = state.payments.findIndex(p => p.payment_id === payment_id);
        const record = { payment_id, session_id, vehicle_plate, provider_ref, amount, status, method, confirmation_timestamp, reconciliation_status, signature_hash };
        if (existingIdx >= 0) {
          state.payments[existingIdx] = record;
        } else {
          state.payments.push(record);
        }
        return { rows: [], rowCount: 1 };
      }

      // INSERT INTO audit_events
      if (trimmed.startsWith('INSERT INTO audit_events')) {
        const [audit_id, reason, timestamp] = [params[0], params[1], params[2]];
        state.audit_events.push({ audit_id, entity_type: 'CUTOVER', entity_id: 'MIGRATION', action: 'SQLITE_TO_POSTGRES_IMPORT', operator_id: 'SYSTEM_MIGRATOR', old_value: 'SQLITE', new_value: 'POSTGRESQL', reason, timestamp });
        return { rows: [], rowCount: 1 };
      }

      // SELECT session for reconciliation
      if (trimmed.includes('FROM sessions WHERE session_id = $1')) {
        const match = state.sessions.find(s => s.session_id === params[0]);
        return { rows: match ? [match] : [], rowCount: match ? 1 : 0 };
      }

      // SELECT slot for reconciliation
      if (trimmed.includes('FROM slots WHERE slot_id = $1')) {
        const match = state.slots.find(s => s.slot_id === params[0]);
        return { rows: match ? [match] : [], rowCount: match ? 1 : 0 };
      }

      // SELECT vehicle for reconciliation
      if (trimmed.includes('FROM vehicles WHERE plate = $1')) {
        const match = state.vehicles.find(v => v.plate === params[0]);
        return { rows: match ? [match] : [], rowCount: match ? 1 : 0 };
      }

      // SELECT payment for reconciliation
      if (trimmed.includes('FROM payments WHERE payment_id = $1')) {
        const match = state.payments.find(p => p.payment_id === params[0]);
        return { rows: match ? [match] : [], rowCount: match ? 1 : 0 };
      }

      // Orphaned sessions check
      if (trimmed.includes('LEFT JOIN vehicles v ON s.vehicle_plate = v.plate WHERE v.plate IS NULL')) {
        const orphaned = state.sessions.filter(s => ['ACTIVE', 'PAYMENT_PENDING'].includes(s.status) && !state.vehicles.some(v => v.plate === s.vehicle_plate));
        return { rows: orphaned, rowCount: orphaned.length };
      }

      const normalized = trimmed.replace(/\s+/g, ' ');
      // Post-audit queries
      if (normalized.includes('SELECT status, COUNT(*) as cnt FROM sessions')) {
        const counts = {};
        state.sessions.filter(s => ['ACTIVE', 'PAYMENT_PENDING'].includes(s.status)).forEach(s => {
          counts[s.status] = (counts[s.status] || 0) + 1;
        });
        const rows = Object.entries(counts).map(([status, cnt]) => ({ status, cnt }));
        return { rows, rowCount: rows.length };
      }
      if (trimmed.includes('FROM slots WHERE is_occupied = 1')) {
        const cnt = state.slots.filter(s => s.is_occupied === 1).length;
        return { rows: [{ cnt }], rowCount: 1 };
      }
      if (trimmed.includes('FROM vehicles')) {
        const cnt = state.vehicles.length;
        const fines = state.vehicles.reduce((sum, v) => sum + (Number(v.pending_fine_amount) || 0), 0);
        return { rows: [{ cnt, fines }], rowCount: 1 };
      }

      return { rows: [], rowCount: 0 };
    },
    release: () => {}
  };

  return {
    connect: async () => client,
    end: async () => {},
    getState: () => state
  };
}

function seedSourceSqlite(dbPath) {
  if (fs.existsSync(dbPath)) fs.unlinkSync(dbPath);
  const sqlite = new DatabaseSync(dbPath);

  sqlite.exec(`
    CREATE TABLE vehicles (
      plate TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      owner_name TEXT,
      phone TEXT,
      make_model TEXT,
      color TEXT,
      rc_status TEXT DEFAULT 'ACTIVE',
      is_banned INTEGER DEFAULT 0,
      ban_until TEXT,
      has_pending_fine INTEGER DEFAULT 0,
      pending_fine_amount NUMERIC DEFAULT 0,
      vehicle_class TEXT,
      fuel_type TEXT,
      registration_state TEXT,
      verification_provider TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT
    );
    CREATE TABLE slots (
      slot_id TEXT PRIMARY KEY,
      category TEXT NOT NULL,
      zone TEXT NOT NULL,
      is_occupied INTEGER DEFAULT 0,
      current_session_id TEXT,
      sensor_status TEXT DEFAULT 'ONLINE',
      hardware_esp32_id TEXT
    );
    CREATE TABLE driver_contacts (
      contact_id TEXT PRIMARY KEY,
      phone TEXT NOT NULL,
      email TEXT,
      mobile_verified INTEGER DEFAULT 0,
      email_verified INTEGER DEFAULT 0,
      mobile_verified_at TEXT,
      email_verified_at TEXT,
      consent_timestamp TEXT,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE sessions (
      session_id TEXT PRIMARY KEY,
      vehicle_plate TEXT NOT NULL,
      slot_id TEXT NOT NULL,
      category TEXT NOT NULL,
      entry_time TEXT NOT NULL,
      exit_time TEXT,
      status TEXT NOT NULL,
      tariff_version TEXT NOT NULL,
      duration_seconds INTEGER DEFAULT 0,
      tier_label TEXT,
      basic_amount NUMERIC DEFAULT 0,
      fine_amount NUMERIC DEFAULT 0,
      total_amount NUMERIC DEFAULT 0,
      agency_share NUMERIC DEFAULT 0,
      facility_share NUMERIC DEFAULT 0,
      operator_entry_id TEXT NOT NULL,
      operator_exit_id TEXT,
      five_min_reminder_sent INTEGER DEFAULT 0,
      contact_id TEXT,
      parking_zone TEXT,
      parking_bay TEXT,
      verification_status TEXT DEFAULT 'UNVERIFIED',
      created_at TEXT NOT NULL
    );
    CREATE TABLE payments (
      payment_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      vehicle_plate TEXT NOT NULL,
      provider_ref TEXT,
      amount NUMERIC NOT NULL,
      status TEXT NOT NULL,
      method TEXT NOT NULL,
      confirmation_timestamp TEXT,
      reconciliation_status TEXT DEFAULT 'VERIFIED',
      signature_hash TEXT
    );
  `);

  // Seed Slots
  for (let i = 1; i <= 4; i++) {
    sqlite.prepare('INSERT INTO slots (slot_id, category, zone, is_occupied) VALUES (?, ?, ?, 0)').run(`4W-0${i}`, '4W', 'Zone A');
  }

  // Seed Contacts
  sqlite.prepare(`
    INSERT INTO driver_contacts (contact_id, phone, email, created_at, updated_at)
    VALUES ('CNT-001', '+919823012345', 'driver@example.com', datetime('now'), datetime('now'))
  `).run();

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
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, contact_id, basic_amount, fine_amount, total_amount, created_at)
    VALUES
      ('SES-MIG-01', 'MH12AA1111', '4W-01', '4W', ?, 'ACTIVE', 'v1.0.0', 'OP_1', 'CNT-001', 0, 0, 0, ?),
      ('SES-MIG-02', 'MH12BB2222', '4W-02', '4W', ?, 'PAYMENT_PENDING', 'v1.0.0', 'OP_1', null, 100, 200, 300, ?),
      ('SES-MIG-03', 'MH12CC3333', '4W-03', '4W', ?, 'COMPLETED', 'v1.0.0', 'OP_1', null, 50, 0, 50, ?)
  `).run(now, now, now, now, now, now);

  // Seed payment for payment-pending session
  sqlite.prepare(`
    INSERT INTO payments (payment_id, session_id, vehicle_plate, provider_ref, amount, status, method, reconciliation_status)
    VALUES ('PAY-MIG-02', 'SES-MIG-02', 'MH12BB2222', 'pay_mock_123', 300, 'SUCCESS', 'razorpay', 'VERIFIED')
  `).run();

  sqlite.prepare('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?').run('SES-MIG-01', '4W-01');
  sqlite.prepare('UPDATE slots SET is_occupied = 1, current_session_id = ? WHERE slot_id = ?').run('SES-MIG-02', '4W-02');

  sqlite.close();
}

// ==============================================================================
// TEST SUITE: Pre-Cutover SQLite-to-Neon Migration & Integrity Validation
// ==============================================================================

test('Phase 2 Requirement 1: SQLite Read-Only Enforcement', async () => {
  seedSourceSqlite(TEST_SQLITE_SOURCE);
  const readOnlySqlite = new DatabaseSync(TEST_SQLITE_SOURCE, { readOnly: true });

  assert.throws(() => {
    readOnlySqlite.exec("INSERT INTO slots (slot_id, category, zone) VALUES ('99', '4W', 'Z')");
  }, /attempt to write a readonly database/);

  readOnlySqlite.close();
});

test('Phase 2 Requirement 5: Reject Missing Source Tables Fail-Closed', async () => {
  if (fs.existsSync(TEST_CORRUPT_SOURCE)) fs.unlinkSync(TEST_CORRUPT_SOURCE);
  const corruptDb = new DatabaseSync(TEST_CORRUPT_SOURCE);
  // Create tables missing 'sessions' table
  corruptDb.exec(`
    CREATE TABLE vehicles (plate TEXT PRIMARY KEY, category TEXT, rc_status TEXT, is_banned INTEGER, has_pending_fine INTEGER, pending_fine_amount NUMERIC);
    CREATE TABLE slots (slot_id TEXT PRIMARY KEY, category TEXT, zone TEXT, is_occupied INTEGER);
    CREATE TABLE payments (payment_id TEXT PRIMARY KEY, session_id TEXT, vehicle_plate TEXT, amount NUMERIC, status TEXT, method TEXT);
    CREATE TABLE driver_contacts (contact_id TEXT PRIMARY KEY, phone TEXT);
  `);
  corruptDb.close();

  await assert.rejects(
    async () => {
      await extractSourceData({ sqlitePath: TEST_CORRUPT_SOURCE, logger: { log: () => {} } });
    },
    /MISSING_SOURCE_SCHEMA_ELEMENT: Required table "sessions" is missing/
  );
});

test('Phase 2 Requirement 5: Reject Missing Required Columns Fail-Closed', async () => {
  if (fs.existsSync(TEST_CORRUPT_SOURCE)) fs.unlinkSync(TEST_CORRUPT_SOURCE);
  const corruptDb = new DatabaseSync(TEST_CORRUPT_SOURCE);
  // 'sessions' table missing 'vehicle_plate'
  corruptDb.exec(`
    CREATE TABLE sessions (session_id TEXT PRIMARY KEY, slot_id TEXT, category TEXT, entry_time TEXT, status TEXT, tariff_version TEXT, total_amount NUMERIC);
    CREATE TABLE vehicles (plate TEXT PRIMARY KEY, category TEXT, rc_status TEXT, is_banned INTEGER, has_pending_fine INTEGER, pending_fine_amount NUMERIC);
    CREATE TABLE slots (slot_id TEXT PRIMARY KEY, category TEXT, zone TEXT, is_occupied INTEGER);
    CREATE TABLE payments (payment_id TEXT PRIMARY KEY, session_id TEXT, vehicle_plate TEXT, amount NUMERIC, status TEXT, method TEXT);
    CREATE TABLE driver_contacts (contact_id TEXT PRIMARY KEY, phone TEXT);
  `);
  corruptDb.close();

  await assert.rejects(
    async () => {
      await extractSourceData({ sqlitePath: TEST_CORRUPT_SOURCE, logger: { log: () => {} } });
    },
    /MISSING_SOURCE_SCHEMA_ELEMENT: Required column "vehicle_plate" is missing/
  );
});

test('Phase 2 Requirement 3, 4 & 9: Consistent Authenticated Remote Cloud Run Export & Checksum', async () => {
  const exportPayload = {
    version: '2.0.0',
    slots: [{ slot_id: '4W-01', category: '4W', zone: 'Zone A', is_occupied: 0 }],
    vehicles: [{ plate: 'MH12AA1111', category: '4W', rc_status: 'ACTIVE', is_banned: 0, has_pending_fine: 0, pending_fine_amount: 0 }],
    sessions: [{ session_id: 'SES-01', vehicle_plate: 'MH12AA1111', slot_id: '4W-01', category: '4W', status: 'ACTIVE', entry_time: '2026-11-03T00:00:00Z', tariff_version: 'v1.0.0', total_amount: 0 }],
    payments: [],
    driver_contacts: []
  };

  const integrityPayload = JSON.stringify({
    slots: exportPayload.slots,
    vehicles: exportPayload.vehicles,
    sessions: exportPayload.sessions,
    payments: exportPayload.payments,
    driver_contacts: exportPayload.driver_contacts
  });
  exportPayload.checksumSha256 = crypto.createHash('sha256').update(integrityPayload).digest('hex');

  const mockServer = http.createServer((req, res) => {
    // Require admin key
    if (req.headers['x-admin-key'] !== 'valid_secret_key') {
      res.writeHead(401, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify({ success: false, error: 'Unauthorized' }));
    }
    if (req.url === '/api/export') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      return res.end(JSON.stringify(exportPayload));
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise(r => mockServer.listen(0, '127.0.0.1', r));
  const port = mockServer.address().port;

  try {
    // 1. Rejects unauthenticated request
    await assert.rejects(
      async () => {
        await extractSourceData({
          sourceUrl: `http://127.0.0.1:${port}`,
          adminApiKey: 'wrong_key',
          logger: { log: () => {} }
        });
      },
      /REMOTE_AUTH_ERROR/
    );

    // 2. Succeeds with valid admin key and verified checksum
    const result = await extractSourceData({
      sourceUrl: `http://127.0.0.1:${port}`,
      adminApiKey: 'valid_secret_key',
      logger: { log: () => {} }
    });
    assert.strictEqual(result.sourceType, 'LIVE_CLOUD_RUN_API');
    assert.strictEqual(result.activeSessions.length, 1);
    assert.strictEqual(result.vehicles.length, 1);
  } finally {
    mockServer.close();
  }
});

test('Phase 2 Requirement 8: Reject Incomplete Source Export Snapshots', async () => {
  const incompleteFile = path.join(__dirname, '..', 'data', 'incomplete_export.json');
  fs.writeFileSync(incompleteFile, JSON.stringify({
    sessions: [{ session_id: 'SES-01', status: 'ACTIVE' }]
    // missing slots, vehicles, etc.
  }));

  try {
    await assert.rejects(
      async () => {
        await extractSourceData({ exportJsonPath: incompleteFile, logger: { log: () => {} } });
      },
      /INCOMPLETE_SOURCE_EXPORT/
    );
  } finally {
    if (fs.existsSync(incompleteFile)) fs.unlinkSync(incompleteFile);
  }
});

test('Phase 3: Reject Duplicate Session IDs', () => {
  const badData = {
    activeSessions: [
      { session_id: 'SES-DUP', vehicle_plate: 'MH12A', slot_id: '4W-01', status: 'ACTIVE', total_amount: 0 },
      { session_id: 'SES-DUP', vehicle_plate: 'MH12B', slot_id: '4W-02', status: 'ACTIVE', total_amount: 0 }
    ],
    vehicles: [{ plate: 'MH12A' }, { plate: 'MH12B' }],
    slots: [{ slot_id: '4W-01' }, { slot_id: '4W-02' }],
    payments: [],
    contacts: []
  };

  assert.throws(
    () => validateSourceIntegrity(badData),
    /CRITICAL INTEGRITY VIOLATION: Duplicate session IDs detected/
  );
});

test('Phase 3: Reject Duplicate Slot Allocations', () => {
  const badData = {
    activeSessions: [
      { session_id: 'SES-01', vehicle_plate: 'MH12A', slot_id: '4W-01', status: 'ACTIVE', total_amount: 0 },
      { session_id: 'SES-02', vehicle_plate: 'MH12B', slot_id: '4W-01', status: 'ACTIVE', total_amount: 0 }
    ],
    vehicles: [{ plate: 'MH12A' }, { plate: 'MH12B' }],
    slots: [{ slot_id: '4W-01' }],
    payments: [],
    contacts: []
  };

  assert.throws(
    () => validateSourceIntegrity(badData),
    /CRITICAL INTEGRITY VIOLATION: Duplicate slot allocation detected/
  );
});

test('Phase 3: Reject Bidirectional Slot Reference Mismatches', () => {
  const badData = {
    activeSessions: [
      { session_id: 'SES-01', vehicle_plate: 'MH12A', slot_id: '4W-01', status: 'ACTIVE', total_amount: 0 }
    ],
    vehicles: [{ plate: 'MH12A' }],
    slots: [{ slot_id: '4W-01', current_session_id: 'SES-DIFFERENT' }],
    payments: [],
    contacts: []
  };

  assert.throws(
    () => validateSourceIntegrity(badData),
    /CRITICAL INTEGRITY VIOLATION: Slot 4W-01 current_session_id "SES-DIFFERENT" does not match active session "SES-01"/
  );
});

test('Phase 3: Reject Foreign Key Violations', () => {
  // 1. Session references non-existent vehicle
  assert.throws(
    () => validateSourceIntegrity({
      activeSessions: [{ session_id: 'SES-01', vehicle_plate: 'UNKNOWN_PLATE', slot_id: '4W-01', status: 'ACTIVE', total_amount: 0 }],
      vehicles: [{ plate: 'KNOWN_PLATE' }],
      slots: [{ slot_id: '4W-01' }],
      payments: [],
      contacts: []
    }),
    /Foreign key violation - Session SES-01 references vehicle UNKNOWN_PLATE which does not exist/
  );

  // 2. Session references non-existent slot
  assert.throws(
    () => validateSourceIntegrity({
      activeSessions: [{ session_id: 'SES-01', vehicle_plate: 'KNOWN_PLATE', slot_id: '4W-99', status: 'ACTIVE', total_amount: 0 }],
      vehicles: [{ plate: 'KNOWN_PLATE' }],
      slots: [{ slot_id: '4W-01' }],
      payments: [],
      contacts: []
    }),
    /Foreign key violation - Session SES-01 references slot 4W-99 which does not exist/
  );

  // 3. Payment references non-existent session
  assert.throws(
    () => validateSourceIntegrity({
      activeSessions: [{ session_id: 'SES-01', vehicle_plate: 'KNOWN_PLATE', slot_id: '4W-01', status: 'ACTIVE', total_amount: 0 }],
      vehicles: [{ plate: 'KNOWN_PLATE' }],
      slots: [{ slot_id: '4W-01' }],
      payments: [{ payment_id: 'PAY-01', session_id: 'SES-UNKNOWN', amount: 100, status: 'SUCCESS' }],
      contacts: []
    }),
    /Foreign key violation - Payment PAY-01 references non-existent active session/
  );
});

test('Phase 3: Reject Financial Amount and Status Mismatches', () => {
  // Negative amount
  assert.throws(
    () => validateSourceIntegrity({
      activeSessions: [{ session_id: 'SES-01', vehicle_plate: 'MH12A', slot_id: '4W-01', status: 'ACTIVE', basic_amount: -50, fine_amount: 0, total_amount: -50 }],
      vehicles: [{ plate: 'MH12A' }],
      slots: [{ slot_id: '4W-01' }],
      payments: [],
      contacts: []
    }),
    /Negative or NaN financial amount/
  );

  // Arithmetic mismatch
  assert.throws(
    () => validateSourceIntegrity({
      activeSessions: [{ session_id: 'SES-01', vehicle_plate: 'MH12A', slot_id: '4W-01', status: 'ACTIVE', basic_amount: 100, fine_amount: 50, total_amount: 500 }],
      vehicles: [{ plate: 'MH12A' }],
      slots: [{ slot_id: '4W-01' }],
      payments: [],
      contacts: []
    }),
    /Amount mismatch for session SES-01/
  );

  // Invalid session status
  assert.throws(
    () => validateSourceIntegrity({
      activeSessions: [{ session_id: 'SES-01', vehicle_plate: 'MH12A', slot_id: '4W-01', status: 'UNKNOWN_STATUS', total_amount: 0 }],
      vehicles: [{ plate: 'MH12A' }],
      slots: [{ slot_id: '4W-01' }],
      payments: [],
      contacts: []
    }),
    /Invalid session status "UNKNOWN_STATUS"/
  );
});

test('Phase 4: Reject Missing Destination Slots and Rollback', async () => {
  seedSourceSqlite(TEST_SQLITE_SOURCE);
  // Destination mock only has 4W-01, missing 4W-02 which is required by SES-MIG-02
  const mockPool = createMockPgPool({
    slots: [{ slot_id: '4W-01', category: '4W', zone: 'Zone A', is_occupied: 0, current_session_id: null }]
  });

  await assert.rejects(
    async () => {
      await migrateSqliteToPostgres({
        sqlitePath: TEST_SQLITE_SOURCE,
        pgPool: mockPool,
        dryRun: false,
        logger: { log: () => {}, error: () => {} }
      });
    },
    /MISSING_DESTINATION_SLOT: Slot "4W-02" required by active session does not exist in destination database/
  );

  // Verify rollback left zero sessions or vehicles in destination
  const destState = mockPool.getState();
  assert.strictEqual(destState.sessions.length, 0);
  assert.strictEqual(destState.vehicles.length, 0);
});

test('Phase 4: Interrupted Migration & Atomic Transaction Rollback Guarantee', async () => {
  seedSourceSqlite(TEST_SQLITE_SOURCE);
  const mockPool = createMockPgPool();

  await assert.rejects(
    async () => {
      await migrateSqliteToPostgres({
        sqlitePath: TEST_SQLITE_SOURCE,
        pgPool: mockPool,
        failSimulated: true, // Injects failure prior to commit
        logger: { log: () => {}, error: () => {} }
      });
    },
    /SIMULATED_MIGRATION_FAILURE_INJECTION/
  );

  // Verify that ROLLBACK was executed and zero rows committed
  const destState = mockPool.getState();
  assert.strictEqual(destState.sessions.length, 0, 'No sessions committed on rollback');
  assert.strictEqual(destState.payments.length, 0, 'No payments committed on rollback');
  assert.strictEqual(destState.slots.every(s => s.is_occupied === 0), true, 'All slots remain vacant');
});

test('Phase 4: Idempotent Migration on Repeated Execution', async () => {
  seedSourceSqlite(TEST_SQLITE_SOURCE);
  const mockPool = createMockPgPool();

  // Run 1: First migration
  const res1 = await migrateSqliteToPostgres({
    sqlitePath: TEST_SQLITE_SOURCE,
    pgPool: mockPool,
    logger: { log: () => {}, error: () => {} }
  });
  assert.strictEqual(res1.success, true);
  assert.strictEqual(res1.migratedCount, 2);

  const stateAfterRun1 = JSON.parse(JSON.stringify(mockPool.getState()));
  assert.strictEqual(stateAfterRun1.sessions.length, 2);
  assert.strictEqual(stateAfterRun1.vehicles.length, 2);
  assert.strictEqual(stateAfterRun1.payments.length, 1);

  // Run 2: Immediate retry / repeat migration
  const res2 = await migrateSqliteToPostgres({
    sqlitePath: TEST_SQLITE_SOURCE,
    pgPool: mockPool,
    logger: { log: () => {}, error: () => {} }
  });
  assert.strictEqual(res2.success, true);

  // Verify idempotency: counts must not double!
  const stateAfterRun2 = mockPool.getState();
  assert.strictEqual(stateAfterRun2.sessions.length, 2, 'Sessions must not duplicate');
  assert.strictEqual(stateAfterRun2.vehicles.length, 2, 'Vehicles must not duplicate');
  assert.strictEqual(stateAfterRun2.payments.length, 1, 'Payments must not duplicate');
});

test('Phase 4: Destination Reconciliation Mismatch Detection & Rollback', async () => {
  seedSourceSqlite(TEST_SQLITE_SOURCE);
  const mockPool = createMockPgPool();

  await assert.rejects(
    async () => {
      await migrateSqliteToPostgres({
        sqlitePath: TEST_SQLITE_SOURCE,
        pgPool: mockPool,
        simulateDestMismatch: true,
        logger: { log: () => {}, error: () => {} }
      });
    },
    /DESTINATION_RECONCILIATION_FAILED/
  );

  // Check state: completely rolled back
  const state = mockPool.getState();
  assert.strictEqual(state.sessions.length, 0);
});

test('Phase 4: Preserve Historical Destination Records Without Truncation or Deletion', async () => {
  seedSourceSqlite(TEST_SQLITE_SOURCE);

  // Seed destination with existing historical completed session and payment
  const mockPool = createMockPgPool({
    sessions: [{
      session_id: 'SES-HISTORICAL-20261030',
      vehicle_plate: 'MH12HIST99',
      slot_id: '4W-04',
      category: '4W',
      status: 'COMPLETED',
      total_amount: 150
    }],
    vehicles: [{
      plate: 'MH12HIST99',
      category: '4W',
      rc_status: 'ACTIVE',
      is_banned: 0,
      has_pending_fine: 0,
      pending_fine_amount: 0
    }],
    payments: [{
      payment_id: 'PAY-HISTORICAL-01',
      session_id: 'SES-HISTORICAL-20261030',
      amount: 150,
      status: 'SUCCESS'
    }],
    audit_events: [{
      audit_id: 'AUDIT-HIST-01',
      action: 'HISTORICAL_EVENT'
    }]
  });

  const res = await migrateSqliteToPostgres({
    sqlitePath: TEST_SQLITE_SOURCE,
    pgPool: mockPool,
    logger: { log: () => {}, error: () => {} }
  });
  assert.strictEqual(res.success, true);

  const destState = mockPool.getState();
  // Historical session still present!
  const histSession = destState.sessions.find(s => s.session_id === 'SES-HISTORICAL-20261030');
  assert.ok(histSession, 'Historical session must be preserved');
  assert.strictEqual(destState.sessions.length, 3, '1 historical + 2 migrated sessions');

  // Historical payment still present!
  const histPay = destState.payments.find(p => p.payment_id === 'PAY-HISTORICAL-01');
  assert.ok(histPay, 'Historical payment must be preserved');

  // Historical audit event still present!
  const histAudit = destState.audit_events.find(a => a.audit_id === 'AUDIT-HIST-01');
  assert.ok(histAudit, 'Historical audit must be preserved');
});

test('Phase 2 Requirement 2: Source SQLite Database Unchanged After Migration', async () => {
  seedSourceSqlite(TEST_SQLITE_SOURCE);
  const hashBefore = crypto.createHash('sha256').update(fs.readFileSync(TEST_SQLITE_SOURCE)).digest('hex');

  const mockPool = createMockPgPool();
  await migrateSqliteToPostgres({
    sqlitePath: TEST_SQLITE_SOURCE,
    pgPool: mockPool,
    logger: { log: () => {}, error: () => {} }
  });

  const hashAfter = crypto.createHash('sha256').update(fs.readFileSync(TEST_SQLITE_SOURCE)).digest('hex');
  assert.strictEqual(hashBefore, hashAfter, 'SQLite source database file must remain byte-for-byte identical');
});

test('Phase 4: Successful Multi-Session Multi-Category Migration & Reconciliation', async () => {
  seedSourceSqlite(TEST_SQLITE_SOURCE);
  // Add a 2W active session to source SQLite
  const sqlite = new DatabaseSync(TEST_SQLITE_SOURCE);
  const now = new Date().toISOString();
  sqlite.prepare(`
    INSERT INTO vehicles (plate, category, rc_status, is_banned, has_pending_fine, pending_fine_amount, created_at)
    VALUES ('MH12EE5555', '2W', 'ACTIVE', 0, 0, 0, ?)
  `).run(now);
  sqlite.prepare(`
    INSERT INTO sessions (session_id, vehicle_plate, slot_id, category, entry_time, status, tariff_version, operator_entry_id, basic_amount, fine_amount, total_amount, created_at)
    VALUES ('SES-MIG-2W', 'MH12EE5555', '2W-01', '2W', ?, 'ACTIVE', 'v1.0.0', 'OP_1', 0, 0, 0, ?)
  `).run(now, now);
  sqlite.prepare("INSERT INTO slots (slot_id, category, zone, is_occupied, current_session_id) VALUES ('2W-01', '2W', 'Zone B', 1, 'SES-MIG-2W')").run();
  sqlite.close();

  const mockPool = createMockPgPool();
  const result = await migrateSqliteToPostgres({
    sqlitePath: TEST_SQLITE_SOURCE,
    pgPool: mockPool,
    logger: { log: () => {}, error: () => {} }
  });

  assert.strictEqual(result.success, true);
  assert.strictEqual(result.migratedCount, 3);
  assert.strictEqual(result.postAudit.totalActiveSessions, 2);
  assert.strictEqual(result.postAudit.totalPaymentPendingSessions, 1);
  assert.strictEqual(result.postAudit.totalOccupiedSlots, 3);

  const destState = mockPool.getState();
  assert.strictEqual(destState.sessions.length, 3);
  assert.strictEqual(destState.vehicles.length, 3);
  // Verify 2W session was migrated correctly
  const session2W = destState.sessions.find(s => s.session_id === 'SES-MIG-2W');
  assert.ok(session2W);
  assert.strictEqual(session2W.category, '2W');
  assert.strictEqual(session2W.slot_id, '2W-01');

  // Verify 2W slot is marked occupied
  const slot2W = destState.slots.find(s => s.slot_id === '2W-01');
  assert.ok(slot2W);
  assert.strictEqual(slot2W.is_occupied, 1);
  assert.strictEqual(slot2W.current_session_id, 'SES-MIG-2W');
});

test('Phase 7: Sensitive PII Redaction in Logs', () => {
  assert.strictEqual(redactPhone('+919823012345'), '+91 98•••• ••45');
  assert.strictEqual(redactEmail('test.driver@eparkniyantran.in'), 't••••r@eparkniyantran.in');
  assert.strictEqual(
    redactUrl('postgresql://app_user:secret_password_123@ep-cool-fog-1234.asia-south1.neon.tech/epark_prod?sslmode=require'),
    'postgresql://app_user:••••••••@ep-cool-fog-1234.asia-south1.neon.tech/epark_prod?sslmode=require'
  );
});

test('TEARDOWN: Clean up temporary test files', () => {
  [TEST_SQLITE_SOURCE, TEST_CORRUPT_SOURCE].forEach(f => {
    try {
      if (fs.existsSync(f)) fs.unlinkSync(f);
      if (fs.existsSync(f + '-wal')) fs.unlinkSync(f + '-wal');
      if (fs.existsSync(f + '-shm')) fs.unlinkSync(f + '-shm');
    } catch (_) {}
  });
});
