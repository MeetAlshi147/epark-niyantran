/**
 * eParkNiyantran - Security, Rate Limiting & Admin Authentication Middleware
 */

const crypto = require('node:crypto');
const util = require('node:util');
const logger = require('./logger');

const scryptAsync = util.promisify(crypto.scrypt);

// Sliding window in-memory rate limiter
const rateLimitMap = new Map();
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
const MAX_REQUESTS_PER_WINDOW = 120; // 120 requests per minute per IP

// Login Brute-Force Rate Limiting (5 failures -> 15 min lock)
const loginFailuresMap = new Map();
const LOGIN_LOCKOUT_WINDOW_MS = 15 * 60 * 1000;
const MAX_LOGIN_FAILURES = 5;

// Periodic cleanup of stale rate-limit buckets every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitMap.entries()) {
    if (now - entry.startTime > RATE_LIMIT_WINDOW_MS) {
      rateLimitMap.delete(ip);
    }
  }
  for (const [key, entry] of loginFailuresMap.entries()) {
    if (entry.lockedUntil && entry.lockedUntil < now) {
      loginFailuresMap.delete(key);
    } else if (!entry.lockedUntil && now - entry.firstFailure > LOGIN_LOCKOUT_WINDOW_MS) {
      loginFailuresMap.delete(key);
    }
  }
}, 5 * 60 * 1000).unref();

/**
 * Apply secure HTTP headers
 */
function applySecurityHeaders(res) {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'SAMEORIGIN');
  res.setHeader('X-XSS-Protection', '1; mode=block');
  res.setHeader('Referrer-Policy', 'strict-origin-when-cross-origin');
  res.setHeader('Permissions-Policy', 'camera=*, geolocation=(), microphone=()');
}

/**
 * Handle CORS headers safely
 */
function applyCorsHeaders(req, res) {
  const allowedOrigin = process.env.CORS_ORIGIN || '*';
  res.setHeader('Access-Control-Allow-Origin', allowedOrigin);
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Operator-Id, X-Role, X-Admin-Key, X-Operator-Token');
  res.setHeader('Access-Control-Allow-Credentials', 'true');
}

/**
 * Check IP rate limit
 */
function checkRateLimit(req, res) {
  // Extract client IP (supporting Cloud Run / reverse proxy headers)
  const clientIp = (req.headers['x-forwarded-for'] || req.socket.remoteAddress || '127.0.0.1').split(',')[0].trim();
  const now = Date.now();

  let clientEntry = rateLimitMap.get(clientIp);
  if (!clientEntry || (now - clientEntry.startTime) > RATE_LIMIT_WINDOW_MS) {
    clientEntry = { count: 1, startTime: now };
    rateLimitMap.set(clientIp, clientEntry);
  } else {
    clientEntry.count++;
  }

  if (clientEntry.count > MAX_REQUESTS_PER_WINDOW) {
    logger.warn(`Rate limit exceeded for IP: ${clientIp}`, { ip: clientIp, count: clientEntry.count });
    res.writeHead(429, {
      'Content-Type': 'application/json',
      'Retry-After': '60'
    });
    res.end(JSON.stringify({
      success: false,
      error: 'Too Many Requests. Please slow down and try again after a minute.'
    }));
    return false;
  }

  return true;
}

/**
 * Track failed login attempts and enforce 15-minute temporary lockout
 */
function recordLoginAttempt(identifier, success) {
  if (!identifier) return;
  const key = identifier.toLowerCase().trim();
  if (success) {
    loginFailuresMap.delete(key);
    return;
  }
  const now = Date.now();
  const entry = loginFailuresMap.get(key) || { count: 0, firstFailure: now, lockedUntil: null };
  if (entry.lockedUntil && entry.lockedUntil > now) {
    return;
  }
  if (now - entry.firstFailure > LOGIN_LOCKOUT_WINDOW_MS) {
    entry.count = 1;
    entry.firstFailure = now;
    entry.lockedUntil = null;
  } else {
    entry.count += 1;
  }

  if (entry.count >= MAX_LOGIN_FAILURES) {
    entry.lockedUntil = now + LOGIN_LOCKOUT_WINDOW_MS;
    logger.warn(`Account/IP locked due to ${entry.count} consecutive failed login attempts: ${key}`);
  }
  loginFailuresMap.set(key, entry);
}

function isAccountLocked(identifier) {
  if (!identifier) return { locked: false, remainingSeconds: 0 };
  const key = identifier.toLowerCase().trim();
  const entry = loginFailuresMap.get(key);
  if (!entry || !entry.lockedUntil) return { locked: false, remainingSeconds: 0 };
  const now = Date.now();
  if (now < entry.lockedUntil) {
    return {
      locked: true,
      remainingSeconds: Math.ceil((entry.lockedUntil - now) / 1000)
    };
  }
  loginFailuresMap.delete(key);
  return { locked: false, remainingSeconds: 0 };
}

/**
 * Password Hashing & Verification with Asynchronous Node.js crypto.scrypt
 */
async function hashPassword(password) {
  if (!password || typeof password !== 'string') {
    throw new Error('Valid password string required for hashing');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = await scryptAsync(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 });
  return `scrypt$N=16384,r=8,p=1$${salt}$${derivedKey.toString('hex')}`;
}

async function verifyPassword(password, storedHash) {
  if (!password || !storedHash || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'scrypt') {
    return false;
  }
  const params = {};
  for (const item of parts[1].split(',')) {
    const [k, v] = item.split('=');
    params[k] = parseInt(v, 10);
  }
  const salt = parts[2];
  const originalDerivedKeyHex = parts[3];
  const originalDerivedKey = Buffer.from(originalDerivedKeyHex, 'hex');

  try {
    const derivedKey = await scryptAsync(password, salt, originalDerivedKey.length, {
      N: params.N || 16384,
      r: params.r || 8,
      p: params.p || 1,
      maxmem: 32 * 1024 * 1024
    });

    if (derivedKey.length !== originalDerivedKey.length) {
      return false;
    }
    return crypto.timingSafeEqual(derivedKey, originalDerivedKey);
  } catch (_) {
    return false;
  }
}

function hashPasswordSync(password) {
  if (!password || typeof password !== 'string') {
    throw new Error('Valid password string required for hashing');
  }
  const salt = crypto.randomBytes(16).toString('hex');
  const derivedKey = crypto.scryptSync(password, salt, 64, { N: 16384, r: 8, p: 1, maxmem: 32 * 1024 * 1024 });
  return `scrypt$N=16384,r=8,p=1$${salt}$${derivedKey.toString('hex')}`;
}

function verifyPasswordSync(password, storedHash) {
  if (!password || !storedHash || typeof storedHash !== 'string') {
    return false;
  }
  const parts = storedHash.split('$');
  if (parts.length !== 4 || parts[0] !== 'scrypt') {
    return false;
  }
  const params = {};
  for (const item of parts[1].split(',')) {
    const [k, v] = item.split('=');
    params[k] = parseInt(v, 10);
  }
  const salt = parts[2];
  const originalDerivedKeyHex = parts[3];
  const originalDerivedKey = Buffer.from(originalDerivedKeyHex, 'hex');

  const derivedKey = crypto.scryptSync(password, salt, originalDerivedKey.length, {
    N: params.N || 16384,
    r: params.r || 8,
    p: params.p || 1,
    maxmem: 32 * 1024 * 1024
  });

  if (derivedKey.length !== originalDerivedKey.length) {
    return false;
  }
  return crypto.timingSafeEqual(derivedKey, originalDerivedKey);
}

/**
 * Cryptographic Token Utilities
 */
function generateCryptographicToken(bytes = 32) {
  return crypto.randomBytes(bytes).toString('hex');
}

function hashToken(token) {
  if (!token || typeof token !== 'string') return '';
  return crypto.createHash('sha256').update(token.trim()).digest('hex');
}

/**
 * Cookie Helpers
 */
function parseCookies(req) {
  const cookieHeader = req.headers['cookie'] || '';
  const cookies = {};
  if (!cookieHeader) return cookies;
  for (const part of cookieHeader.split(';')) {
    const [name, ...rest] = part.trim().split('=');
    if (name) {
      cookies[name] = decodeURIComponent(rest.join('='));
    }
  }
  return cookies;
}

function setSessionCookie(res, token) {
  const isProd = process.env.NODE_ENV === 'production';
  const cookieVal = `epark_session=${token}; Path=/; HttpOnly; SameSite=Lax; Max-Age=86400${isProd ? '; Secure' : ''}`;
  res.setHeader('Set-Cookie', cookieVal);
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', 'epark_session=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0');
}

/**
 * Database Session Management
 */
async function createAuthSession(db, userId, organizationId, role = 'ATTENDANT', ipAddress = '', userAgent = '', expiresInMs = 24 * 60 * 60 * 1000, username = '') {
  const sessionId = 'ses_auth_' + crypto.randomBytes(8).toString('hex');
  const normalizedRole = (role || 'ATTENDANT').toLowerCase();
  const rawToken = generateOperatorToken(username || userId, normalizedRole, expiresInMs);
  const tokenHash = hashToken(rawToken);
  const now = new Date();
  const expiresAt = new Date(now.getTime() + expiresInMs).toISOString();
  const nowIso = now.toISOString();

  await db.run(
    `INSERT INTO auth_sessions (id, user_id, organization_id, role, token_hash, ip_address, user_agent, expires_at, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    sessionId,
    userId,
    organizationId || null,
    (role || 'ATTENDANT').toUpperCase(),
    tokenHash,
    ipAddress,
    (userAgent || '').slice(0, 255),
    expiresAt,
    nowIso
  );

  return {
    sessionId,
    token: rawToken,
    expiresAt
  };
}

async function verifyAuthSession(db, rawToken) {
  if (!rawToken || typeof rawToken !== 'string') {
    return { valid: false, error: 'Session token required' };
  }
  const tokenHash = hashToken(rawToken);
  const sessionRow = await db.get(
    `SELECT s.id as session_id, s.user_id, s.organization_id, s.role as session_role, s.expires_at, s.revoked_at,
            u.username, u.email, u.full_name, u.role as user_role, u.status as user_status,
            o.name as organization_name, o.slug as organization_slug, o.status as org_status
     FROM auth_sessions s
     JOIN users u ON s.user_id = u.id
     LEFT JOIN organizations o ON s.organization_id = o.id
     WHERE s.token_hash = ?`,
    tokenHash
  );

  if (!sessionRow) {
    return { valid: false, error: 'Invalid session token' };
  }

  if (sessionRow.revoked_at) {
    return { valid: false, revoked: true, error: 'Session has been revoked' };
  }

  if (new Date(sessionRow.expires_at).getTime() < Date.now()) {
    return { valid: false, error: 'Session has expired' };
  }

  if (sessionRow.user_status !== 'ACTIVE') {
    return { valid: false, error: 'User account is suspended or inactive' };
  }

  if (sessionRow.organization_id && sessionRow.org_status === 'SUSPENDED') {
    return { valid: false, error: 'Organization account is suspended' };
  }

  return {
    valid: true,
    user: {
      id: sessionRow.user_id,
      username: sessionRow.username,
      email: sessionRow.email,
      fullName: sessionRow.full_name,
      role: sessionRow.user_role || sessionRow.session_role,
      status: sessionRow.user_status,
      organizationId: sessionRow.organization_id
    },
    organization: sessionRow.organization_id ? {
      id: sessionRow.organization_id,
      name: sessionRow.organization_name,
      slug: sessionRow.organization_slug,
      status: sessionRow.org_status
    } : null,
    sessionId: sessionRow.session_id,
    expiresAt: sessionRow.expires_at
  };
}

async function revokeAuthSession(db, rawToken) {
  if (!rawToken) return false;
  const tokenHash = hashToken(rawToken);
  const nowIso = new Date().toISOString();
  await db.run(
    `UPDATE auth_sessions SET revoked_at = ? WHERE token_hash = ? AND revoked_at IS NULL`,
    nowIso,
    tokenHash
  );
  return true;
}

async function revokeAllUserSessions(db, userId) {
  if (!userId) return false;
  const nowIso = new Date().toISOString();
  await db.run(
    `UPDATE auth_sessions SET revoked_at = ? WHERE user_id = ? AND revoked_at IS NULL`,
    nowIso,
    userId
  );
  return true;
}

/**
 * Verify administrator authentication for protected management routes
 */
function verifyAdminAuth(req) {
  const configuredAdminKey = process.env.ADMIN_API_KEY;
  const isProduction = process.env.NODE_ENV === 'production';

  // In production, missing ADMIN_API_KEY must FAIL CLOSED
  if (!configuredAdminKey || !configuredAdminKey.trim()) {
    if (isProduction) {
      logger.error('CRITICAL SECURITY: Admin request rejected because ADMIN_API_KEY is not configured in production environment.');
      return { authorized: false, error: 'Unauthorized: Admin authentication is not configured in production.' };
    }
    // In local development or testing only, allow with explicit warning
    logger.warn('ADMIN_API_KEY is not configured. Request permitted in non-production mode only.');
    return { authorized: true, warning: 'ADMIN_API_KEY is not configured' };
  }

  const authHeader = req.headers['authorization'] || '';
  const adminKeyHeader = req.headers['x-admin-key'] || '';

  const bearerToken = authHeader.toLowerCase().startsWith('bearer ')
    ? authHeader.slice(7).trim()
    : '';

  let queryKey = '';
  try {
    const parsed = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
    queryKey = parsed.searchParams.get('key') || parsed.searchParams.get('token') || '';
  } catch (_) {}

  const providedKey = bearerToken || adminKeyHeader || queryKey;
  if (!providedKey) {
    return { authorized: false, error: 'Unauthorized: Valid Admin API Key required' };
  }

  const keyHash = crypto.createHash('sha256').update(String(configuredAdminKey)).digest();
  const providedHash = crypto.createHash('sha256').update(String(providedKey)).digest();

  if (crypto.timingSafeEqual(keyHash, providedHash)) {
    return { authorized: true };
  }

  return { authorized: false, error: 'Unauthorized: Invalid Admin API Key' };
}

// -----------------------------------------------------------------------------
// Attendant / Operator Server-Side Session Token Authentication
// -----------------------------------------------------------------------------

function getOperatorTokenSecret() {
  const secret = process.env.OPERATOR_AUTH_SECRET;
  if (!secret || !secret.trim()) {
    if (process.env.NODE_ENV === 'production') {
      throw new Error('CRITICAL SECURITY: Dedicated OPERATOR_AUTH_SECRET is required in production environment.');
    }
    return 'dev-test-operator-auth-token-secret-2026';
  }
  return secret.trim();
}

function generateOperatorToken(operatorId, role = 'attendant', expiresInMs = 12 * 60 * 60 * 1000) {
  if (!operatorId || typeof operatorId !== 'string') {
    throw new Error('Valid operatorId is required to generate operator session token');
  }

  const tokenSecret = getOperatorTokenSecret();
  const nowSec = Math.floor(Date.now() / 1000);
  const expSec = nowSec + Math.floor(expiresInMs / 1000);

  const payload = {
    sub: operatorId.trim(),
    role: role.trim().toLowerCase(),
    iat: nowSec,
    exp: expSec,
    nonce: crypto.randomBytes(8).toString('hex')
  };

  const payloadB64 = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const signature = crypto
    .createHmac('sha256', tokenSecret)
    .update(payloadB64)
    .digest('base64url');

  return `${payloadB64}.${signature}`;
}

function verifyOperatorToken(token) {
  if (!token || typeof token !== 'string') {
    return { valid: false, error: 'Missing operator session token' };
  }

  const parts = token.trim().split('.');
  if (parts.length !== 2) {
    return { valid: false, error: 'Malformed operator token structure' };
  }

  const [payloadB64, providedSig] = parts;

  let tokenSecret;
  try {
    tokenSecret = getOperatorTokenSecret();
  } catch (err) {
    return { valid: false, error: err.message };
  }

  const expectedSig = crypto
    .createHmac('sha256', tokenSecret)
    .update(payloadB64)
    .digest('base64url');

  const providedBuffer = Buffer.from(providedSig);
  const expectedBuffer = Buffer.from(expectedSig);

  if (providedBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(providedBuffer, expectedBuffer)) {
    return { valid: false, error: 'Invalid operator token signature' };
  }

  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch (_) {
    return { valid: false, error: 'Invalid operator token payload encoding' };
  }

  const nowSec = Math.floor(Date.now() / 1000);
  if (!payload.exp || payload.exp < nowSec) {
    return { valid: false, error: 'Operator session token has expired' };
  }

  if (!payload.sub) {
    return { valid: false, error: 'Operator token missing subject identifier' };
  }

  return {
    valid: true,
    operatorId: payload.sub,
    role: payload.role || 'attendant'
  };
}

function verifyOperatorAuth(req) {
  const authHeader = req.headers['authorization'] || '';
  const opTokenHeader = req.headers['x-operator-token'] || '';

  let rawToken = '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    rawToken = authHeader.slice(7).trim();
  } else if (opTokenHeader) {
    rawToken = opTokenHeader.trim();
  }

  if (rawToken) {
    const verified = verifyOperatorToken(rawToken);
    if (verified.valid) {
      return {
        authorized: true,
        operatorId: verified.operatorId,
        role: verified.role,
        source: 'token'
      };
    }
  }

  const adminKeyHeader = req.headers['x-admin-key'] || '';
  if (adminKeyHeader || (rawToken && process.env.ADMIN_API_KEY && rawToken === process.env.ADMIN_API_KEY)) {
    const adminAuth = verifyAdminAuth(req);
    if (adminAuth.authorized) {
      return {
        authorized: true,
        operatorId: 'OP-ADMIN',
        role: 'admin',
        source: 'admin_key'
      };
    }
  }

  return {
    authorized: false,
    error: 'Unauthorized: Valid attendant session token or admin authorization required'
  };
}

/**
 * Unified Async Authenticator: Session Cookie / Bearer Token / Operator Token / Admin Key
 */
async function authenticateRequest(req, db) {
  const cookies = parseCookies(req);
  let rawToken = cookies.epark_session || '';

  const authHeader = req.headers['authorization'] || '';
  if (!rawToken && authHeader.toLowerCase().startsWith('bearer ')) {
    rawToken = authHeader.slice(7).trim();
  }

  if (!rawToken && req.headers['x-operator-token']) {
    rawToken = req.headers['x-operator-token'].trim();
  }

  // 1. Session token from auth_sessions table
  if (rawToken) {
    const verified = await verifyAuthSession(db, rawToken);
    if (verified.valid) {
      let assignedFacilities = [];
      try {
        assignedFacilities = await db.all(
          `SELECT facility_id, gate_name, shift_label FROM user_facility_assignments WHERE user_id = ?`,
          verified.user.id
        );
      } catch (_) {}

      return {
        authorized: true,
        user: { ...verified.user, assignedFacilities: assignedFacilities || [] },
        organization: verified.organization,
        role: (verified.user.role || 'ATTENDANT').toUpperCase(),
        operatorId: verified.user.username,
        sessionId: verified.sessionId,
        token: rawToken,
        source: 'session'
      };
    } else if (verified.revoked) {
      return {
        authorized: false,
        error: 'Unauthorized: Session has been revoked'
      };
    }
  }

  // 2. Legacy operator token
  if (rawToken && rawToken.includes('.')) {
    const verifiedOp = verifyOperatorToken(rawToken);
    if (verifiedOp.valid) {
      return {
        authorized: true,
        user: {
          id: verifiedOp.operatorId,
          username: verifiedOp.operatorId,
          role: verifiedOp.role.toUpperCase() === 'ADMIN' ? 'PLATFORM_SUPER_ADMIN' : 'ATTENDANT',
          organizationId: 'org_default_campus',
          assignedFacilities: [{ facility_id: 'fac_default_gate1', gate_name: 'Gate 1', shift_label: 'Default' }]
        },
        organization: { id: 'org_default_campus', name: 'Campus Parking', slug: 'campus-parking', status: 'ACTIVE' },
        role: verifiedOp.role.toUpperCase() === 'ADMIN' ? 'PLATFORM_SUPER_ADMIN' : 'ATTENDANT',
        operatorId: verifiedOp.operatorId,
        source: 'operator_token'
      };
    }
  }

  // 3. Admin Key
  const adminKeyHeader = req.headers['x-admin-key'] || '';
  if (adminKeyHeader || (rawToken && process.env.ADMIN_API_KEY && rawToken === process.env.ADMIN_API_KEY)) {
    const adminAuth = verifyAdminAuth(req);
    if (adminAuth.authorized) {
      return {
        authorized: true,
        user: {
          id: 'usr_platform_super_admin',
          username: 'superadmin',
          role: 'PLATFORM_SUPER_ADMIN',
          organizationId: null,
          assignedFacilities: []
        },
        organization: null,
        role: 'PLATFORM_SUPER_ADMIN',
        operatorId: 'OP-ADMIN',
        source: 'admin_key'
      };
    }
  }

  return {
    authorized: false,
    error: 'Unauthorized: Authentication required'
  };
}

/**
 * Role Check helper
 */
function checkRole(reqAuth, allowedRoles = []) {
  if (!reqAuth || !reqAuth.authorized) {
    return { authorized: false, status: 401, error: 'Authentication required' };
  }
  if (!allowedRoles || allowedRoles.length === 0) {
    return { authorized: true };
  }
  const role = (reqAuth.role || '').toUpperCase();
  const normalizedAllowed = allowedRoles.map(r => r.toUpperCase());
  if (!normalizedAllowed.includes(role)) {
    return { authorized: false, status: 403, error: `Forbidden: Requires role [${normalizedAllowed.join(', ')}]` };
  }
  return { authorized: true };
}

module.exports = {
  applySecurityHeaders,
  applyCorsHeaders,
  checkRateLimit,
  recordLoginAttempt,
  isAccountLocked,
  hashPassword,
  verifyPassword,
  hashPasswordSync,
  verifyPasswordSync,
  generateCryptographicToken,
  hashToken,
  parseCookies,
  setSessionCookie,
  clearSessionCookie,
  createAuthSession,
  verifyAuthSession,
  revokeAuthSession,
  revokeAllUserSessions,
  verifyAdminAuth,
  getOperatorTokenSecret,
  generateOperatorToken,
  verifyOperatorToken,
  verifyOperatorAuth,
  authenticateRequest,
  checkRole
};

