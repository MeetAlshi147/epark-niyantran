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
    'driver_contacts', 'otp_verifications', 'outbox_events',
    'organizations', 'subscription_plans', 'subscriptions',
    'facilities', 'zones', 'parking_bays', 'users',
    'user_facility_assignments', 'invitations', 'auth_sessions',
    'password_reset_tokens', 'customer_onboarding_requests'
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
    },
    organizations: {
      id: 'character varying',
      name: 'character varying',
      slug: 'character varying',
      status: 'character varying',
      created_at: 'timestamp with time zone'
    },
    subscription_plans: {
      id: 'character varying',
      name: 'character varying',
      code: 'character varying',
      max_facilities: 'integer',
      max_bays: 'integer'
    },
    subscriptions: {
      id: 'character varying',
      organization_id: 'character varying',
      plan_id: 'character varying',
      status: 'character varying'
    },
    facilities: {
      id: 'character varying',
      organization_id: 'character varying',
      name: 'character varying',
      code: 'character varying',
      is_active: 'integer'
    },
    zones: {
      id: 'character varying',
      facility_id: 'character varying',
      organization_id: 'character varying',
      name: 'character varying',
      code: 'character varying'
    },
    parking_bays: {
      id: 'character varying',
      bay_number: 'character varying',
      facility_id: 'character varying',
      organization_id: 'character varying',
      category: 'character varying',
      status: 'character varying'
    },
    users: {
      id: 'character varying',
      email: 'character varying',
      username: 'character varying',
      password_hash: 'character varying',
      role: 'character varying',
      status: 'character varying'
    },
    user_facility_assignments: {
      id: 'character varying',
      user_id: 'character varying',
      facility_id: 'character varying',
      organization_id: 'character varying'
    },
    invitations: {
      id: 'character varying',
      organization_id: 'character varying',
      email: 'character varying',
      role: 'character varying',
      token_hash: 'character varying',
      status: 'character varying'
    },
    auth_sessions: {
      id: 'character varying',
      user_id: 'character varying',
      token_hash: 'character varying',
      role: 'character varying',
      expires_at: 'timestamp with time zone'
    },
    password_reset_tokens: {
      id: 'character varying',
      user_id: 'character varying',
      token_hash: 'character varying',
      expires_at: 'timestamp with time zone'
    },
    customer_onboarding_requests: {
      id: 'character varying',
      business_name: 'character varying',
      owner_name: 'character varying',
      contact_email: 'character varying',
      status: 'character varying'
    }
  },
  foreignKeys: [
    { table: 'sessions', column: 'vehicle_plate', foreignTable: 'vehicles', foreignColumn: 'plate' },
    { table: 'sessions', column: 'slot_id', foreignTable: 'slots', foreignColumn: 'slot_id' },
    { table: 'sessions', column: 'contact_id', foreignTable: 'driver_contacts', foreignColumn: 'contact_id' },
    { table: 'evidence', column: 'session_id', foreignTable: 'sessions', foreignColumn: 'session_id' },
    { table: 'payments', column: 'session_id', foreignTable: 'sessions', foreignColumn: 'session_id' },
    { table: 'facilities', column: 'organization_id', foreignTable: 'organizations', foreignColumn: 'id' },
    { table: 'zones', column: 'facility_id', foreignTable: 'facilities', foreignColumn: 'id' },
    { table: 'parking_bays', column: 'facility_id', foreignTable: 'facilities', foreignColumn: 'id' },
    { table: 'subscriptions', column: 'organization_id', foreignTable: 'organizations', foreignColumn: 'id' },
    { table: 'subscriptions', column: 'plan_id', foreignTable: 'subscription_plans', foreignColumn: 'id' },
    { table: 'user_facility_assignments', column: 'user_id', foreignTable: 'users', foreignColumn: 'id' },
    { table: 'user_facility_assignments', column: 'facility_id', foreignTable: 'facilities', foreignColumn: 'id' },
    { table: 'invitations', column: 'organization_id', foreignTable: 'organizations', foreignColumn: 'id' },
    { table: 'auth_sessions', column: 'user_id', foreignTable: 'users', foreignColumn: 'id' },
    { table: 'password_reset_tokens', column: 'user_id', foreignTable: 'users', foreignColumn: 'id' }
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
    'idx_sessions_contact',
    'idx_org_status',
    'idx_facilities_org',
    'idx_zones_facility',
    'idx_bays_facility',
    'idx_bays_org',
    'idx_users_org',
    'idx_users_role',
    'idx_invitations_token',
    'idx_sessions_token',
    'idx_sessions_org',
    'idx_payments_org'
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
      const migration3 = path.join(__dirname, 'migrations', '003_multi_tenant_saas.sql');
      if (fs.existsSync(migration3)) {
        const ddl3 = fs.readFileSync(migration3, 'utf8');
        await db.exec(ddl3);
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

      CREATE TABLE IF NOT EXISTS organizations (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        slug TEXT UNIQUE NOT NULL,
        business_type TEXT DEFAULT 'COMMERCIAL',
        owner_name TEXT,
        contact_email TEXT NOT NULL,
        phone TEXT,
        address TEXT,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS subscription_plans (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        code TEXT UNIQUE NOT NULL,
        max_facilities INTEGER NOT NULL DEFAULT 1,
        max_bays INTEGER NOT NULL DEFAULT 50,
        max_attendants INTEGER NOT NULL DEFAULT 5,
        monthly_price_inr REAL DEFAULT 0,
        features_json TEXT,
        created_at TEXT NOT NULL
      );

      CREATE TABLE IF NOT EXISTS subscriptions (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        plan_id TEXT NOT NULL,
        status TEXT NOT NULL DEFAULT 'ACTIVE',
        facility_limit INTEGER NOT NULL DEFAULT 1,
        bay_limit INTEGER NOT NULL DEFAULT 50,
        attendant_limit INTEGER NOT NULL DEFAULT 5,
        current_period_start TEXT NOT NULL,
        current_period_end TEXT NOT NULL,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (organization_id) REFERENCES organizations(id),
        FOREIGN KEY (plan_id) REFERENCES subscription_plans(id)
      );

      CREATE TABLE IF NOT EXISTS facilities (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        name TEXT NOT NULL,
        code TEXT NOT NULL,
        address TEXT,
        total_capacity INTEGER DEFAULT 0,
        is_active INTEGER DEFAULT 1,
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (organization_id) REFERENCES organizations(id)
      );

      CREATE TABLE IF NOT EXISTS zones (
        id TEXT PRIMARY KEY,
        facility_id TEXT NOT NULL,
        organization_id TEXT NOT NULL,
        name TEXT NOT NULL,
        code TEXT NOT NULL,
        category TEXT DEFAULT 'MIXED',
        is_active INTEGER DEFAULT 1,
        created_at TEXT NOT NULL,
        FOREIGN KEY (facility_id) REFERENCES facilities(id),
        FOREIGN KEY (organization_id) REFERENCES organizations(id)
      );

      CREATE TABLE IF NOT EXISTS parking_bays (
        id TEXT PRIMARY KEY,
        bay_number TEXT NOT NULL,
        zone_id TEXT,
        facility_id TEXT NOT NULL,
        organization_id TEXT NOT NULL,
        category TEXT NOT NULL,
        bay_type TEXT DEFAULT 'STANDARD',
        status TEXT DEFAULT 'VACANT',
        is_active INTEGER DEFAULT 1,
        is_archived INTEGER DEFAULT 0,
        hardware_esp32_id TEXT,
        sensor_status TEXT DEFAULT 'ONLINE',
        created_at TEXT NOT NULL,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (zone_id) REFERENCES zones(id),
        FOREIGN KEY (facility_id) REFERENCES facilities(id),
        FOREIGN KEY (organization_id) REFERENCES organizations(id)
      );

      CREATE TABLE IF NOT EXISTS users (
        id TEXT PRIMARY KEY,
        organization_id TEXT,
        email TEXT UNIQUE NOT NULL,
        username TEXT UNIQUE NOT NULL,
        password_hash TEXT NOT NULL,
        full_name TEXT NOT NULL,
        phone TEXT,
        role TEXT NOT NULL,
        status TEXT DEFAULT 'ACTIVE',
        failed_login_attempts INTEGER DEFAULT 0,
        locked_until TEXT,
        created_at TEXT NOT NULL,
        last_login_at TEXT,
        updated_at TEXT NOT NULL,
        FOREIGN KEY (organization_id) REFERENCES organizations(id)
      );

      CREATE TABLE IF NOT EXISTS user_facility_assignments (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        facility_id TEXT NOT NULL,
        organization_id TEXT NOT NULL,
        gate_name TEXT DEFAULT 'Gate 1 (Main Inbound)',
        shift_label TEXT DEFAULT 'General Shift',
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id),
        FOREIGN KEY (facility_id) REFERENCES facilities(id),
        FOREIGN KEY (organization_id) REFERENCES organizations(id)
      );

      CREATE TABLE IF NOT EXISTS invitations (
        id TEXT PRIMARY KEY,
        organization_id TEXT NOT NULL,
        facility_id TEXT,
        email TEXT NOT NULL,
        role TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        expires_at TEXT NOT NULL,
        status TEXT DEFAULT 'PENDING',
        created_by TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (organization_id) REFERENCES organizations(id),
        FOREIGN KEY (facility_id) REFERENCES facilities(id)
      );

      CREATE TABLE IF NOT EXISTS auth_sessions (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        organization_id TEXT,
        role TEXT NOT NULL,
        ip_address TEXT,
        user_agent TEXT,
        expires_at TEXT NOT NULL,
        revoked_at TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id)
      );

      CREATE TABLE IF NOT EXISTS password_reset_tokens (
        id TEXT PRIMARY KEY,
        user_id TEXT NOT NULL,
        token_hash TEXT UNIQUE NOT NULL,
        expires_at TEXT NOT NULL,
        used_at TEXT,
        created_at TEXT NOT NULL,
        FOREIGN KEY (user_id) REFERENCES users(id)
      );

      CREATE TABLE IF NOT EXISTS customer_onboarding_requests (
        id TEXT PRIMARY KEY,
        business_name TEXT NOT NULL,
        business_type TEXT DEFAULT 'COMMERCIAL',
        owner_name TEXT NOT NULL,
        contact_email TEXT NOT NULL,
        phone TEXT NOT NULL,
        business_address TEXT,
        requirements_json TEXT,
        plan_code TEXT DEFAULT 'GROWTH',
        status TEXT DEFAULT 'PENDING',
        approved_organization_id TEXT,
        notes TEXT,
        created_at TEXT NOT NULL,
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
    addColumnSafe('sessions', 'organization_id TEXT');
    addColumnSafe('sessions', 'facility_id TEXT');
    addColumnSafe('sessions', 'bay_id TEXT');
    addColumnSafe('evidence', 'gcs_bucket TEXT');
    addColumnSafe('evidence', 'gcs_object_path TEXT');
    addColumnSafe('evidence', 'gcs_upload_status TEXT DEFAULT "PENDING"');
    addColumnSafe('evidence', 'cropped_image_path TEXT');
    addColumnSafe('evidence', 'organization_id TEXT');
    addColumnSafe('payments', 'organization_id TEXT');
    addColumnSafe('payments', 'facility_id TEXT');
    addColumnSafe('tariff_configs', 'organization_id TEXT');
    addColumnSafe('tariff_configs', 'facility_id TEXT');
    addColumnSafe('notifications', 'channel TEXT DEFAULT "SMS"');
    addColumnSafe('notifications', 'recipient_email TEXT');
    addColumnSafe('notifications', 'email_subject TEXT');
    addColumnSafe('notifications', 'provider_message_id TEXT');
    addColumnSafe('notifications', 'updated_at TEXT');
    addColumnSafe('notifications', 'organization_id TEXT');
    addColumnSafe('outbox_events', 'organization_id TEXT');
    addColumnSafe('audit_events', 'organization_id TEXT');
    addColumnSafe('audit_events', 'actor_role TEXT');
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

  // Seed Subscription Plans
  const planCountRow = await db.get('SELECT COUNT(*) as count FROM subscription_plans');
  if (!planCountRow || parseInt(planCountRow.count, 10) === 0) {
    const nowIso = new Date().toISOString();
    await db.run(
      `INSERT INTO subscription_plans (id, name, code, max_facilities, max_bays, max_attendants, monthly_price_inr, features_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      'plan_starter', 'Starter Fleet', 'STARTER', 1, 30, 3, 4999.00, '{"hsrp_ocr":true,"upi_qr":true,"analytics":false,"custom_tariffs":false}', nowIso
    );
    await db.run(
      `INSERT INTO subscription_plans (id, name, code, max_facilities, max_bays, max_attendants, monthly_price_inr, features_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      'plan_growth', 'Growth Commercial', 'GROWTH', 5, 200, 20, 14999.00, '{"hsrp_ocr":true,"upi_qr":true,"analytics":true,"custom_tariffs":true}', nowIso
    );
    await db.run(
      `INSERT INTO subscription_plans (id, name, code, max_facilities, max_bays, max_attendants, monthly_price_inr, features_json, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      'plan_enterprise', 'Enterprise Municipal', 'ENTERPRISE', 50, 5000, 200, 49999.00, '{"hsrp_ocr":true,"upi_qr":true,"analytics":true,"custom_tariffs":true,"multi_zone":true,"dedicated_support":true}', nowIso
    );
  }

  // Seed Default Primary Organization (Campus Parking Authority)
  const defaultOrg = await db.get('SELECT id FROM organizations WHERE id = ?', 'org_default_campus');
  if (!defaultOrg) {
    const nowIso = new Date().toISOString();
    await db.run(
      `INSERT INTO organizations (id, name, slug, business_type, owner_name, contact_email, phone, address, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      'org_default_campus', 'Campus Parking Authority', 'campus-parking', 'EDUCATIONAL_CAMPUS', 'Campus Administration', 'admin@campusparking.in', '+91 9800000000', 'Gate 1 Administrative Block, Campus Complex', 'ACTIVE', nowIso, nowIso
    );

    await db.run(
      `INSERT INTO subscriptions (id, organization_id, plan_id, status, facility_limit, bay_limit, attendant_limit, current_period_start, current_period_end, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      'sub_default_campus', 'org_default_campus', 'plan_enterprise', 'ACTIVE', 50, 5000, 200, nowIso, new Date(Date.now() + 365*24*3600*1000).toISOString(), nowIso, nowIso
    );

    await db.run(
      `INSERT INTO facilities (id, organization_id, name, code, address, total_capacity, is_active, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      'fac_default_gate1', 'org_default_campus', 'Main Campus Facility - Gate 1', 'CAMPUS-FAC-01', 'Gate 1 Inbound, Dual-Zone Parking Area', 28, 1, nowIso, nowIso
    );

    await db.run(
      `INSERT INTO zones (id, facility_id, organization_id, name, code, category, is_active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT (id) DO NOTHING`,
      'zone_default_2w', 'fac_default_gate1', 'org_default_campus', 'Zone A (Two-Wheelers)', 'ZONE-A', '2W', nowIso
    );
    await db.run(
      `INSERT INTO zones (id, facility_id, organization_id, name, code, category, is_active, created_at)
       VALUES (?, ?, ?, ?, ?, ?, 1, ?)
       ON CONFLICT (id) DO NOTHING`,
      'zone_default_4w', 'fac_default_gate1', 'org_default_campus', 'Zone B (Four-Wheelers)', 'ZONE-B', '4W', nowIso
    );
  }

  // Seed / Sync Parking Bays from Slots
  const bayCountRow = await db.get('SELECT COUNT(*) as count FROM parking_bays');
  if (!bayCountRow || parseInt(bayCountRow.count, 10) === 0) {
    const allSlots = await db.all('SELECT * FROM slots');
    for (const s of allSlots) {
      const zoneId = s.category === '2W' ? 'zone_default_2w' : 'zone_default_4w';
      await db.run(
        `INSERT INTO parking_bays (id, bay_number, zone_id, facility_id, organization_id, category, bay_type, status, is_active, is_archived, hardware_esp32_id, sensor_status, created_at, updated_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, 0, ?, ?, ?, ?)
         ON CONFLICT (id) DO NOTHING`,
        s.slot_id, s.slot_id, zoneId, 'fac_default_gate1', 'org_default_campus', s.category, 'STANDARD', s.is_occupied === 1 ? 'OCCUPIED' : 'VACANT', s.hardware_esp32_id, s.sensor_status || 'ONLINE', new Date().toISOString(), new Date().toISOString()
      );
    }
  }

  // Backfill existing sessions/payments/tariffs/evidence with default tenant context
  try {
    await db.run("UPDATE sessions SET organization_id = 'org_default_campus', facility_id = 'fac_default_gate1', bay_id = slot_id WHERE organization_id IS NULL");
    await db.run("UPDATE evidence SET organization_id = 'org_default_campus' WHERE organization_id IS NULL");
    await db.run("UPDATE payments SET organization_id = 'org_default_campus', facility_id = 'fac_default_gate1' WHERE organization_id IS NULL");
    await db.run("UPDATE tariff_configs SET organization_id = 'org_default_campus', facility_id = 'fac_default_gate1' WHERE organization_id IS NULL");
    await db.run("UPDATE notifications SET organization_id = 'org_default_campus' WHERE organization_id IS NULL");
    await db.run("UPDATE outbox_events SET organization_id = 'org_default_campus' WHERE organization_id IS NULL");
    await db.run("UPDATE audit_events SET organization_id = 'org_default_campus' WHERE organization_id IS NULL");
  } catch (_) {}

  // Seed Initial Users with scrypt password hashes
  const superAdmin = await db.get('SELECT id FROM users WHERE role = ?', 'PLATFORM_SUPER_ADMIN');
  if (!superAdmin) {
    const nowIso = new Date().toISOString();
    // Default Super Admin: superadmin / SuperAdmin2026!
    await db.run(
      `INSERT INTO users (id, organization_id, email, username, password_hash, full_name, phone, role, status, created_at, updated_at)
       VALUES (?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      'usr_platform_super_admin', 'superadmin@eparkniyantran.in', 'superadmin', 'scrypt$N=16384,r=8,p=1$f4212b022f540e48fb7e918cb8fa575e$bf2bf3d9bbf567040cba34b5131c52ea790aa4c21af61e8735470e988ec5bf5d95439e29954b15e9952a8b0dae3692057f40f2c1d0fd242129cdf0b6042cd732', 'Platform Super Administrator', '+91 9999999999', 'PLATFORM_SUPER_ADMIN', 'ACTIVE', nowIso, nowIso
    );

    // Default Org Admin: campus_admin / CampusAdmin2026!
    await db.run(
      `INSERT INTO users (id, organization_id, email, username, password_hash, full_name, phone, role, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      'usr_campus_admin', 'org_default_campus', 'admin@campusparking.in', 'campus_admin', 'scrypt$N=16384,r=8,p=1$6692c4c08be18e2a2aae5fdfcb99e9f6$895dedde2d487acae532ada7aa1b6ae3e6e134d5edb0f454c2dafdcd84b7aa16ed09f8b77640a1790b14e3ff88469317aa675e0110c04ebc8dc05e85d941a0ca', 'Campus Operations Administrator', '+91 9800000001', 'ORGANIZATION_ADMIN', 'ACTIVE', nowIso, nowIso
    );

    // Default Attendant: OP-ATTENDANT-01 / Attendant2026!
    await db.run(
      `INSERT INTO users (id, organization_id, email, username, password_hash, full_name, phone, role, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      'usr_attendant_01', 'org_default_campus', 'attendant@campusparking.in', 'OP-ATTENDANT-01', 'scrypt$N=16384,r=8,p=1$994ffdb2d6cda29fe6c9af9005775038$6f3dd12920ff6633bf128aab92f7a9c590b1ce3dde1ae3d050335f341bfa3303b6d43ef43d175b173052b1fd2f82ed9ddd63ae13fc78eef5db8149dcc73d9281', 'Gate 1 Duty Attendant', '+91 9800000002', 'ATTENDANT', 'ACTIVE', nowIso, nowIso
    );

    // Facility assignments
    await db.run(
      `INSERT INTO user_facility_assignments (id, user_id, facility_id, organization_id, gate_name, shift_label, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      'ufa_attendant_01', 'usr_attendant_01', 'fac_default_gate1', 'org_default_campus', 'Gate 1 (Main Inbound)', 'Morning Shift (08:00 - 16:00)', nowIso
    );
    await db.run(
      `INSERT INTO user_facility_assignments (id, user_id, facility_id, organization_id, gate_name, shift_label, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT (id) DO NOTHING`,
      'ufa_campus_admin', 'usr_campus_admin', 'fac_default_gate1', 'org_default_campus', 'All Gates', 'General Management', nowIso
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
