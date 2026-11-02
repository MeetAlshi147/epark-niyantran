const crypto = require('crypto');

/**
 * Smart Parking Management System - Billing & Tariff Engine
 * Implements Section 8 of the Implementation Plan and College Parking System Flow.
 */

// Default standard tariff table according to specification
const DEFAULT_TARIFF = {
  version: 'v1.0.0',
  name: 'Standard Marketplace / College Tariff',
  freeGracePeriodSeconds: 15 * 60, // < 15 min = Nil
  tiers: [
    { maxSeconds: 15 * 60 - 1, label: '< 15 minutes', basicCharge: 0, pendingFineCharge: 50, banDays: 0 },
    { maxSeconds: 60 * 60, label: 'Up to 60 minutes', basicCharge: 100, pendingFineCharge: 200, banDays: 0 },
    { maxSeconds: 90 * 60, label: 'Up to 90 minutes', basicCharge: 250, pendingFineCharge: 500, banDays: 0 },
    { maxSeconds: 180 * 60, label: 'Up to 180 minutes', basicCharge: 500, pendingFineCharge: 1000, banDays: 0 },
    { maxSeconds: Infinity, label: '> 180 minutes', basicCharge: 1000, pendingFineCharge: 2000, banDays: 10 }
  ],
  latePaymentFinePerDay: 100, // ₹100-per-day late payment fine
  agencyFeePercentage: 10,   // 10% paid to parking personnel agency
  twoWheelerDiscountFactor: 0.5 // Optional 50% concession for two-wheelers
};

/**
 * Calculate parking charges based on duration, pending fine flag, and vehicle category.
 *
 * @param {number} durationSeconds - Duration parked in seconds
 * @param {boolean} hasPendingFine - Whether vehicle has an existing unpaid violation
 * @param {string} vehicleCategory - '2W' (two-wheeler) or '4W' (four-wheeler)
 * @param {object} customTariff - Optional custom tariff overriding defaults
 * @returns {object} Calculated charges and ban status
 */
function calculateParkingCharge(durationSeconds, hasPendingFine = false, vehicleCategory = '4W', customTariff = DEFAULT_TARIFF) {
  const seconds = Math.max(0, Math.floor(durationSeconds));
  const tariff = customTariff || DEFAULT_TARIFF;
  
  // Find applicable tier
  let matchedTier = tariff.tiers[tariff.tiers.length - 1];
  for (const tier of tariff.tiers) {
    if (seconds <= tier.maxSeconds) {
      matchedTier = tier;
      break;
    }
  }

  // 1. Base parking fee for vehicle category
  const basePaise = toPaise(matchedTier.basicCharge);
  const categoryMultiplier = vehicleCategory === '2W' ? (tariff.twoWheelerDiscountFactor || 0.5) : 1.0;
  const basicPaise = Math.round(basePaise * categoryMultiplier);
  const basicCharge = fromPaise(basicPaise);

  // 2. Pending violation fine (applies ONLY if vehicle has an existing unpaid violation)
  const finePaise = hasPendingFine ? toPaise(Math.max(0, matchedTier.pendingFineCharge - matchedTier.basicCharge)) : 0;
  const fineAmount = fromPaise(finePaise);

  // 3. Total amount strictly reconciles: basicCharge + fineAmount === totalAmount
  const totalPaise = basicPaise + finePaise;
  const totalAmount = fromPaise(totalPaise);

  // 4. Agency split: exactly configured % of basic parking charge in integer paise
  const agencySharePaise = Math.round(basicPaise * (tariff.agencyFeePercentage / 100));
  const agencyShare = fromPaise(agencySharePaise);

  // 5. Facility split: remaining basic charge + 100% of fine amount in integer paise
  // Exactly reconciles: agencySharePaise + facilitySharePaise === totalPaise
  const facilitySharePaise = totalPaise - agencySharePaise;
  const facilityShare = fromPaise(facilitySharePaise);

  // Ban flag: if duration > 180 minutes, propose 10-day parking ban
  const appliesBan = matchedTier.banDays > 0;
  const banDays = matchedTier.banDays || 0;

  return {
    durationSeconds: seconds,
    durationFormatted: formatDuration(seconds),
    tierLabel: matchedTier.label,
    hasPendingFine: !!hasPendingFine,
    vehicleCategory,
    // When hasPendingFine is true, matchedTier table defines combined basicCharge for backwards compatibility
    basicCharge: hasPendingFine ? fromPaise(basicPaise + finePaise) : basicCharge,
    pureParkingFee: basicCharge,
    standardRate: fromPaise(basePaise),
    rawStandardCharge: matchedTier.basicCharge,
    fineAmount,
    totalAmount,
    totalPaise,
    agencyShare,
    facilityShare,
    appliesBan,
    banDays,
    proposedBan: appliesBan,
    isBanEnforced: false, // Non-enforced flag pending legal/policy authorization
    tariffVersion: tariff.version
  };
}

/**
 * Calculate late fine for overdue unpaid sessions
 * @param {number} daysOverdue
 * @param {object} customTariff
 */
function calculateOverdueFine(daysOverdue, customTariff = DEFAULT_TARIFF) {
  const days = Math.max(0, Math.floor(daysOverdue));
  const rate = customTariff.latePaymentFinePerDay || 100;
  return fromPaise(toPaise(days * rate));
}

/**
 * Determine if a 5-minute reminder should be scheduled or sent
 * 5 minutes before the next tier boundary.
 *
 * @param {number} currentDurationSeconds
 * @param {object} customTariff
 */
function checkFiveMinuteReminder(currentDurationSeconds, customTariff = DEFAULT_TARIFF) {
  const reminderWindowSeconds = 5 * 60; // 5 minutes before tier end
  const tariff = customTariff || DEFAULT_TARIFF;

  for (const tier of tariff.tiers) {
    if (tier.maxSeconds !== Infinity) {
      const reminderThreshold = tier.maxSeconds - reminderWindowSeconds;
      if (currentDurationSeconds >= reminderThreshold && currentDurationSeconds < tier.maxSeconds) {
        const remainingSeconds = tier.maxSeconds - currentDurationSeconds;
        return {
          shouldTrigger: true,
          approachingTier: tier.label,
          remainingSeconds,
          remainingMinutes: Math.ceil(remainingSeconds / 60),
          message: `Your vehicle is 5 minutes away from exceeding the ${tier.label} parking slab. Please exit or prepare for the next tariff tier.`
        };
      }
    }
  }

  return { shouldTrigger: false };
}

/**
 * Format seconds into HH:MM:SS or readable text
 */
function formatDuration(seconds) {
  const h = Math.floor(seconds / 3600);
  const m = Math.floor((seconds % 3600) / 60);
  const s = seconds % 60;
  if (h > 0) {
    return `${h}h ${m}m ${s}s`;
  }
  return `${m}m ${s}s`;
}

/**
 * Safe Financial & Currency Arithmetic Helpers
 * Converts any currency input (number, string from PostgreSQL NUMERIC, etc.)
 * into integer minor units (paise: 1 INR = 100 paise) to prevent float rounding
 * and accidental string concatenation in financial operations.
 */
function toPaise(amount) {
  if (amount === null || amount === undefined || amount === '') return 0;
  if (typeof amount === 'number') {
    if (isNaN(amount) || !isFinite(amount)) return 0;
    return Math.round(amount * 100);
  }
  const cleanStr = String(amount).trim().replace(/,/g, '');
  const num = parseFloat(cleanStr);
  if (isNaN(num) || !isFinite(num)) return 0;
  return Math.round(num * 100);
}

function fromPaise(paise) {
  return Math.round(paise) / 100;
}

function toCurrency(amount) {
  return fromPaise(toPaise(amount));
}

/**
 * Calculate duration in integer seconds from start time to end time
 * Ensures strictly non-negative integer seconds.
 */
function calculateParkingDuration(entryTime, exitTime = new Date()) {
  if (!entryTime) return 0;
  const start = new Date(entryTime).getTime();
  const end = new Date(exitTime).getTime();
  if (isNaN(start) || isNaN(end)) return 0;
  return Math.max(0, Math.floor((end - start) / 1000));
}

/**
 * Retrieve the dedicated EXIT_PASS_SECRET.
 * Requires an explicit secret from environment / Secret Manager and fails closed when missing.
 */
function getExitPassSecret() {
  const secret = process.env.EXIT_PASS_SECRET || process.env.PII_HASH_SALT;
  if (!secret) {
    if (process.env.NODE_ENV === 'test') {
      return 'test_only_exit_pass_secret_dedicated_32_bytes_min!';
    }
    throw new Error('CRITICAL SECURITY: EXIT_PASS_SECRET is missing. Dedicated exit-pass signing secret from Secret Manager is required.');
  }
  return secret;
}

/**
 * Generate a complete, immutable parking invoice with flat slab pricing,
 * pending fine separation, 10% agency fee, and free grace period awareness.
 */
function generateParkingInvoice(session, currentTime = new Date(), customTariff = DEFAULT_TARIFF, vehicle = null) {
  if (!session) throw new Error('Session is required to generate parking invoice');
  const durationSeconds = calculateParkingDuration(session.entry_time, currentTime);
  const hasPendingFine = Boolean((vehicle && vehicle.has_pending_fine) || session.has_pending_fine);
  const category = (vehicle && vehicle.category) || session.category || '4W';
  const billing = calculateParkingCharge(durationSeconds, hasPendingFine, category, customTariff);

  const basicCharge = billing.pureParkingFee;
  const fineAmount = billing.fineAmount;
  const totalAmount = billing.totalAmount;
  const totalPaise = billing.totalPaise;
  const agencyShare = billing.agencyShare;
  const facilityShare = billing.facilityShare;

  return {
    sessionId: session.session_id,
    vehiclePlate: session.vehicle_plate,
    slotId: session.slot_id,
    category,
    entryTime: session.entry_time,
    calculatedAt: new Date(currentTime).toISOString(),
    durationSeconds,
    durationFormatted: billing.durationFormatted,
    tierLabel: billing.tierLabel,
    basicCharge,
    hasPendingFine,
    fineAmount,
    totalAmount,
    totalPaise,
    agencyShare,
    facilityShare,
    appliesBan: billing.appliesBan,
    banDays: billing.banDays,
    proposedBan: billing.proposedBan,
    isBanEnforced: false, // Non-enforced flag pending policy approval
    tariffVersion: billing.tariffVersion,
    isZeroCharge: totalAmount === 0 && fineAmount === 0 && !hasPendingFine,
    isFreeGracePeriod: durationSeconds < (customTariff?.freeGracePeriodSeconds || 15 * 60)
  };
}

/**
 * Check whether the 15-minute post-payment exit authorization window is currently active.
 */
function checkExitAuthorizationWindow(authorizedAt, currentTime = new Date(), graceMinutes = 15) {
  if (!authorizedAt) return { valid: false, expired: true, error: 'No authorization timestamp provided' };
  const authTime = new Date(authorizedAt).getTime();
  const curTime = new Date(currentTime).getTime();
  if (isNaN(authTime) || isNaN(curTime)) return { valid: false, expired: true, error: 'Invalid timestamp' };

  const graceSeconds = graceMinutes * 60;
  const elapsedSeconds = Math.max(0, Math.floor((curTime - authTime) / 1000));

  if (elapsedSeconds <= graceSeconds) {
    return {
      valid: true,
      expired: false,
      graceMinutes,
      elapsedSeconds,
      remainingSeconds: graceSeconds - elapsedSeconds,
      remainingMinutes: Math.ceil((graceSeconds - elapsedSeconds) / 60)
    };
  }

  return {
    valid: false,
    expired: true,
    graceMinutes,
    elapsedSeconds,
    excessSeconds: elapsedSeconds - graceSeconds,
    excessMinutes: Math.ceil((elapsedSeconds - graceSeconds) / 60)
  };
}

/**
 * Generate a cryptographically signed exit authorization pass
 * Valid for 15 minutes after backend verification.
 */
function generateExitPass(session, paymentRecord = {}, secret = null) {
  const signingSecret = secret || getExitPassSecret();
  if (!signingSecret) {
    throw new Error('CRITICAL SECURITY: EXIT_PASS_SECRET is missing. Cannot generate exit pass.');
  }

  const authorizedAt = paymentRecord.confirmation_timestamp || new Date().toISOString();
  const expiresAt = new Date(new Date(authorizedAt).getTime() + 15 * 60 * 1000).toISOString();
  const sessionId = session.session_id || session.sessionId;
  const plate = session.vehicle_plate || session.vehiclePlate;
  const slotId = session.slot_id || session.slotId;
  const paidAmount = toCurrency(paymentRecord.amount || 0);
  const paymentId = paymentRecord.payment_id || paymentRecord.paymentId || 'COMPLIMENTARY';

  const payload = `${sessionId}|${plate}|${slotId}|${paidAmount}|${paymentId}|${authorizedAt}`;
  const signature = crypto.createHmac('sha256', signingSecret).update(payload).digest('hex');

  return {
    passId: 'PASS-' + Date.now(),
    sessionId,
    vehiclePlate: plate,
    slotId,
    paidAmount,
    paymentId,
    authorizedAt,
    expiresAt,
    graceMinutes: 15,
    signature
  };
}

/**
 * Verify integrity and validity of an exit authorization pass
 */
function verifyExitPass(pass, secret = null) {
  const signingSecret = secret || getExitPassSecret();
  if (!signingSecret) {
    throw new Error('CRITICAL SECURITY: EXIT_PASS_SECRET is missing. Cannot verify exit pass.');
  }

  if (!pass || !pass.sessionId || !pass.authorizedAt || !pass.signature) {
    return { valid: false, error: 'Malformed exit authorization pass' };
  }

  const payload = `${pass.sessionId}|${pass.vehiclePlate}|${pass.slotId}|${toCurrency(pass.paidAmount)}|${pass.paymentId}|${pass.authorizedAt}`;
  const expectedSignature = crypto.createHmac('sha256', signingSecret).update(payload).digest('hex');

  let isSignatureValid = false;
  try {
    const expBuf = Buffer.from(expectedSignature, 'utf8');
    const sigBuf = Buffer.from(pass.signature, 'utf8');
    if (expBuf.length === sigBuf.length && crypto.timingSafeEqual(expBuf, sigBuf)) {
      isSignatureValid = true;
    }
  } catch (_) {
    isSignatureValid = false;
  }

  if (!isSignatureValid) {
    return { valid: false, error: 'Exit pass digital signature mismatch' };
  }

  return checkExitAuthorizationWindow(pass.authorizedAt, new Date(), pass.graceMinutes || 15);
}

module.exports = {
  DEFAULT_TARIFF,
  calculateParkingDuration,
  calculateParkingCharge,
  calculateOverdueFine,
  checkFiveMinuteReminder,
  generateParkingInvoice,
  checkExitAuthorizationWindow,
  getExitPassSecret,
  generateExitPass,
  verifyExitPass,
  formatDuration,
  toPaise,
  fromPaise,
  toCurrency
};
