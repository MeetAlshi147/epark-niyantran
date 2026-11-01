/**
 * eParkNiyantran - Unified Database Layer
 * Dual-Mode Database Engine:
 * 1. Cloud SQL for PostgreSQL (via 'pg' pool when DATABASE_URL is configured)
 * 2. SQLite WAL engine (via native node:sqlite for local development & offline testing)
 */

const path = require('node:path');
const fs = require('node:fs');
const { DatabaseSync } = require('node:sqlite');
const { Pool } = require('pg');
const logger = require('./logger');
const { MOCK_MPARIVAHAN_DATABASE } = require('./ocr');
const { DEFAULT_TARIFF } = require('./billing');

const DATABASE_URL = process.env.DATABASE_URL;
const isPostgres = Boolean(DATABASE_URL);

let pgPool = null;
let sqliteDb = null;

// Normalize parameters passed as either an array or rest parameters, mapping undefined to null
function normalizeParams(params) {
  const list = (params.length === 1 && Array.isArray(params[0])) ? params[0] : params;
  return list.map(val => (val === undefined ? null : val));
}

// Translate SQLite '?' positional placeholders to PostgreSQL '$1, $2, ...'
function convertPlaceholders(sql) {
  let paramIndex = 1;
  let inString = false;
  let quoteChar = '';
  let result = '';

  for (let i = 0; i < sql.length; i++) {
    const char = sql[i];
    if (inString) {
      result += char;
      if (char === quoteChar) {
        if (i + 1 < sql.length && sql[i + 1] === quoteChar) {
          result += sql[++i];
        } else {
          inString = false;
        }
      }
    } else {
      if (char === "'" || char === '"') {
        inString = true;
        quoteChar = char;
        result += char;
      } else if (char === '?') {
        result += `$${paramIndex++}`;
      } else {
        result += char;
      }
    }
  }
  return result;
}

// Clean query for target engine: translate placeholders for PG, strip 'FOR UPDATE' for SQLite
function cleanSqlForEngine(sql, isPg) {
  if (isPg) return convertPlaceholders(sql);
  return sql.replace(/\s+FOR\s+UPDATE\b/gi, '');
}

/**
 * Automatically determine the appropriate SSL configuration for PostgreSQL connections.
 * - Unix domain sockets (e.g. Cloud Run's /cloudsql/ mount) do not support TLS/SSL and must use ssl: false.
 * - Standard TCP network connections in production enforce encrypted TLS ({ rejectUnauthorized: false }).
 * - Explicit DB_SSL or ?sslmode=disable in DATABASE_URL overrides default behavior.
 */
function resolvePostgresSslConfig(connectionUrl) {
  if (process.env.DB_SSL === 'false' || process.env.DB_SSL === '0') return false;
  if (process.env.DB_SSL === 'true' || process.env.DB_SSL === '1') return { rejectUnauthorized: false };
  if (!connectionUrl) return false;

  const isUnixSocket = connectionUrl.includes('host=/cloudsql/') ||
                       connectionUrl.includes('host=%2Fcloudsql%2F') ||
                       /\/cloudsql\//.test(connectionUrl);
  if (isUnixSocket) return false;

  if (connectionUrl.includes('sslmode=disable')) return false;

  // Cloud-hosted PostgreSQL providers (Neon, Supabase, Cloud SQL) enforce TLS
  if (
    process.env.NODE_ENV === 'production' ||
    connectionUrl.includes('sslmode=require') ||
    connectionUrl.includes('neon.tech') ||
    connectionUrl.includes('supabase.co')
  ) {
    return { rejectUnauthorized: false };
  }
  return false;
}

if (isPostgres) {
  logger.info('Initializing PostgreSQL connection pool for Cloud SQL...');
  pgPool = new Pool({
    connectionString: DATABASE_URL,
    max: parseInt(process.env.DB_POOL_MAX, 10) || 5,
    idleTimeoutMillis: 30000,
    connectionTimeoutMillis: 10000, // 10s accommodates Neon serverless cold wake
    ssl: resolvePostgresSslConfig(DATABASE_URL)
  });

  pgPool.on('error', (err) => {
    logger.error('Unexpected error on idle PostgreSQL client in pool', err);
  });
} else if (process.env.NODE_ENV === 'production') {
  if (process.env.ALLOW_EPHEMERAL_DEMO_SQLITE === 'true') {
    logger.warn('==============================================================================');
    logger.warn('⚠️ WARNING: EPHEMERAL DEMO MODE ACTIVE IN PRODUCTION ENVIRONMENT.');
    logger.warn('⚠️ Running in-container SQLite without persistent Cloud SQL PostgreSQL.');
    logger.warn('⚠️ Data WILL NOT persist across Cloud Run container restarts or replacements.');
    logger.warn('⚠️ DO NOT USE FOR REAL PARKING OPERATIONS OR ACTUAL MONETARY TRANSACTIONS.');
    logger.warn('==============================================================================');
    initSqlite();
  } else {
    const fatalMsg = 'FATAL CONFIGURATION ERROR: Production deployment requires a persistent PostgreSQL database via DATABASE_URL. Ephemeral SQLite fallback is permanently blocked in production to prevent silent data loss across Cloud Run instances. For a non-production evaluation demo only, explicitly set ALLOW_EPHEMERAL_DEMO_SQLITE=true.';
    logger.error(fatalMsg);
    throw new Error(fatalMsg);
  }
} else {
  initSqlite();
}

function initSqlite() {
  const dbDir = process.env.DATABASE_DIR || path.join(__dirname, 'data');
  if (!fs.existsSync(dbDir)) {
    fs.mkdirSync(dbDir, { recursive: true });
  }
  const dbPath = process.env.DATABASE_PATH || path.join(dbDir, 'smart_parking.db');
  sqliteDb = new DatabaseSync(dbPath);
  try {
    sqliteDb.exec('PRAGMA busy_timeout = 5000;');
    sqliteDb.exec('PRAGMA foreign_keys = ON;');
    sqliteDb.exec('PRAGMA journal_mode = WAL;');
  } catch (_) {
    // WAL mode already active or busy lock handled
  }
}

// Helper to identify transient network or cold-start wake errors from Neon serverless compute
function isTransientNeonError(err) {
  if (!err) return false;
  const msg = (err.message || '').toLowerCase();
  const code = err.code || '';
  return (
    code === 'ECONNRESET' ||
    code === 'ETIMEDOUT' ||
    code === 'ECONNREFUSED' ||
    code === '57P01' || // terminating connection due to administrator command (Neon scale-to-zero)
    code === '57P02' || // crash shutdown
    code === '08006' || // connection failure
    code === '08001' || // unable to establish connection
    code === '08004' || // server rejected connection
    msg.includes('connection terminated') ||
    msg.includes('client was closed') ||
    msg.includes('connection timeout') ||
    msg.includes('timeout exceeded')
  );
}

// Bounded retry with exponential backoff and jitter for idempotent read queries
async function queryWithWakeRetry(pool, pgSql, cleanParams, maxRetries = 2) {
  let attempt = 0;
  while (true) {
    try {
      return await pool.query(pgSql, cleanParams);
    } catch (err) {
      attempt++;
      if (attempt > maxRetries || !isTransientNeonError(err)) {
        throw err;
      }
      const backoffMs = Math.min(1000, Math.pow(2, attempt) * 200 + Math.floor(Math.random() * 100));
      logger.warn(`[Neon PostgreSQL] Transient connection/wake error on read query (attempt ${attempt}/${maxRetries}): ${err.message}. Retrying in ${backoffMs}ms...`);
      await new Promise(res => setTimeout(res, backoffMs));
    }
  }
}

/**
 * Unified Async Database Interface
 */
const db = {
  isPostgres,
  isDemoMode: Boolean(process.env.ALLOW_EPHEMERAL_DEMO_SQLITE === 'true' && !isPostgres),

  async get(sql, ...params) {
    const cleanParams = normalizeParams(params);
    if (isPostgres) {
      const pgSql = convertPlaceholders(sql);
      const res = await queryWithWakeRetry(pgPool, pgSql, cleanParams);
      return res.rows[0];
    } else {
      const sqliteSql = cleanSqlForEngine(sql, false);
      return sqliteDb.prepare(sqliteSql).get(...cleanParams);
    }
  },

  async all(sql, ...params) {
    const cleanParams = normalizeParams(params);
    if (isPostgres) {
      const pgSql = convertPlaceholders(sql);
      const res = await queryWithWakeRetry(pgPool, pgSql, cleanParams);
      return res.rows;
    } else {
      const sqliteSql = cleanSqlForEngine(sql, false);
      return sqliteDb.prepare(sqliteSql).all(...cleanParams);
    }
  },

  async run(sql, ...params) {
    const cleanParams = normalizeParams(params);
    if (isPostgres) {
      const pgSql = convertPlaceholders(sql);
      const res = await pgPool.query(pgSql, cleanParams);
      return { changes: res.rowCount, rowCount: res.rowCount };
    } else {
      const sqliteSql = cleanSqlForEngine(sql, false);
      const res = sqliteDb.prepare(sqliteSql).run(...cleanParams);
      return { changes: res.changes, lastInsertRowid: res.lastInsertRowid };
    }
  },

  async exec(sql) {
    if (isPostgres) {
      await pgPool.query(sql);
    } else {
      sqliteDb.exec(cleanSqlForEngine(sql, false));
    }
  },

  /**
   * Execute operations within an atomic transaction
   */
  async transaction(callback) {
    if (isPostgres) {
      const client = await pgPool.connect();
      let hasError = false;
      try {
        await client.query('BEGIN');
        const txWrapper = {
          async get(sql, ...params) {
            const pgSql = convertPlaceholders(sql);
            const res = await client.query(pgSql, normalizeParams(params));
            return res.rows[0];
          },
          async all(sql, ...params) {
            const pgSql = convertPlaceholders(sql);
            const res = await client.query(pgSql, normalizeParams(params));
            return res.rows;
          },
          async run(sql, ...params) {
            const pgSql = convertPlaceholders(sql);
            const res = await client.query(pgSql, normalizeParams(params));
            return { changes: res.rowCount, rowCount: res.rowCount };
          }
        };
        const result = await callback(txWrapper);
        await client.query('COMMIT');
        return result;
      } catch (err) {
        hasError = true;
        try {
          await client.query('ROLLBACK');
        } catch (rbErr) {
          logger.warn('Failed to rollback PostgreSQL transaction (connection likely dropped)', rbErr.message);
        }
        throw err;
      } finally {
        if (hasError) {
          // If transaction failed or client dropped, destroy/purge connection from pool
          client.release(true);
        } else {
          client.release();
        }
      }
    } else {
      sqliteDb.exec('BEGIN IMMEDIATE');
      try {
        const result = await callback(db);
        sqliteDb.exec('COMMIT');
        return result;
      } catch (err) {
        sqliteDb.exec('ROLLBACK');
        throw err;
      }
    }
  },

  /**
   * Backward-compatible synchronous prepare for SQLite fallback
   */
  prepare(sql) {
    if (isPostgres) {
      throw new Error('Synchronous db.prepare() is not supported on PostgreSQL. Use await db.get(), await db.all(), or await db.run().');
    }
    return sqliteDb.prepare(cleanSqlForEngine(sql, false));
  },

  /**
   * Database connectivity health check
   */
  async checkHealth() {
    const start = Date.now();
    try {
      if (initError) {
        return {
          status: 'unhealthy',
          latencyMs: Date.now() - start,
          driver: isPostgres ? 'postgresql' : 'sqlite',
          error: `Database initialization failed: ${initError.message}`
        };
      }
      if (process.env.NODE_ENV === 'production' && !isPostgres) {
        if (process.env.ALLOW_EPHEMERAL_DEMO_SQLITE === 'true') {
          sqliteDb.prepare('SELECT 1').get();
          return {
            status: 'healthy',
            latencyMs: Date.now() - start,
            driver: 'sqlite_ephemeral_demo',
            warning: 'EPHEMERAL DEMO MODE: In-container SQLite storage active. Records will reset on container restart.'
          };
        }
        return {
          status: 'unhealthy',
          latencyMs: Date.now() - start,
          driver: 'blocked_ephemeral_sqlite',
          error: 'DATABASE_URL not configured. Production requires PostgreSQL.'
        };
      }
      if (isPostgres) {
        await pgPool.query('SELECT 1');
      } else {
        sqliteDb.prepare('SELECT 1').get();
      }
      return {
        status: 'healthy',
        latencyMs: Date.now() - start,
        driver: isPostgres ? 'postgresql' : 'sqlite'
      };
    } catch (err) {
      return {
        status: 'unhealthy',
        latencyMs: Date.now() - start,
        driver: isPostgres ? 'postgresql' : 'sqlite',
        error: err.message
      };
    }
  },

  /**
   * Graceful database connection cleanup
   */
  async close() {
    if (isPostgres && pgPool) {
      await pgPool.end();
      logger.info('PostgreSQL connection pool drained.');
    } else if (sqliteDb) {
      sqliteDb.close();
      logger.info('SQLite database connection closed.');
    }
  }
};

let initError = null;

/**
 * Strict schema requirements for PostgreSQL production validation (fail-closed)
 * Validates tables, critical columns, data types, foreign keys, and indexes.
 */
const REQUIRED_PG_SCHEMA = {
  tables: [
    'vehicles', 'slots', 'sessions', 'evidence', 'payments',
    'notifications', 'audit_events', 'tariff_configs',
    'driver_contacts', 'otp_verifications', 'outbox_events'
  ],
  criticalColumns: {
    vehicles: {
      plate: 'character varying',
      category: 'character varying',
      rc_status: 'character varying',
      is_banned: 'integer',
      has_pending_fine: 'integer',
      pending_fine_amount: 'numeric',
      created_at: 'timestamp with time zone'
    },
    slots: {
      slot_id: 'character varying',
      category: 'character varying',
      zone: 'character varying',
      is_occupied: 'integer',
      current_session_id: 'character varying',
      sensor_status: 'character varying'
    },
    sessions: {
      session_id: 'character varying',
      vehicle_plate: 'character varying',
      slot_id: 'character varying',
      category: 'character varying',
      entry_time: 'timestamp with time zone',
      status: 'character varying',
      tariff_version: 'character varying',
      duration_seconds: 'integer',
      basic_amount: 'numeric',
      fine_amount: 'numeric',
      total_amount: 'numeric',
      contact_id: 'character varying',
      parking_zone: 'character varying',
      parking_bay: 'character varying',
      verification_status: 'character varying',
      created_at: 'timestamp with time zone'
    },
    evidence: {
      evidence_id: 'character varying',
      session_id: 'character varying',
      capture_type: 'character varying',
      gcs_bucket: 'character varying',
      gcs_object_path: 'character varying',
      gcs_upload_status: 'character varying',
      timestamp: 'timestamp with time zone'
    },
    payments: {
      payment_id: 'character varying',
      session_id: 'character varying',
      vehicle_plate: 'character varying',
      amount: 'numeric',
      status: 'character varying',
      method: 'character varying'
    },
    notifications: {
      notification_id: 'character varying',
      recipient_phone: 'character varying',
      message_type: 'character varying',
      status: 'character varying',
      scheduled_time: 'timestamp with time zone',
      channel: 'character varying',
      recipient_email: 'character varying'
    },
    audit_events: {
      audit_id: 'character varying',
      entity_type: 'character varying',
      entity_id: 'character varying',
      action: 'character varying',
      operator_id: 'character varying',
      timestamp: 'timestamp with time zone'
    },
    tariff_configs: {
      config_key: 'character varying',
      config_value: 'text',
      updated_at: 'timestamp with time zone'
    },
    driver_contacts: {
      contact_id: 'character varying',
      phone: 'character varying',
      created_at: 'timestamp with time zone'
    },
    otp_verifications: {
      otp_id: 'character varying',
      destination: 'character varying',
      otp_type: 'character varying',
      otp_hash: 'character varying',
      expires_at: 'timestamp with time zone',
      verified: 'integer'
    },
    outbox_events: {
      event_id: 'character varying',
      event_type: 'character varying',
      aggregate_type: 'character varying',
      aggregate_id: 'character varying',
      payload: 'text',
      status: 'character varying',
      created_at: 'timestamp with time zone'
    }
  },
  foreignKeys: [
    { table: 'sessions', column: 'vehicle_plate', foreignTable: 'vehicles', foreignColumn: 'plate' },
    { table: 'sessions', column: 'slot_id', foreignTable: 'slots', foreignColumn: 'slot_id' },
    { table: 'sessions', column: 'contact_id', foreignTable: 'driver_contacts', foreignColumn: 'contact_id' },
    { table: 'evidence', column: 'session_id', foreignTable: 'sessions', foreignColumn: 'session_id' },
    { table: 'payments', column: 'session_id', foreignTable: 'sessions', foreignColumn: 'session_id' }
  ],
  indexes: [
    'idx_sessions_vehicle',
    'idx_sessions_status',
    'idx_slots_occupied',
    'idx_audit_timestamp',
    'idx_notifications_status',
    'idx_contacts_phone',
    'idx_contacts_email',
    'idx_otp_destination',
    'idx_outbox_status',
    'idx_sessions_contact'
  ]
};

async function verifyPostgreSqlSchema(pool) {
  // 1. Verify all 11 required tables exist in public schema
  const tablesRes = await pool.query(
    "SELECT table_name FROM information_schema.tables WHERE table_schema = 'public' AND table_name = ANY($1)",
    [REQUIRED_PG_SCHEMA.tables]
  );
  const existingTables = new Set(tablesRes.rows.map(r => r.table_name));
  const missingTables = REQUIRED_PG_SCHEMA.tables.filter(t => !existingTables.has(t));
  if (missingTables.length > 0) {
    throw new Error(`[Schema Validation Failed] Missing required tables: ${missingTables.join(', ')}`);
  }

  // 2. Verify critical columns and expected PostgreSQL data types
  const colsRes = await pool.query(
    "SELECT table_name, column_name, data_type FROM information_schema.columns WHERE table_schema = 'public' AND table_name = ANY($1)",
    [REQUIRED_PG_SCHEMA.tables]
  );
  const existingColsByTable = {};
  for (const row of colsRes.rows) {
    if (!existingColsByTable[row.table_name]) {
      existingColsByTable[row.table_name] = new Map();
    }
    existingColsByTable[row.table_name].set(row.column_name, row.data_type);
  }

  const columnErrors = [];
  for (const [table, expectedCols] of Object.entries(REQUIRED_PG_SCHEMA.criticalColumns)) {
    const tableCols = existingColsByTable[table] || new Map();
    for (const [col, expectedType] of Object.entries(expectedCols)) {
      if (!tableCols.has(col)) {
        columnErrors.push(`Missing column: ${table}.${col} (expected ${expectedType})`);
      } else {
        const actualType = tableCols.get(col);
        if (actualType !== expectedType) {
          columnErrors.push(`Type mismatch on ${table}.${col}: expected ${expectedType}, found ${actualType}`);
        }
      }
    }
  }
  if (columnErrors.length > 0) {
    throw new Error(`[Schema Validation Failed] Critical column discrepancies:\n - ${columnErrors.join('\n - ')}`);
  }

  // 3. Verify critical foreign-key relationships (using pg_catalog.pg_constraint canonical catalog)
  let fkRows = [];
  try {
    const fkCatalogRes = await pool.query(`
      SELECT
        cl.relname AS table_name,
        a.attname AS column_name,
        clf.relname AS foreign_table_name,
        af.attname AS foreign_column_name
      FROM pg_catalog.pg_constraint c
      JOIN pg_catalog.pg_class cl ON cl.oid = c.conrelid
      JOIN pg_catalog.pg_class clf ON clf.oid = c.confrelid
      JOIN pg_catalog.pg_attribute a ON a.attnum = ANY(c.conkey) AND a.attrelid = c.conrelid
      JOIN pg_catalog.pg_attribute af ON af.attnum = ANY(c.confkey) AND af.attrelid = c.confrelid
      JOIN pg_catalog.pg_namespace n ON n.oid = c.connamespace
      WHERE c.contype = 'f' AND n.nspname = 'public';
    `);
    fkRows = fkCatalogRes.rows;
  } catch (err) {
    logger.warn('[PostgreSQL Schema Verifier] pg_constraint catalog query encountered error, attempting information_schema fallback:', err.message);
  }

  // Fallback to information_schema if catalog query returned no rows
  if (!fkRows || fkRows.length === 0) {
    const fkRes = await pool.query(`
      SELECT
        tc.table_name,
        kcu.column_name,
        ccu.table_name AS foreign_table_name,
        ccu.column_name AS foreign_column_name
      FROM information_schema.table_constraints AS tc
      JOIN information_schema.key_column_usage AS kcu
        ON tc.constraint_name = kcu.constraint_name
        AND tc.table_schema = kcu.table_schema
      JOIN information_schema.constraint_column_usage AS ccu
        ON ccu.constraint_name = tc.constraint_name
        AND ccu.table_schema = tc.table_schema
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND tc.table_schema = 'public';
    `);
    fkRows = fkRes.rows;
  }

  const existingFks = new Set(fkRows.map(r =>
    `${r.table_name}.${r.column_name}->${r.foreign_table_name}.${r.foreign_column_name}`
  ));

  const missingFks = [];
  for (const fk of REQUIRED_PG_SCHEMA.foreignKeys) {
    const key = `${fk.table}.${fk.column}->${fk.foreignTable}.${fk.foreignColumn}`;
    if (!existingFks.has(key)) {
      missingFks.push(key);
    }
  }
  if (missingFks.length > 0) {
    throw new Error(`[Schema Validation Failed] Missing critical foreign-key constraints: ${missingFks.join(', ')}`);
  }

  // 4. Verify required query performance indexes
  const idxRes = await pool.query(
    "SELECT indexname FROM pg_catalog.pg_indexes WHERE schemaname = 'public'"
  );
  const existingIndexes = new Set(idxRes.rows.map(r => r.indexname));
  const missingIndexes = REQUIRED_PG_SCHEMA.indexes.filter(idx => !existingIndexes.has(idx));
  if (missingIndexes.length > 0) {
    throw new Error(`[Schema Validation Failed] Missing required operational indexes: ${missingIndexes.join(', ')}`);
  }

  logger.info(`[PostgreSQL Schema Verified] All ${REQUIRED_PG_SCHEMA.tables.length} tables, ${Object.values(REQUIRED_PG_SCHEMA.criticalColumns).reduce((acc, c) => acc + Object.keys(c).length, 0)} critical columns/types, ${REQUIRED_PG_SCHEMA.foreignKeys.length} foreign keys, and ${REQUIRED_PG_SCHEMA.indexes.length} operational indexes verified in public schema.`);
}

/**
 * Initialize Tables & Seed Default Configuration
 */
async function initializeDatabase() {
  if (isPostgres) {
    if (process.env.AUTO_MIGRATE === 'true') {
      logger.info('[PostgreSQL] AUTO_MIGRATE=true: applying schema migration DDL...');
      // Fail closed: do NOT swallow migration errors when AUTO_MIGRATE=true
      const migration1 = path.join(__dirname, 'migrations', '001_initial_schema.sql');
      if (fs.existsSync(migration1)) {
        const ddl1 = fs.readFileSync(migration1, 'utf8');
        await db.exec(ddl1);
      }
      const migration2 = path.join(__dirname, 'migrations', '002_vehicle_registration_workflow.sql');
      if (fs.existsSync(migration2)) {
        const ddl2 = fs.readFileSync(migration2, 'utf8');
        await db.exec(ddl2);
      }
      logger.info('[PostgreSQL] Migration DDL applied successfully.');
    } else {
      logger.info('[PostgreSQL] AUTO_MIGRATE not set. Validating PostgreSQL schema for runtime role (fail-closed)...');
    }

    // Fail closed: Validate tables, critical columns and foreign keys; throws on missing elements or query failure
    await verifyPostgreSqlSchema(pgPool);
  } else {
    // SQLite Schema
    await db.exec(`
      CREATE TABLE IF NOT EXISTS vehicles (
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
        pending_fine_amount REAL DEFAULT 0,
        vehicle_class TEXT,
        fuel_type TEXT,
        registration_state TEXT,
        verification_provider TEXT,
        created_at TEXT NOT NULL,
        updated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS driver_contacts (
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

      CREATE TABLE IF NOT EXISTS otp_verifications (
        otp_id TEXT PRIMARY KEY,
        destination TEXT NOT NULL,
        otp_type TEXT NOT NULL,
        otp_hash TEXT NOT NULL,
        expires_at TEXT NOT NULL,
        attempts_count INTEGER DEFAULT 0,
        max_attempts INTEGER DEFAULT 5,
        verified INTEGER DEFAULT 0,
        created_at TEXT NOT NULL,
        last_sent_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS outbox_events (
        event_id TEXT PRIMARY KEY,
        event_type TEXT NOT NULL,
        aggregate_type TEXT NOT NULL,
        aggregate_id TEXT NOT NULL,
        payload TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'PENDING',
        retry_count INTEGER DEFAULT 0,
        last_error TEXT,
        created_at TEXT NOT NULL,
        published_at TEXT
      );

      CREATE TABLE IF NOT EXISTS slots (
        slot_id TEXT PRIMARY KEY,
        category TEXT NOT NULL,
        zone TEXT NOT NULL,
        is_occupied INTEGER DEFAULT 0,
        current_session_id TEXT,
        sensor_status TEXT DEFAULT 'ONLINE',
        hardware_esp32_id TEXT
      );

      CREATE TABLE IF NOT EXISTS sessions (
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
        basic_amount REAL DEFAULT 0,
        fine_amount REAL DEFAULT 0,
        total_amount REAL DEFAULT 0,
        agency_share REAL DEFAULT 0,
        facility_share REAL DEFAULT 0,
        operator_entry_id TEXT NOT NULL,
        operator_exit_id TEXT,
        five_min_reminder_sent INTEGER DEFAULT 0,
        contact_id TEXT,
        parking_zone TEXT,
        parking_bay TEXT,
        verification_status TEXT DEFAULT 'UNVERIFIED',
        created_at TEXT NOT NULL,
        FOREIGN KEY (vehicle_plate) REFERENCES vehicles(plate),
        FOREIGN KEY (slot_id) REFERENCES slots(slot_id),
        FOREIGN KEY (contact_id) REFERENCES driver_contacts(contact_id)
      );

      CREATE TABLE IF NOT EXISTS evidence (
        evidence_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        capture_type TEXT NOT NULL,
        image_data TEXT,
        ocr_raw TEXT,
        ocr_confidence REAL,
        manual_correction INTEGER DEFAULT 0,
        corrected_by_operator_id TEXT,
        notes TEXT,
        gcs_bucket TEXT,
        gcs_object_path TEXT,
        gcs_upload_status TEXT DEFAULT 'PENDING',
        cropped_image_path TEXT,
        timestamp TEXT NOT NULL,
        FOREIGN KEY (session_id) REFERENCES sessions(session_id)
      );

      CREATE TABLE IF NOT EXISTS payments (
        payment_id TEXT PRIMARY KEY,
        session_id TEXT NOT NULL,
        vehicle_plate TEXT NOT NULL,
        provider_ref TEXT,
        amount REAL NOT NULL,
        status TEXT NOT NULL,
        method TEXT NOT NULL,
        confirmation_timestamp TEXT,
        reconciliation_status TEXT DEFAULT 'VERIFIED',
        signature_hash TEXT,
        FOREIGN KEY (session_id) REFERENCES sessions(session_id)
      );

      CREATE TABLE IF NOT EXISTS notifications (
        notification_id TEXT PRIMARY KEY,
        session_id TEXT,
        recipient_phone TEXT NOT NULL,
        message_type TEXT NOT NULL,
        message_body TEXT NOT NULL,
        dlt_template_id TEXT,
        status TEXT NOT NULL,
        scheduled_time TEXT NOT NULL,
        sent_time TEXT,
        retry_count INTEGER DEFAULT 0,
        failure_reason TEXT,
        channel TEXT DEFAULT 'SMS',
        recipient_email TEXT,
        email_subject TEXT,
        provider_message_id TEXT,
        updated_at TEXT
      );

      CREATE TABLE IF NOT EXISTS audit_events (
        audit_id TEXT PRIMARY KEY,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        action TEXT NOT NULL,
        operator_id TEXT NOT NULL,
        old_value TEXT,
        new_value TEXT,
        reason TEXT,
        timestamp TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS tariff_configs (
        config_key TEXT PRIMARY KEY,
        config_value TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );
    `);

    // Ensure columns exist on previously created SQLite tables (graceful migration)
    const addColumnSafe = (table, colDef) => {
      try {
        sqliteDb.exec(`ALTER TABLE ${table} ADD COLUMN ${colDef}`);
      } catch (_) {}
    };
    addColumnSafe('vehicles', 'vehicle_class TEXT');
    addColumnSafe('vehicles', 'fuel_type TEXT');
    addColumnSafe('vehicles', 'registration_state TEXT');
    addColumnSafe('vehicles', 'verification_provider TEXT');
    addColumnSafe('vehicles', 'updated_at TEXT');
    addColumnSafe('sessions', 'contact_id TEXT');
    addColumnSafe('sessions', 'parking_zone TEXT');
    addColumnSafe('sessions', 'parking_bay TEXT');
    addColumnSafe('sessions', 'verification_status TEXT DEFAULT "UNVERIFIED"');
    addColumnSafe('evidence', 'gcs_bucket TEXT');
    addColumnSafe('evidence', 'gcs_object_path TEXT');
    addColumnSafe('evidence', 'gcs_upload_status TEXT DEFAULT "PENDING"');
    addColumnSafe('evidence', 'cropped_image_path TEXT');
    addColumnSafe('notifications', 'channel TEXT DEFAULT "SMS"');
    addColumnSafe('notifications', 'recipient_email TEXT');
    addColumnSafe('notifications', 'email_subject TEXT');
    addColumnSafe('notifications', 'provider_message_id TEXT');
    addColumnSafe('notifications', 'updated_at TEXT');
  }

  // Seed default slots if not already populated
  const slotCountRow = await db.get('SELECT COUNT(*) as count FROM slots');
  const slotCount = parseInt(slotCountRow ? slotCountRow.count : 0, 10);

  if (slotCount === 0) {
    if (isPostgres && process.env.NODE_ENV === 'production' && process.env.ALLOW_PROD_SLOT_SEEDING !== 'true') {
      logger.warn('[PostgreSQL] slots table is empty in production, but automatic seeding is blocked to prevent accidental overwrites. Set ALLOW_PROD_SLOT_SEEDING=true if initial seed is intended.');
    } else {
      // 12 Two-Wheeler bays (Zone A)
      for (let i = 1; i <= 12; i++) {
        const slotId = `2W-${String(i).padStart(2, '0')}`;
        await db.run(
          `INSERT INTO slots (slot_id, category, zone, is_occupied, current_session_id, sensor_status, hardware_esp32_id)
           VALUES (?, ?, ?, 0, NULL, 'ONLINE', ?)
           ON CONFLICT (slot_id) DO NOTHING`,
          slotId, '2W', 'Zone A (Two-Wheelers)', `ESP32-NODE-2W-${i}`
        );
      }

      // 16 Four-Wheeler bays (Zone B)
      for (let i = 1; i <= 16; i++) {
        const slotId = `4W-${String(i).padStart(2, '0')}`;
        await db.run(
          `INSERT INTO slots (slot_id, category, zone, is_occupied, current_session_id, sensor_status, hardware_esp32_id)
           VALUES (?, ?, ?, 0, NULL, 'ONLINE', ?)
           ON CONFLICT (slot_id) DO NOTHING`,
          slotId, '4W', 'Zone B (Four-Wheelers)', `ESP32-NODE-4W-${i}`
        );
      }
    }
  }

  // Seed initial mock vehicles (SQLite / Dev only; skipped in PostgreSQL production)
  const vehicleCountRow = await db.get('SELECT COUNT(*) as count FROM vehicles');
  const vehicleCount = parseInt(vehicleCountRow ? vehicleCountRow.count : 0, 10);

  if (vehicleCount === 0) {
    if (isPostgres && process.env.NODE_ENV === 'production') {
      logger.info('[PostgreSQL] Production environment detected: skipping mock vehicle seeding.');
    } else {
      for (const [plate, v] of Object.entries(MOCK_MPARIVAHAN_DATABASE)) {
        await db.run(
          `INSERT INTO vehicles (plate, category, owner_name, phone, make_model, color, rc_status, is_banned, ban_until, has_pending_fine, pending_fine_amount, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
           ON CONFLICT (plate) DO NOTHING`,
          plate,
          v.category,
          v.owner,
          v.phone,
          v.makeModel,
          v.color,
          v.rcStatus,
          v.isBanned ? 1 : 0,
          v.banUntil,
          v.hasPendingFine ? 1 : 0,
          v.pendingFineAmount,
          new Date().toISOString()
        );
      }
    }
  }

  // Seed active tariff config if not present
  const tariffConfig = await db.get('SELECT config_value FROM tariff_configs WHERE config_key = ?', 'active_tariff');
  if (!tariffConfig) {
    await db.run(
      `INSERT INTO tariff_configs (config_key, config_value, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT (config_key) DO NOTHING`,
      'active_tariff', JSON.stringify(DEFAULT_TARIFF), new Date().toISOString()
    );
  }
}

/**
 * Record an audit log event
 */
async function recordAudit(entityType, entityId, action, operatorId, oldValue, newValue, reason = '') {
  const auditId = 'AUD-' + Date.now() + '-' + Math.random().toString(36).substring(2, 7);
  try {
    await db.run(
      `INSERT INTO audit_events (audit_id, entity_type, entity_id, action, operator_id, old_value, new_value, reason, timestamp)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      auditId,
      entityType,
      entityId,
      action,
      operatorId,
      typeof oldValue === 'object' ? JSON.stringify(oldValue) : String(oldValue || ''),
      typeof newValue === 'object' ? JSON.stringify(newValue) : String(newValue || ''),
      reason,
      new Date().toISOString()
    );
  } catch (err) {
    logger.warn('Failed to record audit event', { error: err.message, auditId });
  }
  return auditId;
}

// Automatically initialize schema on load (fail-closed in production)
const initPromise = initializeDatabase().catch(err => {
  initError = err;
  logger.error('CRITICAL: Database initialization failed:', err);
  if (process.env.NODE_ENV === 'production') {
    logger.error('FATAL: Halting process due to database schema verification failure.');
    process.exit(1);
  }
  throw err;
});

module.exports = {
  db,
  initPromise,
  recordAudit,
  initializeDatabase,
  verifyPostgreSqlSchema,
  REQUIRED_PG_SCHEMA,
  convertPlaceholders,
  cleanSqlForEngine,
  resolvePostgresSslConfig
};
