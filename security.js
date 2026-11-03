/**
 * eParkNiyantran - Security, Rate Limiting & Admin Authentication Middleware
 */

const crypto = require('node:crypto');
const logger = require('./logger');

// Sliding window in-memory rate limiter
const rateLimitMap = new Map();
const RATE_LIMIT_WINDOW_MS = 60 * 1000; // 1 minute
const MAX_REQUESTS_PER_WINDOW = 120; // 120 requests per minute per IP

// Periodic cleanup of stale rate-limit buckets every 5 minutes
setInterval(() => {
  const now = Date.now();
  for (const [ip, entry] of rateLimitMap.entries()) {
    if (now - entry.startTime > RATE_LIMIT_WINDOW_MS) {
      rateLimitMap.delete(ip);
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
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization, X-Operator-Id, X-Role, X-Admin-Key');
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

  // Also support URL query parameter 'key' or 'token' (e.g., file downloads /api/export?key=...)
  let queryKey = '';
  try {
    const parsed = new URL(req.url, 'http://' + (req.headers.host || 'localhost'));
    queryKey = parsed.searchParams.get('key') || parsed.searchParams.get('token') || '';
  } catch (_) {}

  const providedKey = bearerToken || adminKeyHeader || queryKey;
  if (!providedKey) {
    return { authorized: false, error: 'Unauthorized: Valid Admin API Key required' };
  }

  // Constant-time comparison using fixed 32-byte SHA-256 digests
  // Prevents buffer length mismatches and character-by-character timing attacks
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

/**
 * Resolve dedicated secret for attendant/operator token signing and verification.
 * Strict Requirement:
 * In production mode, OPERATOR_AUTH_SECRET must be explicitly configured.
 * Unrelated secrets (such as PII_HASH_SALT or EXIT_PASS_SECRET) must never be silently reused.
 */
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

/**
 * Generate a cryptographically signed session token for an authenticated operator
 *
 * @param {string} operatorId - Normalized operator username/ID (e.g. OP-ATTENDANT-01)
 * @param {string} role - Role assigned to operator ('attendant', 'supervisor', 'admin')
 * @param {number} expiresInMs - Token validity duration in milliseconds (default: 12 hours)
 * @returns {string} Encoded token: "<base64Payload>.<hmacSignature>"
 */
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

/**
 * Verify a signed operator session token
 *
 * @param {string} token - The "<base64Payload>.<signature>" token string
 * @returns {object} { valid: boolean, operatorId?: string, role?: string, error?: string }
 */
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

  // Recompute expected HMAC signature
  const expectedSig = crypto
    .createHmac('sha256', tokenSecret)
    .update(payloadB64)
    .digest('base64url');

  // Constant-time signature comparison to prevent timing side channels
  const providedBuffer = Buffer.from(providedSig);
  const expectedBuffer = Buffer.from(expectedSig);

  if (providedBuffer.length !== expectedBuffer.length || !crypto.timingSafeEqual(providedBuffer, expectedBuffer)) {
    return { valid: false, error: 'Invalid operator token signature' };
  }

  // Parse payload
  let payload;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, 'base64url').toString('utf8'));
  } catch (_) {
    return { valid: false, error: 'Invalid operator token payload encoding' };
  }

  // Validate expiration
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

/**
 * Middleware: Verify operator authorization from HTTP request
 *
 * Strict Requirement:
 * Operator identity MUST come from a verified server-side authenticated session or token.
 * Unauthenticated headers (x-operator-id), request body fields (body.operator_id),
 * or unauthenticated default fallbacks (OP-ATTENDANT-01) are NEVER treated as proof of authorization!
 *
 * @param {object} req - HTTP request object
 * @returns {object} { authorized: boolean, operatorId?: string, role?: string, error?: string, source?: string }
 */
function verifyOperatorAuth(req) {
  const authHeader = req.headers['authorization'] || '';
  const opTokenHeader = req.headers['x-operator-token'] || '';

  let rawToken = '';
  if (authHeader.toLowerCase().startsWith('bearer ')) {
    rawToken = authHeader.slice(7).trim();
  } else if (opTokenHeader) {
    rawToken = opTokenHeader.trim();
  }

  // 1. If an operator token was provided, verify its cryptographic signature and validity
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

  // 2. Check if an explicit admin key was provided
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

  // Strict Fail-Closed: Unauthenticated requests (or spoofed x-operator-id / body.operator_id) are NEVER authorized
  return {
    authorized: false,
    error: 'Unauthorized: Valid attendant session token or admin authorization required'
  };
}

module.exports = {
  applySecurityHeaders,
  applyCorsHeaders,
  checkRateLimit,
  verifyAdminAuth,
  getOperatorTokenSecret,
  generateOperatorToken,
  verifyOperatorToken,
  verifyOperatorAuth
};
