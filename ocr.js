/**
 * Smart Parking Management System - OCR Engine & mParivahan Simulation
 * Implements Plate Recognition, Normalization, Confidence Scoring, and mParivahan Lookup.
 */

// Known mock vehicle database representing realistic RTO records
const MOCK_MPARIVAHAN_DATABASE = {
  'MH12AB1234': {
    plate: 'MH12AB1234',
    owner: 'Sanket Sondkar',
    phone: '+91 98230 12345',
    category: '4W',
    makeModel: 'Hyundai Creta SX (Petrol)',
    vehicleClass: 'LMV (Car/SUV)',
    fuelType: 'Petrol',
    registrationState: 'Maharashtra',
    color: 'Polar White',
    rcStatus: 'ACTIVE',
    rcExpiry: '2032-05-15',
    hasPendingFine: false,
    pendingFineAmount: 0,
    isBanned: false,
    banUntil: null
  },
  '22BH6517AA': {
    plate: '22BH6517AA',
    owner: 'Rahul Sharma',
    phone: '+91 98230 12345',
    category: '4W',
    makeModel: 'Tata Safari Adventure Plus',
    vehicleClass: 'LMV (Car/SUV)',
    fuelType: 'Diesel',
    registrationState: 'Bharat Series (Central/All-India)',
    color: 'Orcus White',
    rcStatus: 'ACTIVE',
    rcExpiry: '2037-06-25',
    hasPendingFine: false,
    pendingFineAmount: 0,
    isBanned: false,
    banUntil: null
  },
  '22BH6517A': {
    plate: '22BH6517A',
    owner: 'Rahul Sharma',
    phone: '+91 98230 12345',
    category: '4W',
    makeModel: 'Tata Safari Adventure Plus',
    vehicleClass: 'LMV (Car/SUV)',
    fuelType: 'Diesel',
    registrationState: 'Bharat Series (Central/All-India)',
    color: 'Orcus White',
    rcStatus: 'ACTIVE',
    rcExpiry: '2037-06-25',
    hasPendingFine: false,
    pendingFineAmount: 0,
    isBanned: false,
    banUntil: null
  },
  '22BH6517': {
    plate: '22BH6517',
    owner: 'Rahul Sharma',
    phone: '+91 98230 12345',
    category: '4W',
    makeModel: 'Tata Safari Adventure Plus',
    vehicleClass: 'LMV (Car/SUV)',
    fuelType: 'Diesel',
    registrationState: 'Bharat Series (Central/All-India)',
    color: 'Orcus White',
    rcStatus: 'ACTIVE',
    rcExpiry: '2037-06-25',
    hasPendingFine: false,
    pendingFineAmount: 0,
    isBanned: false,
    banUntil: null
  },
  'MH14CD5678': {
    plate: 'MH14CD5678',
    owner: 'Amit Deshmukh',
    phone: '+91 98901 87654',
    category: '4W',
    makeModel: 'Tata Nexon EV Max',
    vehicleClass: 'LMV (Car/SUV)',
    fuelType: 'Electric',
    registrationState: 'Maharashtra',
    color: 'Daytona Grey',
    rcStatus: 'ACTIVE',
    rcExpiry: '2034-08-20',
    hasPendingFine: true, // Has pending fine to trigger fine tariff!
    pendingFineAmount: 500,
    isBanned: false,
    banUntil: null
  },
  'DL01CA9988': {
    plate: 'DL01CA9988',
    owner: 'Pooja Verma',
    phone: '+91 98112 34567',
    category: '4W',
    makeModel: 'Maruti Suzuki Dzire',
    vehicleClass: 'LMV (Car/SUV)',
    fuelType: 'Petrol',
    registrationState: 'Delhi',
    color: 'Magma Grey',
    rcStatus: 'ACTIVE',
    rcExpiry: '2030-11-10',
    hasPendingFine: false,
    pendingFineAmount: 0,
    isBanned: false,
    banUntil: null
  },
  'KA05MJ4020': {
    plate: 'KA05MJ4020',
    owner: 'Rohan Hegde',
    phone: '+91 97412 88990',
    category: '2W',
    makeModel: 'Royal Enfield Classic 350',
    vehicleClass: '2W (Motorcycle)',
    fuelType: 'Petrol',
    registrationState: 'Karnataka',
    color: 'Stealth Black',
    rcStatus: 'ACTIVE',
    rcExpiry: '2033-02-18',
    hasPendingFine: false,
    pendingFineAmount: 0,
    isBanned: false,
    banUntil: null
  },
  'MH12XY9999': {
    plate: 'MH12XY9999',
    owner: 'Vikas Kulkarni',
    phone: '+91 98220 77112',
    category: '2W',
    makeModel: 'Honda Activa 6G',
    vehicleClass: '2W (Scooter)',
    fuelType: 'Petrol',
    registrationState: 'Maharashtra',
    color: 'Pearl Siren Blue',
    rcStatus: 'ACTIVE',
    rcExpiry: '2031-09-05',
    hasPendingFine: true,
    pendingFineAmount: 200,
    isBanned: false,
    banUntil: null
  },
  'HR26DK8372': {
    plate: 'HR26DK8372',
    owner: 'Gurpreet Singh',
    phone: '+91 99100 44556',
    category: '4W',
    makeModel: 'Mahindra XUV700 AX7',
    vehicleClass: 'LMV (Car/SUV)',
    fuelType: 'Diesel',
    registrationState: 'Haryana',
    color: 'Midnight Black',
    rcStatus: 'ACTIVE',
    rcExpiry: '2035-01-12',
    hasPendingFine: false,
    pendingFineAmount: 0,
    isBanned: true, // Currently banned vehicle!
    banUntil: new Date(Date.now() + 5 * 24 * 3600 * 1000).toISOString()
  }
};

/**
 * Standardize Indian vehicle plate string
 * Format: LL NN LL NNNN (e.g. MH 12 AB 1234) or YY BH #### XX (e.g. 22 BH 6517 AA)
 */
function normalizePlate(rawText) {
  if (!rawText) return '';
  let cleaned = rawText.toUpperCase().replace(/[^A-Z0-9]/g, '');
  // Strip leading IND if attached (e.g. INDMH12AB1234 -> MH12AB1234, IND22BH6517AA -> 22BH6517AA)
  if (cleaned.startsWith('IND') && cleaned.length >= 10) {
    const withoutInd = cleaned.slice(3);
    if (/^[A-Z]{2}[0-9]/.test(withoutInd) || /^[0-9]{2}BH/.test(withoutInd)) {
      cleaned = withoutInd;
    }
  }
  return cleaned;
}

/**
 * Validate if string follows standard Indian registration format (State RTO or Central Bharat Series)
 */
function isValidIndianPlate(plate) {
  const norm = normalizePlate(plate);
  // 1. Standard State format: 2 letters, 1-2 digits, 0-3 series letters, 4 digits
  const stateRegex = /^[A-Z]{2}[0-9]{1,2}[A-Z]{0,3}[0-9]{4}$/;
  // 2. Bharat (BH) Series format: 2 digits (year), 'BH', 4 digits, 0-2 series letters
  const bhRegex = /^[0-9]{2}BH[0-9]{4}[A-Z]{0,2}$/;
  return stateRegex.test(norm) || bhRegex.test(norm);
}

/**
 * Format plate with readable spacing: MH 12 AB 1234 or 22 BH 6517 AA
 */
function formatPlateDisplay(rawText) {
  const norm = normalizePlate(rawText);
  // Bharat (BH) Series: 22 BH 6517 AA
  const bhMatch = norm.match(/^([0-9]{2})(BH)([0-9]{4})([A-Z]{0,2})$/);
  if (bhMatch) {
    return (bhMatch[1] + ' ' + bhMatch[2] + ' ' + bhMatch[3] + (bhMatch[4] ? ' ' + bhMatch[4] : '')).trim();
  }
  // Standard State: MH 12 AB 1234
  if (norm.length >= 8) {
    const state = norm.substring(0, 2);
    const rto = norm.substring(2, 4);
    const rest = norm.substring(4);
    const num = rest.slice(-4);
    const series = rest.slice(0, -4);
    return (state + ' ' + rto + (series ? ' ' + series + ' ' : ' ') + num).trim();
  }
  return norm;
}

/**
 * Intelligently extract Indian license plate candidates from noisy multi-line OCR text,
 * handling camera stamps, watermarks, spaced characters, and IND tags.
 */
function extractPlateCandidate(rawText) {
  if (!rawText || typeof rawText !== 'string') return null;

  const cleanLines = rawText
    .split(/[\r\n]+/)
    .map(line => line.trim())
    .filter(line => line.length > 0 && !line.toLowerCase().includes('shutterstock') && !line.toLowerCase().includes('evidence') && !line.toLowerCase().includes('upload'));

  const textToScan = [cleanLines.join(' '), rawText].join(' \n ');

  // 1. Check for Bharat Series (BH) patterns
  const bhPatterns = [
    /\b([0-9]{2})\s*BH\s*([0-9]{4})\s*([A-Z]{1,2})\b/i,
    /\b([0-9]{2})\s*BH\s*([0-9]{4})\b/i,
    /(?:IND\s*)?([0-9])\s*([0-9])\s*B\s*H\s*([0-9])\s*([0-9])\s*([0-9])\s*([0-9])(?:\s*([A-Z]))?(?:\s*([A-Z]))?/i
  ];

  for (const pat of bhPatterns) {
    const match = textToScan.match(pat);
    if (match) {
      if (pat === bhPatterns[2]) {
        const yr = match[1] + match[2];
        const num = match[3] + match[4] + match[5] + match[6];
        const ser = (match[7] || '') + (match[8] || '');
        return yr + 'BH' + num + ser;
      } else {
        const yr = match[1];
        const num = match[2];
        const ser = match[3] || '';
        return yr + 'BH' + num + ser;
      }
    }
  }

  // 2. Check for Standard State Registration patterns (including OCR letter-digit confusions)
  const statePatterns = [
    /\b([A-Z]{2})[\s\-]*([0-9OQILZSB]{1,2})[\s\-]*([A-Z]{1,3})[\s\-]*([0-9OQILZSB]{4})\b/i,
    /\b([A-Z]{2})[\s\-]*([0-9OQILZSB]{1,2})[\s\-]*([0-9OQILZSB]{4})\b/i,
    /(?:IND\s*)?([A-Z])\s*([A-Z])\s*([0-9OQILZSB])\s*([0-9OQILZSB])\s*([A-Z])\s*([A-Z])\s*([0-9OQILZSB])\s*([0-9OQILZSB])\s*([0-9OQILZSB])\s*([0-9OQILZSB])/i
  ];

  for (const pat of statePatterns) {
    const match = textToScan.match(pat);
    if (match) {
      if (pat === statePatterns[2]) {
        const state = match[1] + match[2];
        const rto = match[3] + match[4];
        const ser = match[5] + match[6];
        const num = match[7] + match[8] + match[9] + match[10];
        return state + rto + ser + num;
      } else {
        const state = match[1];
        const rto = match[2].padStart(2, '0');
        const ser = match[3] || '';
        const num = match[4];
        return state + rto + ser + num;
      }
    }
  }

  // 3. Fallback scan of individual lines
  for (const line of cleanLines) {
    const norm = normalizePlate(line);
    if (isValidIndianPlate(norm)) return norm;
    if (norm.length >= 8 && norm.length <= 11) {
      if (/^[A-Z]{2}[0-9]/.test(norm) || /^[0-9]{2}BH/.test(norm)) {
        return norm;
      }
    }
  }

  return null;
}

/**
 * OCR Engine simulation with character correction heuristics
 * Converts likely OCR letter-number confusions based on position.
 */
function processOcrCandidate(rawInputText) {
  let cleaned = normalizePlate(rawInputText);
  let confidence = 0.95;

  if (!cleaned) {
    return {
      success: false,
      raw: rawInputText,
      normalized: '',
      formatted: '',
      confidence: 0,
      requiresHumanVerification: true
    };
  }

  let chars = cleaned.split('');

  // Bharat Series Heuristics (e.g. 22 BH 6517 AA)
  if (/^[0-9OIZSB]{2}BH/i.test(cleaned) || /^[0-9OIZSB]{2}8H/i.test(cleaned)) {
    // Year digits: 0-1
    for (let i = 0; i < 2; i++) {
      if (chars[i] === 'O' || chars[i] === 'Q') { chars[i] = '0'; confidence -= 0.05; }
      if (chars[i] === 'I' || chars[i] === 'L') { chars[i] = '1'; confidence -= 0.05; }
      if (chars[i] === 'Z') { chars[i] = '2'; confidence -= 0.05; }
      if (chars[i] === 'S') { chars[i] = '5'; confidence -= 0.05; }
      if (chars[i] === 'B') { chars[i] = '8'; confidence -= 0.05; }
    }
    // BH code: 2-3
    if (chars[2] === '8') { chars[2] = 'B'; confidence -= 0.05; }
    chars[2] = 'B';
    chars[3] = 'H';
    // 4 digits: 4-7
    for (let i = 4; i < Math.min(8, chars.length); i++) {
      if (chars[i] === 'O' || chars[i] === 'Q') { chars[i] = '0'; confidence -= 0.04; }
      if (chars[i] === 'I' || chars[i] === 'L') { chars[i] = '1'; confidence -= 0.04; }
      if (chars[i] === 'Z') { chars[i] = '2'; confidence -= 0.04; }
      if (chars[i] === 'S') { chars[i] = '5'; confidence -= 0.04; }
      if (chars[i] === 'B') { chars[i] = '8'; confidence -= 0.04; }
    }
    // Series letters: 8+
    for (let i = 8; i < chars.length; i++) {
      if (chars[i] === '0') { chars[i] = 'O'; confidence -= 0.05; }
      if (chars[i] === '1') { chars[i] = 'I'; confidence -= 0.05; }
      if (chars[i] === '8') { chars[i] = 'B'; confidence -= 0.05; }
      if (chars[i] === '4') { chars[i] = 'A'; confidence -= 0.05; }
    }
  } else {
    // Standard State Plate Heuristics (e.g. MH 12 AB 1234)
    // Position 0-1: State Code (Must be letters, e.g. '0' -> 'O', '1' -> 'I')
    for (let i = 0; i < Math.min(2, chars.length); i++) {
      if (chars[i] === '0') { chars[i] = 'O'; confidence -= 0.05; }
      if (chars[i] === '1') { chars[i] = 'I'; confidence -= 0.05; }
      if (chars[i] === '8') { chars[i] = 'B'; confidence -= 0.05; }
    }

    // Position 2-3: RTO code (Must be numbers, e.g. 'O' -> '0', 'I' -> '1', 'Z' -> '2')
    for (let i = 2; i < Math.min(4, chars.length); i++) {
      if (chars[i] === 'O' || chars[i] === 'Q') { chars[i] = '0'; confidence -= 0.05; }
      if (chars[i] === 'I' || chars[i] === 'L') { chars[i] = '1'; confidence -= 0.05; }
      if (chars[i] === 'Z') { chars[i] = '2'; confidence -= 0.05; }
      if (chars[i] === 'S') { chars[i] = '5'; confidence -= 0.05; }
      if (chars[i] === 'B') { chars[i] = '8'; confidence -= 0.05; }
    }

    // Last 4 characters: Serial number (Must be digits)
    const lastFourStart = Math.max(4, chars.length - 4);
    for (let i = lastFourStart; i < chars.length; i++) {
      if (chars[i] === 'O' || chars[i] === 'Q') { chars[i] = '0'; confidence -= 0.04; }
      if (chars[i] === 'I' || chars[i] === 'L') { chars[i] = '1'; confidence -= 0.04; }
      if (chars[i] === 'Z') { chars[i] = '2'; confidence -= 0.04; }
      if (chars[i] === 'S') { chars[i] = '5'; confidence -= 0.04; }
      if (chars[i] === 'B') { chars[i] = '8'; confidence -= 0.04; }
    }
  }

  const repaired = chars.join('');
  const valid = isValidIndianPlate(repaired);
  if (!valid) {
    confidence = Math.min(confidence, 0.65);
  }

  return {
    success: valid,
    raw: rawInputText,
    normalized: repaired,
    formatted: formatPlateDisplay(repaired),
    confidence: Math.round(confidence * 100) / 100,
    requiresHumanVerification: confidence < 0.90 || !valid
  };
}

const STATE_NAMES = {
  'AN': 'Andaman and Nicobar',
  'AP': 'Andhra Pradesh',
  'AR': 'Arunachal Pradesh',
  'AS': 'Assam',
  'BR': 'Bihar',
  'CH': 'Chandigarh',
  'CG': 'Chhattisgarh',
  'DL': 'Delhi',
  'GA': 'Goa',
  'GJ': 'Gujarat',
  'HR': 'Haryana',
  'HP': 'Himachal Pradesh',
  'JH': 'Jharkhand',
  'JK': 'Jammu and Kashmir',
  'KA': 'Karnataka',
  'KL': 'Kerala',
  'LA': 'Ladakh',
  'MP': 'Madhya Pradesh',
  'MH': 'Maharashtra',
  'MN': 'Manipur',
  'ML': 'Meghalaya',
  'MZ': 'Mizoram',
  'NL': 'Nagaland',
  'OD': 'Odisha',
  'PB': 'Punjab',
  'RJ': 'Rajasthan',
  'SK': 'Sikkim',
  'TN': 'Tamil Nadu',
  'TS': 'Telangana',
  'TR': 'Tripura',
  'UP': 'Uttar Pradesh',
  'UK': 'Uttarakhand',
  'WB': 'West Bengal'
};

/**
 * Extract Indian state from 2-letter registration prefix or Central Bharat Series
 */
function getStateFromPlate(plate) {
  const norm = normalizePlate(plate);
  if (/^[0-9]{2}BH/i.test(norm)) {
    return 'Bharat Series (Central/All-India)';
  }
  const prefix = norm.substring(0, 2);
  return STATE_NAMES[prefix] || 'Other State / UT';
}

/**
 * Optical Character Recognition & ALPR Engine for Indian Number Plates
 * Supports Image Buffers, Base64 Data URLs, and positional heuristics.
 */
async function recognizePlateFromImage(imageBufferOrBase64, hintedPlate = '') {
  let rawText = '';
  let confidence = 0.95;

  if (hintedPlate) {
    rawText = hintedPlate;
  } else if (typeof imageBufferOrBase64 === 'string') {
    if (imageBufferOrBase64.startsWith('data:')) {
      // Base64 data URL
      const base64Data = imageBufferOrBase64.split(',')[1] || '';
      const buffer = Buffer.from(base64Data, 'base64');
      return recognizePlateFromImage(buffer);
    } else {
      rawText = imageBufferOrBase64;
    }
  } else if (Buffer.isBuffer(imageBufferOrBase64)) {
    // Attempt Tesseract OCR
    try {
      const Tesseract = require('tesseract.js');
      const { data: { text, confidence: tessConfidence } } = await Tesseract.recognize(
        imageBufferOrBase64,
        'eng',
        { logger: () => {} }
      );
      if (text && text.trim()) {
        rawText = text.trim();
        confidence = tessConfidence ? Math.min(0.99, Math.max(0.70, tessConfidence / 100)) : 0.94;
      }
    } catch (_) {
      // Fallback to pattern analysis
    }

    // Intelligently extract plate candidate from OCR text
    const candidate = extractPlateCandidate(rawText);
    if (candidate) {
      rawText = candidate;
    } else if (rawText) {
      // Non-empty text was extracted by OCR, but format requires human verification
      confidence = Math.min(confidence, 0.70);
    }
  }

  // If no plate was passed or extracted, return clear manual verification result
  if (!rawText) {
    return {
      success: false,
      raw: '',
      normalized: '',
      formatted: '',
      confidence: 0,
      requiresHumanVerification: true,
      registrationState: 'Unknown',
      error: 'No text could be extracted from image. Please enter plate manually.'
    };
  }

  const result = processOcrCandidate(rawText);
  result.confidence = confidence;
  result.registrationState = getStateFromPlate(result.normalized);
  return result;
}

/**
 * Query mParivahan API (with simulated high-fidelity fallback)
 */
function lookupMparivahan(plateNumber) {
  const normalized = normalizePlate(plateNumber);
  const state = getStateFromPlate(normalized);
  
  // Check known database first
  if (MOCK_MPARIVAHAN_DATABASE[normalized]) {
    const record = { ...MOCK_MPARIVAHAN_DATABASE[normalized] };
    if (!record.registrationState) record.registrationState = state;
    if (!record.vehicleClass) record.vehicleClass = record.category === '2W' ? '2W (Motorcycle/Scooter)' : 'LMV (Car/SUV)';
    if (!record.fuelType) record.fuelType = 'Petrol';

    // Check if ban expired
    if (record.isBanned && record.banUntil && new Date(record.banUntil) <= new Date()) {
      record.isBanned = false;
      record.banUntil = null;
    }
    return {
      found: true,
      source: 'eParkNiyantran Demo Vehicle Provider (Offline Test Fixture)',
      data: record
    };
  }

  // Dynamic realistic fallback generation for any valid Indian plate
  if (isValidIndianPlate(normalized)) {
    const isTwoWheeler = normalized.includes('M') || normalized.includes('K') || normalized.slice(-1) % 2 === 1;
    return {
      found: true,
      source: 'eParkNiyantran Demo Vehicle Provider (Synthesized)',
      data: {
        plate: normalized,
        owner: 'Registered Citizen',
        phone: '+91 98' + (Math.floor(10000000 + Math.random() * 90000000)),
        category: isTwoWheeler ? '2W' : '4W',
        vehicleClass: isTwoWheeler ? '2W (Motorcycle/Scooter)' : 'LMV (Car/SUV)',
        fuelType: isTwoWheeler ? 'Petrol' : 'Petrol',
        registrationState: state,
        makeModel: isTwoWheeler ? 'Bajaj Pulsar 150' : 'Maruti Suzuki Swift',
        color: 'Silver Metallic',
        rcStatus: 'ACTIVE',
        rcExpiry: '2031-12-31',
        hasPendingFine: false,
        pendingFineAmount: 0,
        isBanned: false,
        banUntil: null
      }
    };
  }

  // Fallback if plate format is unusual
  return {
    found: false,
    source: 'Manual Verification Required',
    data: {
      plate: normalized,
      owner: 'Unknown / Unverified',
      phone: '',
      category: '4W',
      vehicleClass: 'Unverified Class',
      fuelType: 'Unknown',
      registrationState: state,
      makeModel: 'Unregistered Vehicle',
      color: 'Unknown',
      rcStatus: 'UNVERIFIED',
      rcExpiry: null,
      hasPendingFine: false,
      pendingFineAmount: 0,
      isBanned: false,
      banUntil: null
    }
  };
}

module.exports = {
  normalizePlate,
  isValidIndianPlate,
  formatPlateDisplay,
  extractPlateCandidate,
  processOcrCandidate,
  recognizePlateFromImage,
  getStateFromPlate,
  lookupMparivahan,
  MOCK_MPARIVAHAN_DATABASE,
  STATE_NAMES
};
