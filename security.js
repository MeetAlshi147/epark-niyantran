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

module.exports = {
  applySecurityHeaders,
  applyCorsHeaders,
  checkRateLimit,
  verifyAdminAuth
};
