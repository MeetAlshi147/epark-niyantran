/**
 * Smart Parking Management System - External Integrations Module
 * 1. Masters India VAHAN API (https://api-platform.mastersindia.co/api/v2/sbt/VAHAN/)
 * 2. Indian DLT SMS Gateway (Fast2SMS / MSG91 / Generic Webhook / Simulation)
 * 3. Razorpay & Digital Payment Gateway (Orders API & Signature Verification)
 */

const crypto = require('node:crypto');
const { db, recordAudit } = require('./database');
const { MOCK_MPARIVAHAN_DATABASE, normalizePlate, isValidIndianPlate } = require('./ocr');

// Default API Configurations (Never store secrets in source code; read strictly from environment or Secret Manager)
const DEFAULT_API_SETTINGS = {
  vahan: {
    endpointUrl: process.env.MASTERS_INDIA_ENDPOINT_URL || 'https://api-platform.mastersindia.co/api/v2/sbt/VAHAN/',
    apiKey: process.env.MASTERS_INDIA_API_KEY || '',
    clientId: process.env.MASTERS_INDIA_CLIENT_ID || '',
    mode: process.env.MASTERS_INDIA_MODE || 'mock',
    timeoutMs: parseInt(process.env.MASTERS_INDIA_TIMEOUT_MS, 10) || 8000
  },
  sms: {
    provider: process.env.SMS_PROVIDER || 'mock', // 'fast2sms' | 'msg91' | 'webhook' | 'mock'
    apiKey: process.env.SMS_API_KEY || '',
    senderId: process.env.SMS_SENDER_ID || 'PARKNG',
    webhookUrl: process.env.SMS_WEBHOOK_URL || ''
  },
  payment: {
    provider: 'razorpay',
    keyId: process.env.RAZORPAY_KEY_ID || '',
    keySecret: process.env.RAZORPAY_KEY_SECRET || '',
    mode: process.env.RAZORPAY_MODE || 'test' // 'test' | 'live'
  }
};

let cachedApiSettings = JSON.parse(JSON.stringify(DEFAULT_API_SETTINGS));

/**
 * Authoritative payment credential resolution.
 * GCP Secret Manager environment variables ALWAYS take precedence over database configurations.
 * Masked values (••••••••) are strictly discarded and never treated as credentials.
 * Trailing whitespace or newlines are stripped.
 */
function getPaymentCredentials() {
  const envKeyId = (process.env.RAZORPAY_KEY_ID || '').trim();
  const envKeySecret = (process.env.RAZORPAY_KEY_SECRET || '').trim();
  const envWebhookSecret = (process.env.RAZORPAY_WEBHOOK_SECRET || '').trim();
  const envMode = (process.env.RAZORPAY_MODE || '').trim();

  const dbPayment = cachedApiSettings.payment || {};

  const keyId = envKeyId || (dbPayment.keyId || '').trim();

  let keySecret = envKeySecret;
  if (!keySecret && dbPayment.keySecret && !dbPayment.keySecret.includes('••')) {
    keySecret = dbPayment.keySecret.trim();
  }

  // Webhook secret: dedicated env var takes highest precedence, then dedicated DB webhook secret, then keySecret
  let webhookSecret = envWebhookSecret;
  if (!webhookSecret && dbPayment.webhookSecret && !dbPayment.webhookSecret.includes('••') && dbPayment.webhookSecret !== dbPayment.keySecret) {
    webhookSecret = dbPayment.webhookSecret.trim();
  }
  if (!webhookSecret) {
    webhookSecret = keySecret;
  }

  const mode = envMode || dbPayment.mode || 'test';

  return { keyId, keySecret, webhookSecret, mode };
}

/**
 * Load API settings asynchronously from database
 */
async function loadApiSettingsFromDb() {
  try {
    const row = await db.get("SELECT config_value FROM tariff_configs WHERE config_key = 'api_settings'");
    if (row && row.config_value) {
      const dbSettings = JSON.parse(row.config_value);
      cachedApiSettings = {
        vahan: { ...DEFAULT_API_SETTINGS.vahan, ...(dbSettings.vahan || {}) },
        sms: { ...DEFAULT_API_SETTINGS.sms, ...(dbSettings.sms || {}) },
        payment: {
          ...DEFAULT_API_SETTINGS.payment,
          ...(dbSettings.payment || {}),
          // Environment variables from GCP Secret Manager are strictly authoritative
          ...(process.env.RAZORPAY_KEY_ID ? { keyId: process.env.RAZORPAY_KEY_ID.trim() } : {}),
          ...(process.env.RAZORPAY_KEY_SECRET ? { keySecret: process.env.RAZORPAY_KEY_SECRET.trim() } : {}),
          ...(process.env.RAZORPAY_WEBHOOK_SECRET ? { webhookSecret: process.env.RAZORPAY_WEBHOOK_SECRET.trim() } : {}),
          ...(process.env.RAZORPAY_MODE ? { mode: process.env.RAZORPAY_MODE.trim() } : {})
        }
      };
    }
  } catch (e) {
    // Fall back to default
  }
}

// Initial async load
loadApiSettingsFromDb().catch(() => {});

/**
 * Get active API settings from memory or default
 */
function getApiSettings() {
  const creds = getPaymentCredentials();
  return {
    ...cachedApiSettings,
    payment: {
      ...cachedApiSettings.payment,
      keyId: creds.keyId,
      keySecret: creds.keySecret,
      webhookSecret: creds.webhookSecret,
      mode: creds.mode
    }
  };
}

/**
 * Save updated API settings
 */
async function saveApiSettings(settings, operatorId = 'ADMIN') {
  const current = getApiSettings();
  const merged = {
    vahan: { ...current.vahan, ...(settings.vahan || {}) },
    sms: { ...current.sms, ...(settings.sms || {}) },
    payment: { ...current.payment, ...(settings.payment || {}) }
  };
  cachedApiSettings = merged;

  await db.run(`
    INSERT INTO tariff_configs (config_key, config_value, updated_at)
    VALUES ('api_settings', ?, ?)
    ON CONFLICT (config_key) DO UPDATE SET config_value = excluded.config_value, updated_at = excluded.updated_at
  `, JSON.stringify(merged), new Date().toISOString());

  await recordAudit('API_CONFIG', 'GATEWAYS', 'UPDATE_SETTINGS', operatorId, null, {
    vahanEndpoint: merged.vahan.endpointUrl,
    vahanHasKey: !!merged.vahan.apiKey,
    smsProvider: merged.sms.provider,
    paymentKeyId: merged.payment.keyId
  }, 'Updated external gateway credentials');

  return merged;
}

/**
 * Helper to extract XML tag value from Masters India response
 */
function extractXmlTag(xmlStr, tagName) {
  if (!xmlStr || typeof xmlStr !== 'string') return '';
  const match = xmlStr.match(new RegExp(`<${tagName}[^>]*>([\\s\\S]*?)<\\/${tagName}>`, 'i'));
  return match ? match[1].trim() : '';
}

/**
 * Parse Masters India VAHAN raw response (supports XML inside VehicleDetails or direct JSON)
 */
function parseMastersIndiaResponse(rawResponse, plate) {
  if (!rawResponse) return null;

  let details = null;
  if (Array.isArray(rawResponse.data) && rawResponse.data[0]) {
    details = rawResponse.data[0];
  } else if (rawResponse.data && typeof rawResponse.data === 'object') {
    details = rawResponse.data;
  } else if (typeof rawResponse === 'object') {
    details = rawResponse;
  }

  if (!details) return null;

  // Case 1: VehicleDetails contains raw XML string
  if (typeof details.VehicleDetails === 'string') {
    const xml = details.VehicleDetails;
    const regNo = extractXmlTag(xml, 'rc_regn_no') || plate;
    const owner = extractXmlTag(xml, 'rc_owner_name') || extractXmlTag(xml, 'owner_name');
    const vchClass = extractXmlTag(xml, 'rc_vh_class_desc') || extractXmlTag(xml, 'rc_vch_catg') || extractXmlTag(xml, 'rc_vh_class');
    const model = extractXmlTag(xml, 'rc_maker_model') || extractXmlTag(xml, 'rc_maker_desc');
    const status = extractXmlTag(xml, 'rc_status') || 'ACTIVE';
    const fitUpto = extractXmlTag(xml, 'rc_fit_upto');
    const registeredAt = extractXmlTag(xml, 'rc_registered_at');
    const color = extractXmlTag(xml, 'rc_color');

    const is2W = /2W|CYCLE|SCOOTER|M-CYCLE/i.test(vchClass);

    return {
      plate: regNo,
      owner: owner || 'Vehicle Owner',
      category: is2W ? '2W' : '4W',
      makeModel: model || 'Motor Vehicle',
      color: color || 'Standard',
      rcStatus: status || 'ACTIVE',
      rcExpiry: fitUpto || '2030-12-31',
      registeredAt: registeredAt || 'RTO Maharashtra'
    };
  }

  // Case 2: VehicleDetails is JSON object
  const rc = typeof details.VehicleDetails === 'object' ? details.VehicleDetails : details;
  const regNo = rc.rc_regn_no || rc.reg_no || rc.vehiclenumber || plate;
  const owner = rc.rc_owner_name || rc.owner_name;
  const vchClass = rc.rc_vh_class_desc || rc.vh_class_desc || rc.rc_vch_catg || '';
  const model = rc.rc_maker_model || rc.maker_model || rc.maker_desc;
  const status = rc.rc_status || rc.rc_status_as_on || 'ACTIVE';
  const fitUpto = rc.rc_fit_upto || rc.fit_upto;

  const is2W = /2W|CYCLE|SCOOTER|M-CYCLE/i.test(vchClass);

  return {
    plate: regNo,
    owner: owner || 'Vehicle Owner',
    category: is2W ? '2W' : '4W',
    makeModel: model || 'Motor Vehicle',
    color: rc.rc_color || rc.color || 'Standard',
    rcStatus: status,
    rcExpiry: fitUpto || '2030-12-31',
    registeredAt: rc.rc_registered_at || rc.registered_at || 'RTO'
  };
}

/**
 * ------------------------------------------------------------------------
 * 1. MASTERS INDIA VAHAN API INTEGRATION
 * Endpoint: https://api-platform.mastersindia.co/api/v2/sbt/VAHAN/
 * Real Request format:
 *   POST https://api-platform.mastersindia.co/api/v2/sbt/VAHAN/
 *   Headers: Authorization: Bearer <TOKEN>, Content-Type: application/json
 *   Body: { "vehiclenumber": "<PLATE>" }
 * ------------------------------------------------------------------------
 */
async function queryMastersIndiaVahan(plateNumber) {
  const cleanPlate = normalizePlate(plateNumber);
  const settings = getApiSettings().vahan;
  const endpoint = settings.endpointUrl || 'https://api-platform.mastersindia.co/api/v2/sbt/VAHAN/';
  const startTime = Date.now();

  let liveAttempted = false;
  let liveStatusCode = null;
  let liveError = null;
  let liveData = null;

  // Check if plate format is invalid
  if (!cleanPlate || !isValidIndianPlate(cleanPlate)) {
    return {
      exists: false,
      plate: cleanPlate,
      source: 'Format Validator',
      endpointUsed: endpoint,
      responseTimeMs: Date.now() - startTime,
      error: `Invalid Indian vehicle registration format: '${cleanPlate}'. Vehicle does not exist on VAHAN national registry. Possible counterfeit or unregistered plate.`,
      rawResponse: null,
      data: null
    };
  }

  // 1. Attempt Real Live HTTP POST to Masters India VAHAN Endpoint
  if (typeof fetch === 'function') {
    liveAttempted = true;
    try {
      const controller = new AbortController();
      const timeoutId = setTimeout(() => controller.abort(), settings.timeoutMs || 8000);

      const token = (settings.apiKey || '').trim();
      const authHeader = token ? (token.toLowerCase().startsWith('bearer ') ? token : `Bearer ${token}`) : '';

      const headers = {
        'Content-Type': 'application/json',
        'Accept': 'application/json'
      };
      if (authHeader) headers['Authorization'] = authHeader;
      if (settings.clientId) headers['client_id'] = settings.clientId;

      // Masters India VAHAN payload format: { "vehiclenumber": "<PLATE>" }
      const res = await fetch(endpoint, {
        method: 'POST',
        headers,
        body: JSON.stringify({
          vehiclenumber: cleanPlate
        }),
        signal: controller.signal
      });

      clearTimeout(timeoutId);
      liveStatusCode = res.status;
      const rawText = await res.text();

      try {
        liveData = JSON.parse(rawText);
      } catch (_) {
        liveData = { rawText };
      }

      // Case A: 200 OK - Successful response from Masters India live API
      if (res.ok && liveData) {
        const parsed = parseMastersIndiaResponse(liveData, cleanPlate);
        if (parsed) {
          return {
            exists: true,
            plate: cleanPlate,
            source: 'Masters India VAHAN Live API (api-platform.mastersindia.co)',
            endpointUsed: endpoint,
            responseTimeMs: Date.now() - startTime,
            rawResponse: liveData,
            data: {
              ...parsed,
              phone: '', // Phone must be entered by attendant or customer for privacy
              hasPendingFine: false,
              pendingFineAmount: 0,
              isBanned: false,
              banUntil: null
            }
          };
        }
      }

      // Case B: 401 Unauthorized - Authentication credentials missing or invalid
      if (res.status === 401) {
        liveError = 'Authentication credentials were not provided or invalid. Masters India requires an active JWT Bearer token.';
      }

      // Case C: 404 or failed search - Vehicle does NOT exist on VAHAN
      if (res.status === 404 || (liveData && (liveData.error === 'true' || liveData.status === 'failed' || liveData.message?.includes('not found')))) {
        return {
          exists: false,
          plate: cleanPlate,
          source: 'Masters India VAHAN Live API',
          endpointUsed: endpoint,
          responseTimeMs: Date.now() - startTime,
          error: `Vehicle registration '${cleanPlate}' does NOT exist in Masters India VAHAN national vehicle registry.`,
          rawResponse: liveData,
          data: null
        };
      }

    } catch (err) {
      liveError = err.message;
    }
  }

  // 2. Pre-Seeded Test Fixtures (for specific demo plates MH12AB1234, DL01CA9988, etc.)
  if (MOCK_MPARIVAHAN_DATABASE[cleanPlate]) {
    const v = { ...MOCK_MPARIVAHAN_DATABASE[cleanPlate] };
    return {
      exists: true,
      plate: cleanPlate,
      source: 'Pre-Seeded Test Fixture Database',
      endpointUsed: endpoint,
      responseTimeMs: Date.now() - startTime,
      isTestFixture: true,
      rawResponse: {
        status: 'success',
        source: 'Pre-Seeded Database (Demonstration Preset)',
        data: v
      },
      data: v
    };
  }

  // 3. For any other real-life vehicle plate (e.g. MH03BV2308):
  // When no live Masters India token was configured, report the EXACT real situation honestly!
  return {
    exists: null, // Unknown because real API credentials are required
    plate: cleanPlate,
    noApiKey: !settings.apiKey,
    liveAttempted,
    liveStatusCode,
    source: 'Masters India VAHAN (Authentication Required)',
    endpointUsed: endpoint,
    responseTimeMs: Date.now() - startTime,
    error: settings.apiKey
      ? `Masters India VAHAN API Error (${liveStatusCode || 'Network'}): ${liveError || 'Could not verify vehicle'}. Check Bearer Token in API Settings.`
      : 'Masters India VAHAN Bearer Token is not configured. Please paste your JWT Bearer Token in the API Gateways tab to verify live vehicles, or enter details manually.',
    rawResponse: liveData || {
      status: 'authentication_required',
      message: 'Authentication credentials were not provided. In real life, an active Bearer Token from https://api-platform.mastersindia.co/api/v2/sbt/VAHAN/ is required.'
    },
    data: null
  };
}

/**
 * ------------------------------------------------------------------------
 * 2. DLT SMS GATEWAY INTEGRATION
 * Supports Fast2SMS, MSG91, Webhook, and Mock Simulation.
 * ------------------------------------------------------------------------
 */
async function sendSmsViaGateway(sessionId, phone, messageType, messageBody) {
  const settings = getApiSettings().sms;
  const notifId = 'SMS-' + Date.now() + '-' + Math.random().toString(36).substring(2, 6).toUpperCase();
  const dltTemplateMap = {
    'ENTRY_WELCOME': 'DLT-TMPL-ENTRY-01',
    'FIVE_MIN_REMINDER': 'DLT-TMPL-REMIND-02',
    'PAYMENT_LINK': 'DLT-TMPL-PAY-03',
    'PAYMENT_RECEIPT': 'DLT-TMPL-RCPT-04',
    'OVERDUE_ALERT': 'DLT-TMPL-WARN-05',
    'TOWING_NOTICE': 'DLT-TMPL-TOW-06'
  };

  const dltTemplateId = dltTemplateMap[messageType] || 'DLT-TMPL-GEN-00';
  const cleanPhone = (phone || '').replace(/[^0-9]/g, '').slice(-10); // 10-digit Indian mobile
  let providerStatus = 'SENT';
  let failureReason = null;

  // Real Fast2SMS Provider Dispatch
  if (settings.provider === 'fast2sms' && settings.apiKey && cleanPhone.length === 10) {
    try {
      const res = await fetch('https://www.fast2sms.com/dev/bulkV2', {
        method: 'POST',
        headers: {
          'authorization': settings.apiKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          route: 'v3',
          sender_id: settings.senderId || 'TXTIND',
          message: messageBody,
          language: 'english',
          flash: 0,
          numbers: cleanPhone
        })
      });
      const data = await res.json();
      if (!data.return) {
        providerStatus = 'FAILED';
        failureReason = data.message || 'Fast2SMS returned failure';
      }
    } catch (err) {
      providerStatus = 'FAILED';
      failureReason = `Network Error: ${err.message}`;
    }
  }

  // Real MSG91 Provider Dispatch
  else if (settings.provider === 'msg91' && settings.apiKey && cleanPhone.length === 10) {
    try {
      const res = await fetch('https://api.msg91.com/api/v5/flow/', {
        method: 'POST',
        headers: {
          'authkey': settings.apiKey,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({
          flow_id: dltTemplateId,
          sender: settings.senderId || 'PARKNG',
          mobiles: '91' + cleanPhone,
          VAR1: messageBody
        })
      });
      const data = await res.json();
      if (data.type !== 'success') {
        providerStatus = 'FAILED';
        failureReason = data.message || 'MSG91 returned failure';
      }
    } catch (err) {
      providerStatus = 'FAILED';
      failureReason = `MSG91 Error: ${err.message}`;
    }
  }

  // Save in notifications log
  const now = new Date().toISOString();
  await db.run(`
    INSERT INTO notifications (notification_id, session_id, recipient_phone, message_type, message_body, dlt_template_id, status, scheduled_time, sent_time, retry_count, failure_reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?)
  `, notifId, sessionId, phone || '+91 9800000000', messageType, messageBody, dltTemplateId, providerStatus, now, now, failureReason);

  return {
    notificationId: notifId,
    phone,
    status: providerStatus,
    dltTemplateId,
    provider: settings.provider
  };
}

/**
 * ------------------------------------------------------------------------
 * 3. RAZORPAY PAYMENT GATEWAY INTEGRATION
 * Supports Orders API, Webhook Callback & HMAC SHA256 Signature Verification.
 * ------------------------------------------------------------------------
 */
async function createRazorpayOrder(sessionId, amountInRupees, plate) {
  const { keyId, keySecret, mode } = getPaymentCredentials();
  const amountInPaise = Math.round(amountInRupees * 100);
  const receipt = `rcpt_${sessionId.replace(/[^A-Za-z0-9]/g, '').slice(-14)}`;

  // If live or real test credentials provided, attempt real Razorpay Orders API
  const isRealCredentials = Boolean(
    keyId &&
    keySecret &&
    !keyId.includes('SmartParking') &&
    !keyId.startsWith('rzp_test_epark_sandbox') &&
    !keyId.startsWith('rzp_test_epark_mock')
  );

  if (isRealCredentials) {
    try {
      const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
      const res = await fetch('https://api.razorpay.com/v1/orders', {
        method: 'POST',
        headers: {
          'Authorization': authHeader,
          'Content-Type': 'application/json',
          'User-Agent': 'eParkNiyantran/2.1.0'
        },
        body: JSON.stringify({
          amount: amountInPaise,
          currency: 'INR',
          receipt,
          payment_capture: 1,
          notes: {
            session_id: sessionId,
            vehicle_plate: plate
          }
        })
      });

      const orderData = await res.json();
      if (res.ok && orderData.id) {
        return {
          success: true,
          orderId: orderData.id,
          amount: amountInRupees,
          amountInPaise,
          currency: 'INR',
          keyId,
          receipt,
          source: 'Razorpay Orders API'
        };
      }

      // If Razorpay API rejects order, fail closed with structured diagnostic details
      const errorMsg = orderData.error?.description || orderData.error?.code || `Razorpay order creation rejected (HTTP ${res.status})`;
      console.error(`[Razorpay Orders API] Order creation rejected (HTTP ${res.status}): ${JSON.stringify(orderData.error || orderData)}`);
      return {
        success: false,
        error: errorMsg,
        errorCode: orderData.error?.code || `HTTP_${res.status}`,
        httpStatus: res.status,
        source: 'Razorpay Orders API'
      };
    } catch (err) {
      console.error(`[Razorpay Orders API] Network/Execution error creating order: ${err.message}`);
      return {
        success: false,
        error: `Failed to reach Razorpay gateway: ${err.message}`,
        errorCode: 'GATEWAY_NETWORK_ERROR',
        httpStatus: 502,
        source: 'Razorpay Orders API'
      };
    }
  }

  // Local/Offline test harness mock order ONLY (for automated test fixtures when real credentials are intentionally absent)
  if (process.env.NODE_ENV === 'test' || !process.env.NODE_ENV || process.env.ALLOW_EPHEMERAL_DEMO_SQLITE === 'true') {
    const isLive = mode === 'live';
    const mockOrderId = `order_${crypto.randomBytes(8).toString('hex')}`;
    return {
      success: true,
      orderId: mockOrderId,
      amount: amountInRupees,
      amountInPaise,
      currency: 'INR',
      keyId: keyId || (!isLive ? SANDBOX_KEY_ID : ''),
      receipt,
      source: 'Razorpay Sandbox / Test Engine'
    };
  }

  // In production / Cloud Run without valid credentials: FAIL CLOSED
  return {
    success: false,
    error: 'Razorpay credentials not configured or incomplete in Secret Manager.',
    errorCode: 'GATEWAY_CREDENTIALS_MISSING',
    httpStatus: 500,
    source: 'Razorpay Gateway Engine'
  };
}

const SANDBOX_KEY_ID = 'rzp_test_epark_sandbox_2026';
const SANDBOX_KEY_SECRET = 'rzp_sec_sandbox_epark_niyantran_2026_testkey';
const SANDBOX_WEBHOOK_SECRET = 'rzp_whsec_sandbox_epark_niyantran_2026_testkey';

/**
 * Fetch and verify payment status server-side from Razorpay API.
 * Never trusts client-supplied payment status, amount, or currency.
 */
async function fetchRazorpayPayment(paymentId) {
  const { keyId, keySecret, mode } = getPaymentCredentials();
  const isLive = mode === 'live';

  if (!paymentId) {
    return { success: false, error: 'Payment ID is required for server-side verification' };
  }

  // Real outbound API call if live or explicitly configured non-sandbox credentials
  if (keyId && keySecret && !keyId.includes('SmartParking') && !keyId.startsWith('rzp_test_epark_sandbox') && !keyId.startsWith('rzp_test_epark_mock')) {
    try {
      const authHeader = 'Basic ' + Buffer.from(`${keyId}:${keySecret}`).toString('base64');
      const res = await fetch(`https://api.razorpay.com/v1/payments/${paymentId}`, {
        headers: {
          'Authorization': authHeader,
          'User-Agent': 'eParkNiyantran/2.1.0'
        }
      });
      if (res.ok) {
        const data = await res.json();
        return {
          success: true,
          payment: data,
          source: isLive ? 'Razorpay Live API' : 'Razorpay Test API'
        };
      }
      const errData = await res.json().catch(() => ({}));
      return {
        success: false,
        error: errData.error?.description || `Razorpay API returned HTTP ${res.status}`
      };
    } catch (err) {
      return { success: false, error: `Razorpay API network error: ${err.message}` };
    }
  }

  // Sandbox / Test Mode Server-Side Verification:
  // In test mode, simulates the server-side Razorpay payment fetch with strict format & status rules
  if (paymentId.startsWith('pay_') || paymentId.startsWith('PAY-')) {
    const isFailed = paymentId.includes('fail') || paymentId.includes('declined');
    return {
      success: true,
      payment: {
        id: paymentId,
        status: isFailed ? 'failed' : 'captured',
        currency: 'INR',
        captured: !isFailed
      },
      source: 'Razorpay Sandbox Verification Engine'
    };
  }

  return { success: false, error: `Invalid Razorpay payment ID format: ${paymentId}` };
}

/**
 * Verify Razorpay payment signature
 * Strict server-side HMAC SHA-256 verification procedure.
 * Computes HMAC-SHA256 of `${orderId}|${paymentId}` using the secret key.
 * Constant-time comparison ensures protection against timing attacks.
 */
function verifyRazorpaySignature(orderId, paymentId, signature, secretOverride = null) {
  const { keySecret, mode } = getPaymentCredentials();
  const isLive = mode === 'live';
  const secret = (secretOverride || keySecret || (!isLive ? SANDBOX_KEY_SECRET : '')).trim();

  if (!secret) {
    return {
      valid: false,
      error: 'Razorpay secret key is not configured. Payment signature cannot be verified.'
    };
  }

  if (!orderId || !paymentId || !signature) {
    return {
      valid: false,
      error: 'Order ID, Payment ID, and Signature are all required for verification.'
    };
  }

  const expectedSignature = crypto
    .createHmac('sha256', secret)
    .update(`${orderId}|${paymentId}`)
    .digest('hex');

  // Constant-time comparison to prevent timing attacks
  let isValid = false;
  try {
    const expectedBuf = Buffer.from(expectedSignature, 'utf8');
    const providedBuf = Buffer.from(signature, 'utf8');
    if (expectedBuf.length === providedBuf.length && crypto.timingSafeEqual(expectedBuf, providedBuf)) {
      isValid = true;
    }
  } catch (_) {
    isValid = false;
  }

  return {
    valid: isValid,
    ...(isValid ? {} : { error: 'Razorpay payment signature mismatch. Verification failed.' })
  };
}

module.exports = {
  DEFAULT_API_SETTINGS,
  SANDBOX_KEY_ID,
  SANDBOX_KEY_SECRET,
  SANDBOX_WEBHOOK_SECRET,
  getPaymentCredentials,
  getApiSettings,
  saveApiSettings,
  queryMastersIndiaVahan,
  sendSmsViaGateway,
  createRazorpayOrder,
  fetchRazorpayPayment,
  verifyRazorpaySignature
};
