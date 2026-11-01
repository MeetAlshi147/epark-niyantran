process.env.NODE_ENV = 'test';
const test = require('node:test');
const assert = require('node:assert');
const { db, recordAudit, convertPlaceholders } = require('../database');

test('Database Adapter: translates positional parameters to PostgreSQL syntax', () => {
  const query1 = "SELECT * FROM sessions WHERE status = ? AND category = ?";
  assert.strictEqual(
    convertPlaceholders(query1),
    "SELECT * FROM sessions WHERE status = $1 AND category = $2"
  );

  // Parameter markers inside string literals must remain untouched
  const query2 = "SELECT * FROM slots WHERE zone = 'Zone A?' AND is_occupied = ?";
  assert.strictEqual(
    convertPlaceholders(query2),
    "SELECT * FROM slots WHERE zone = 'Zone A?' AND is_occupied = $1"
  );
});

test('Database Adapter: health check reports healthy status', async () => {
  const health = await db.checkHealth();
  assert.strictEqual(health.status, 'healthy');
  assert.ok(health.latencyMs >= 0);
  assert.ok(['sqlite', 'postgresql', 'sqlite_ephemeral_demo'].includes(health.driver));
});

test('Database Operations: async get, all, and run execute cleanly', async () => {
  const slots = await db.all("SELECT * FROM slots WHERE category = ?", '2W');
  assert.ok(Array.isArray(slots));
  assert.strictEqual(slots.length, 12, 'Must have 12 2W slots');

  const slot01 = await db.get("SELECT * FROM slots WHERE slot_id = ?", '2W-01');
  assert.ok(slot01);
  assert.strictEqual(slot01.slot_id, '2W-01');
});

test('Transaction Consistency: commits all operations when successful', async () => {
  // Use audit_events table which is never reset by initializeDatabase() or other tests
  const testEntityId = 'TX-COMMIT-TEST-' + Date.now() + '-' + Math.random().toString(36).slice(2);

  await db.transaction(async (tx) => {
    await tx.run(
      "INSERT INTO audit_events (audit_id, entity_type, entity_id, action, operator_id, timestamp) VALUES (?, 'TEST', ?, 'TX_COMMIT_CHECK', 'test-runner', ?)",
      testEntityId, testEntityId, new Date().toISOString()
    );
  });

  const row = await db.get('SELECT * FROM audit_events WHERE audit_id = ?', testEntityId);
  assert.ok(row, 'Transaction commit must produce a visible row after commit');
  assert.strictEqual(row.action, 'TX_COMMIT_CHECK');

  // Clean up
  await db.run('DELETE FROM audit_events WHERE audit_id = ?', testEntityId);
});

test('Transaction Consistency: rolls back all operations on failure', async () => {
  const testEntityId = 'TX-ROLLBACK-TEST-' + Date.now() + '-' + Math.random().toString(36).slice(2);

  try {
    await db.transaction(async (tx) => {
      await tx.run(
        "INSERT INTO audit_events (audit_id, entity_type, entity_id, action, operator_id, timestamp) VALUES (?, 'TEST', ?, 'TX_ROLLBACK_CHECK', 'test-runner', ?)",
        testEntityId, testEntityId, new Date().toISOString()
      );
      // Intentional error inside transaction
      throw new Error('Simulated database write error inside atomic transaction');
    });
    assert.fail('Transaction should have thrown error');
  } catch (err) {
    assert.strictEqual(err.message, 'Simulated database write error inside atomic transaction');
  }

  // Verify rollback: row must not exist
  const row = await db.get('SELECT * FROM audit_events WHERE audit_id = ?', testEntityId);
  assert.strictEqual(row, undefined, 'Rolled-back row must not be visible after rollback');
});

test('Audit Trail: records operational event asynchronously', async () => {
  const auditId = await recordAudit('SYSTEM', 'TEST-ENTITY', 'INTEGRATION_TEST', 'TEST_RUNNER', { old: 1 }, { new: 2 }, 'Automated verification');
  assert.ok(auditId.startsWith('AUD-'));

  const record = await db.get('SELECT * FROM audit_events WHERE audit_id = ?', auditId);
  assert.ok(record);
  assert.strictEqual(record.entity_type, 'SYSTEM');
  assert.strictEqual(record.action, 'INTEGRATION_TEST');
});

test('Database Production Safety: blocks silent ephemeral SQLite fallback when NODE_ENV=production', () => {
  const { execSync } = require('node:child_process');
  assert.throws(() => {
    // Unconditionally throws fatal error in production when DATABASE_URL is missing and demo flag is absent
    execSync('node -e "require(\'./database\')"', {
      env: { ...process.env, NODE_ENV: 'production', DATABASE_URL: '', ALLOW_EPHEMERAL_DEMO_SQLITE: '' },
      stdio: 'pipe'
    });
  }, (err) => {
    const output = (err.stderr || err.stdout || '').toString();
    return output.includes('FATAL CONFIGURATION ERROR') || err.status === 1;
  });
});

test('Database Ephemeral Demo Guard: allows in-container SQLite in production only when ALLOW_EPHEMERAL_DEMO_SQLITE=true', () => {
  const { execSync } = require('node:child_process');

  // When ALLOW_EPHEMERAL_DEMO_SQLITE=true is explicitly set, boots successfully with demo driver and warning
  const result = execSync('node -e "const { db } = require(\'./database\'); db.checkHealth().then(h => console.log(JSON.stringify(h)))"', {
    env: { ...process.env, NODE_ENV: 'production', DATABASE_URL: '', ALLOW_EPHEMERAL_DEMO_SQLITE: 'true' },
    stdio: 'pipe'
  }).toString();

  const lines = result.trim().split('\n');
  const lastLine = lines[lines.length - 1];
  const health = JSON.parse(lastLine);
  assert.strictEqual(health.status, 'healthy');
  assert.strictEqual(health.driver, 'sqlite_ephemeral_demo');
  assert.ok(health.warning.includes('EPHEMERAL DEMO'));
});

test('Database Initialization: idempotent schema seeding prevents duplicate key collisions', async () => {
  const { initializeDatabase } = require('../database');
  // Re-running initialization on an already-populated database must succeed without errors
  await assert.doesNotReject(async () => {
    await initializeDatabase();
  });
});

test('Database SSL & Engine Adaptation: Unix sockets disable SSL while TCP in production enforces encryption', () => {
  const { resolvePostgresSslConfig, cleanSqlForEngine } = require('../database');

  // 1. Cloud SQL Unix domain socket in production must disable SSL
  const unixProd = resolvePostgresSslConfig('postgresql://epark_user:pass@/epark_parking?host=/cloudsql/epark-niyantran-2026:asia-south1:epark-postgres-db');
  assert.strictEqual(unixProd, false, 'Cloud SQL Unix socket must disable SSL');

  // 2. Encoded Unix domain socket must disable SSL
  const unixEncoded = resolvePostgresSslConfig('postgresql://epark_user:pass@/epark_parking?host=%2Fcloudsql%2Fepark-niyantran-2026:asia-south1:epark-postgres-db');
  assert.strictEqual(unixEncoded, false, 'Encoded Unix socket must disable SSL');

  // 3. TCP connection in production with sslmode=disable must disable SSL
  const tcpDisabled = resolvePostgresSslConfig('postgresql://epark_user:pass@10.0.0.1:5432/epark_parking?sslmode=disable');
  assert.strictEqual(tcpDisabled, false, 'Explicit sslmode=disable must disable SSL');

  // 4. TCP connection in production without sslmode=disable must enforce SSL
  const origEnv = process.env.NODE_ENV;
  try {
    process.env.NODE_ENV = 'production';
    const tcpProd = resolvePostgresSslConfig('postgresql://epark_user:pass@34.93.10.20:5432/epark_parking');
    assert.deepStrictEqual(tcpProd, { rejectUnauthorized: false }, 'TCP in production must enable encrypted TLS');
  } finally {
    process.env.NODE_ENV = origEnv;
  }

  // 5. Explicit DB_SSL overrides
  const origDbSsl = process.env.DB_SSL;
  try {
    process.env.DB_SSL = 'false';
    assert.strictEqual(resolvePostgresSslConfig('postgresql://user:pass@host:5432/db'), false);
    process.env.DB_SSL = 'true';
    assert.deepStrictEqual(resolvePostgresSslConfig('postgresql://user:pass@host:5432/db'), { rejectUnauthorized: false });
  } finally {
    if (origDbSsl) process.env.DB_SSL = origDbSsl;
    else delete process.env.DB_SSL;
  }

  // 6. cleanSqlForEngine strips 'FOR UPDATE' for SQLite and preserves for PostgreSQL
  const query = 'SELECT * FROM sessions WHERE session_id = ? FOR UPDATE';
  const sqliteClean = cleanSqlForEngine(query, false);
  assert.strictEqual(sqliteClean.includes('FOR UPDATE'), false, 'SQLite query must strip FOR UPDATE');
  assert.strictEqual(sqliteClean.includes('?'), true, 'SQLite query preserves ?');

  const pgClean = cleanSqlForEngine(query, true);
  assert.strictEqual(pgClean.includes('FOR UPDATE'), true, 'PostgreSQL query preserves FOR UPDATE');
  assert.strictEqual(pgClean.includes('$1'), true, 'PostgreSQL query converts ? to $1');
});

const { verifyPostgreSqlSchema, REQUIRED_PG_SCHEMA } = require('../database');

function createMockPgPool(overrides = {}) {
  return {
    async query(sql, params) {
      if (sql.includes('information_schema.tables')) {
        const tables = overrides.tables || REQUIRED_PG_SCHEMA.tables;
        return { rows: tables.map(t => ({ table_name: t })) };
      }
      if (sql.includes('information_schema.columns')) {
        const rows = [];
        for (const [table, cols] of Object.entries(REQUIRED_PG_SCHEMA.criticalColumns)) {
          for (const [col, expType] of Object.entries(cols)) {
            const actualType = (overrides.typeOverrides && overrides.typeOverrides[`${table}.${col}`]) || expType;
            if (overrides.omittedColumns && overrides.omittedColumns.includes(`${table}.${col}`)) {
              continue;
            }
            rows.push({ table_name: table, column_name: col, data_type: actualType });
          }
        }
        return { rows };
      }
      if (sql.includes('pg_constraint') || sql.includes('tc.constraint_type = \'FOREIGN KEY\'')) {
        const fks = overrides.foreignKeys || REQUIRED_PG_SCHEMA.foreignKeys;
        return {
          rows: fks.map(f => ({
            table_name: f.table,
            column_name: f.column,
            foreign_table_name: f.foreignTable,
            foreign_column_name: f.foreignColumn
          }))
        };
      }
      if (sql.includes('pg_catalog.pg_indexes')) {
        const indexes = overrides.indexes || REQUIRED_PG_SCHEMA.indexes;
        return { rows: indexes.map(idx => ({ indexname: idx })) };
      }
      return { rows: [] };
    }
  };
}

test('PostgreSQL Schema Validation: passes with 100% compliant schema', async () => {
  const pool = createMockPgPool();
  await assert.doesNotReject(async () => {
    await verifyPostgreSqlSchema(pool);
  });
});

test('PostgreSQL Schema Validation: fails closed on missing table', async () => {
  const pool = createMockPgPool({ tables: REQUIRED_PG_SCHEMA.tables.filter(t => t !== 'sessions') });
  await assert.rejects(async () => {
    await verifyPostgreSqlSchema(pool);
  }, /Missing required tables: sessions/);
});

test('PostgreSQL Schema Validation: fails closed on missing critical column', async () => {
  const pool = createMockPgPool({ omittedColumns: ['slots.is_occupied'] });
  await assert.rejects(async () => {
    await verifyPostgreSqlSchema(pool);
  }, /Missing column: slots\.is_occupied/);
});

test('PostgreSQL Schema Validation: fails closed on column data type mismatch', async () => {
  const pool = createMockPgPool({
    typeOverrides: { 'vehicles.is_banned': 'character varying' }
  });
  await assert.rejects(async () => {
    await verifyPostgreSqlSchema(pool);
  }, /Type mismatch on vehicles\.is_banned: expected integer, found character varying/);
});

test('PostgreSQL Schema Validation: fails closed on missing foreign key', async () => {
  const pool = createMockPgPool({
    foreignKeys: REQUIRED_PG_SCHEMA.foreignKeys.filter(f => f.table !== 'evidence')
  });
  await assert.rejects(async () => {
    await verifyPostgreSqlSchema(pool);
  }, /Missing critical foreign-key constraints/);
});

test('PostgreSQL Schema Validation: fails closed on missing index', async () => {
  const pool = createMockPgPool({
    indexes: REQUIRED_PG_SCHEMA.indexes.filter(idx => idx !== 'idx_slots_occupied')
  });
  await assert.rejects(async () => {
    await verifyPostgreSqlSchema(pool);
  }, /Missing required operational indexes: idx_slots_occupied/);
});
