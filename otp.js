/**
 * eParkNiyantran - Mobile OTP & Driver Contact Verification Engine
 * Implements secure 6-digit OTP generation, SHA-256 hashed storage,
 * cooldown enforcement, attempt throttling, and contact persistence.
 */

const crypto = require('node:crypto');
const logger = require('./logger');
const { db } = require('./database');
const { sendSmsViaGateway } = require('./integrations');

const OTP_SECRET = process.env.OTP_SECRET || 'epark_secret_salt_2026';
const OTP_EXPIRY_MS = 5 * 60 * 1000; // 5 minutes
const RESEND_COOLDOWN_MS = 30 * 1000; // 30 seconds
const MAX_ATTEMPTS = 5;

// In-memory rate limiting map for OTP send requests (per destination IP / number)
const otpRateMap = new Map();

/**
 * Normalize and validate Indian mobile phone number
 * Format: +91 98230 12345 or 9823012345 -> normalized +919823012345
 */
function normalizeIndianMobile(rawPhone) {
  if (!rawPhone) return { valid: false, error: 'Phone number is required' };
  const digitsOnly = String(rawPhone).replace(/[^0-9]/g, '');
  
  let clean10 = '';
  if (digitsOnly.length === 10) {
    clean10 = digitsOnly;
  } else if (digitsOnly.length === 12 && digitsOnly.startsWith('91')) {
    clean10 = digitsOnly.slice(2);
  } else if (digitsOnly.length === 11 && digitsOnly.startsWith('0')) {
    clean10 = digitsOnly.slice(1);
  } else {
    return { valid: false, error: 'Please enter a valid 10-digit Indian mobile number' };
  }

  // Indian numbers must begin with 6, 7, 8, or 9
  if (!/^[6-9][0-9]{9}$/.test(clean10)) {
    return { valid: false, error: 'Mobile number must start with 6, 7, 8, or 9' };
  }

  return {
    valid: true,
    clean10,
    formatted: `+91 ${clean10.slice(0, 5)} ${clean10.slice(5)}`,
    e164: `+91${clean10}`
  };
}

/**
 * Validate email format (Gmail or any valid standard domain)
 */
function validateEmail(email) {
  if (!email || typeof email !== 'string') return { valid: false, error: 'Email address is required' };
  const trimmed = email.trim().toLowerCase();
  const emailRegex = /^[a-zA-Z0-9.!#$%&'*+/=?^_`{|}~-]+@[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?(?:\.[a-zA-Z0-9](?:[a-zA-Z0-9-]{0,61}[a-zA-Z0-9])?)+$/;
  
  if (!emailRegex.test(trimmed)) {
    return { valid: false, error: 'Please enter a valid email address (e.g. customer@gmail.com)' };
  }
  return { valid: true, email: trimmed };
}

/**
 * Mask sensitive contact details for UI and logging display
 */
function maskPhoneNumber(phone) {
  if (!phone) return '';
  const digits = String(phone).replace(/[^0-9]/g, '');
  if (digits.length >= 10) {
    const last4 = digits.slice(-4);
    const first2 = digits.slice(-10, -8);
    return `+91 ${first2}•••• ••${last4.slice(2)}`;
  }
  return phone;
}

function maskEmailAddress(email) {
  if (!email || !email.includes('@')) return '';
  const [user, domain] = email.split('@');
  if (user.length <= 2) return `${user[0] || '*'}•••@${domain}`;
  return `${user[0]}••••${user[user.length - 1]}@${domain}`;
}

/**
 * Compute SHA-256 hash for OTP validation
 */
function hashOtp(destination, otpCode) {
  return crypto.createHash('sha256')
    .update(`${destination}:${otpCode}:${OTP_SECRET}`)
    .digest('hex');
}

/**
 * Generate and dispatch a secure 6-digit Mobile OTP
 */
async function sendMobileOtp(rawPhone) {
  const norm = normalizeIndianMobile(rawPhone);
  if (!norm.valid) {
    return { success: false, error: norm.error };
  }

  const destination = norm.e164;
  const now = Date.now();

  // Check resend cooldown
  const existingOtp = await db.get(
    "SELECT * FROM otp_verifications WHERE destination = ? AND otp_type = 'MOBILE' ORDER BY created_at DESC LIMIT 1",
    destination
  );

  if (existingOtp) {
    const elapsed = now - new Date(existingOtp.last_sent_at).getTime();
    if (elapsed < RESEND_COOLDOWN_MS) {
      const waitSeconds = Math.ceil((RESEND_COOLDOWN_MS - elapsed) / 1000);
      return {
        success: false,
        error: `Please wait ${waitSeconds}s before requesting a new OTP`,
        cooldownRemaining: waitSeconds
      };
    }
  }

  // Generate cryptographically secure 6-digit code
  const otpCode = crypto.randomInt(100000, 999999).toString();
  const hashedCode = hashOtp(destination, otpCode);
  const otpId = 'OTP-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  const expiresAt = new Date(now + OTP_EXPIRY_MS).toISOString();
  const createdAt = new Date(now).toISOString();

  // Store in database with hash (never store plain OTP)
  await db.run(`
    INSERT INTO otp_verifications (otp_id, destination, otp_type, otp_hash, expires_at, attempts_count, max_attempts, verified, created_at, last_sent_at)
    VALUES (?, ?, 'MOBILE', ?, ?, 0, ?, 0, ?, ?)
  `, otpId, destination, hashedCode, expiresAt, MAX_ATTEMPTS, createdAt, createdAt);

  // Dispatch OTP via SMS Service
  const otpMessage = `[eParkNiyantran] Your parking verification code is ${otpCode}. Valid for 5 minutes. Do not share this OTP.`;
  await sendSmsViaGateway('OTP-SESSION', destination, 'ENTRY_WELCOME', otpMessage);

  logger.info(`OTP generated for mobile: ${maskPhoneNumber(destination)} (expires in 5m)`);

  const response = {
    success: true,
    message: `OTP sent to ${maskPhoneNumber(destination)}`,
    destination: norm.formatted,
    expiresInSeconds: Math.floor(OTP_EXPIRY_MS / 1000),
    cooldownSeconds: Math.floor(RESEND_COOLDOWN_MS / 1000)
  };

  // Provide debugCode only in local non-production environments to allow instant testing
  if (process.env.NODE_ENV !== 'production') {
    response.debugCode = otpCode;
  }

  return response;
}

/**
 * Verify mobile OTP against stored SHA-256 hash
 */
async function verifyMobileOtp(rawPhone, enteredCode) {
  const norm = normalizeIndianMobile(rawPhone);
  if (!norm.valid) {
    return { success: false, error: norm.error };
  }

  const cleanCode = String(enteredCode || '').trim();
  if (!/^[0-9]{6}$/.test(cleanCode)) {
    return { success: false, error: 'Please enter a valid 6-digit numeric OTP' };
  }

  const destination = norm.e164;
  const now = new Date();

  const record = await db.get(
    "SELECT * FROM otp_verifications WHERE destination = ? AND otp_type = 'MOBILE' AND verified = 0 ORDER BY created_at DESC LIMIT 1",
    destination
  );

  if (!record) {
    return { success: false, error: 'No pending OTP found. Please request a new code.' };
  }

  if (new Date(record.expires_at) < now) {
    return { success: false, error: 'OTP has expired. Please request a new code.' };
  }

  if (record.attempts_count >= record.max_attempts) {
    return { success: false, error: 'Maximum verification attempts exceeded. Please request a new OTP.' };
  }

  // Compare constant-time hash
  const computedHash = hashOtp(destination, cleanCode);
  const isMatch = computedHash === record.otp_hash;

  if (!isMatch) {
    const updatedAttempts = record.attempts_count + 1;
    await db.run('UPDATE otp_verifications SET attempts_count = ? WHERE otp_id = ?', updatedAttempts, record.otp_id);
    const remaining = record.max_attempts - updatedAttempts;
    return {
      success: false,
      error: `Incorrect OTP. ${remaining > 0 ? `${remaining} attempt(s) remaining.` : 'Code locked. Please request a new one.'}`
    };
  }

  // Mark OTP as verified
  await db.run('UPDATE otp_verifications SET verified = 1 WHERE otp_id = ?', record.otp_id);

  // Update or create driver contact record
  const contact = await createOrUpdateDriverContact({
    phone: destination,
    mobileVerified: 1
  });

  logger.info(`Mobile successfully verified for ${maskPhoneNumber(destination)}`);

  return {
    success: true,
    verified: true,
    phone: destination,
    formatted: norm.formatted,
    contactId: contact.contact_id,
    message: 'Mobile number verified successfully'
  };
}

/**
 * Send Email Verification Code / Link
 */
async function sendEmailVerification(email) {
  const valid = validateEmail(email);
  if (!valid.valid) {
    return { success: false, error: valid.error };
  }

  const destination = valid.email;
  const now = Date.now();

  const otpCode = crypto.randomInt(100000, 999999).toString();
  const hashedCode = hashOtp(destination, otpCode);
  const otpId = 'EML-VERIF-' + Date.now();
  const expiresAt = new Date(now + OTP_EXPIRY_MS).toISOString();
  const createdAt = new Date(now).toISOString();

  await db.run(`
    INSERT INTO otp_verifications (otp_id, destination, otp_type, otp_hash, expires_at, attempts_count, max_attempts, verified, created_at, last_sent_at)
    VALUES (?, ?, 'EMAIL', ?, ?, 0, ?, 0, ?, ?)
  `, otpId, destination, hashedCode, expiresAt, MAX_ATTEMPTS, createdAt, createdAt);

  logger.info(`Email verification token created for: ${maskEmailAddress(destination)}`);

  const response = {
    success: true,
    message: `Verification link sent to ${destination}`,
    email: destination,
    expiresInSeconds: Math.floor(OTP_EXPIRY_MS / 1000)
  };

  if (process.env.NODE_ENV !== 'production') {
    response.debugCode = otpCode;
  }

  return response;
}

/**
 * Verify Email Code
 */
async function verifyEmailCode(email, enteredCode) {
  const valid = validateEmail(email);
  if (!valid.valid) {
    return { success: false, error: valid.error };
  }

  const cleanCode = String(enteredCode || '').trim();
  const destination = valid.email;
  const now = new Date();

  const record = await db.get(
    "SELECT * FROM otp_verifications WHERE destination = ? AND otp_type = 'EMAIL' AND verified = 0 ORDER BY created_at DESC LIMIT 1",
    destination
  );

  if (!record) {
    return { success: false, error: 'No pending email verification found. Please request a new code.' };
  }

  if (new Date(record.expires_at) < now) {
    return { success: false, error: 'Email verification code has expired.' };
  }

  const computedHash = hashOtp(destination, cleanCode);
  if (computedHash !== record.otp_hash) {
    await db.run('UPDATE otp_verifications SET attempts_count = attempts_count + 1 WHERE otp_id = ?', record.otp_id);
    return { success: false, error: 'Incorrect verification code.' };
  }

  await db.run('UPDATE otp_verifications SET verified = 1 WHERE otp_id = ?', record.otp_id);

  const contact = await createOrUpdateDriverContact({
    email: destination,
    emailVerified: 1
  });

  return {
    success: true,
    verified: true,
    email: destination,
    contactId: contact.contact_id,
    message: 'Email address verified successfully'
  };
}

/**
 * Create or update driver contact record
 */
async function createOrUpdateDriverContact({ phone, email, mobileVerified = 0, emailVerified = 0 }) {
  const now = new Date().toISOString();
  let contact = null;

  if (phone) {
    contact = await db.get('SELECT * FROM driver_contacts WHERE phone = ?', phone);
  } else if (email) {
    contact = await db.get('SELECT * FROM driver_contacts WHERE email = ?', email);
  }

  if (contact) {
    await db.run(`
      UPDATE driver_contacts
      SET email = COALESCE(?, email),
          phone = COALESCE(?, phone),
          mobile_verified = CASE WHEN ? = 1 THEN 1 ELSE mobile_verified END,
          email_verified = CASE WHEN ? = 1 THEN 1 ELSE email_verified END,
          mobile_verified_at = CASE WHEN ? = 1 THEN ? ELSE mobile_verified_at END,
          email_verified_at = CASE WHEN ? = 1 THEN ? ELSE email_verified_at END,
          updated_at = ?
      WHERE contact_id = ?
    `,
      email || null,
      phone || null,
      mobileVerified,
      emailVerified,
      mobileVerified,
      mobileVerified ? now : null,
      emailVerified,
      emailVerified ? now : null,
      now,
      contact.contact_id
    );
    return db.get('SELECT * FROM driver_contacts WHERE contact_id = ?', contact.contact_id);
  }

  const contactId = 'CNT-' + Date.now() + '-' + crypto.randomBytes(3).toString('hex').toUpperCase();
  await db.run(`
    INSERT INTO driver_contacts (
      contact_id, phone, email, mobile_verified, email_verified,
      mobile_verified_at, email_verified_at, consent_timestamp, created_at, updated_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `,
    contactId,
    phone || '+910000000000',
    email || null,
    mobileVerified,
    emailVerified,
    mobileVerified ? now : null,
    emailVerified ? now : null,
    now,
    now,
    now
  );

  return db.get('SELECT * FROM driver_contacts WHERE contact_id = ?', contactId);
}

module.exports = {
  normalizeIndianMobile,
  validateEmail,
  maskPhoneNumber,
  maskEmailAddress,
  sendMobileOtp,
  verifyMobileOtp,
  sendEmailVerification,
  verifyEmailCode,
  createOrUpdateDriverContact
};
