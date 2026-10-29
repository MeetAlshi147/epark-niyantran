/**
 * eParkNiyantran - Structured Logger
 * Emits JSON formatted logs for Google Cloud Logging in production,
 * and readable colored logs for local development.
 */

const isProduction = process.env.NODE_ENV === 'production' || process.env.LOG_FORMAT === 'json';

function formatEntry(severity, message, meta = {}) {
  const timestamp = new Date().toISOString();
  if (isProduction) {
    // Cloud Logging JSON Payload format
    const entry = {
      severity,
      message,
      timestamp,
      service: 'epark-niyantran',
      ...meta
    };
    if (meta instanceof Error) {
      entry.error = {
        name: meta.name,
        message: meta.message,
        stack: meta.stack
      };
    }
    return JSON.stringify(entry);
  }

  // Development Human-Readable Format
  const colorMap = {
    INFO: '\x1b[36m', // Cyan
    WARN: '\x1b[33m', // Yellow
    ERROR: '\x1b[31m', // Red
    DEBUG: '\x1b[90m'  // Gray
  };
  const color = colorMap[severity] || '\x1b[0m';
  const reset = '\x1b[0m';
  let metaStr = '';
  if (meta instanceof Error) {
    metaStr = ` ${meta.stack || meta.message}`;
  } else if (meta && typeof meta === 'object' && Object.keys(meta).length > 0) {
    metaStr = ' ' + JSON.stringify(meta);
  }
  return `[${timestamp}] ${color}${severity.padEnd(5)}${reset} ${message}${metaStr}`;
}

const logger = {
  info: (msg, meta) => console.log(formatEntry('INFO', msg, meta)),
  warn: (msg, meta) => console.warn(formatEntry('WARN', msg, meta)),
  error: (msg, meta) => console.error(formatEntry('ERROR', msg, meta)),
  debug: (msg, meta) => {
    if (process.env.DEBUG || process.env.NODE_ENV === 'development') {
      console.log(formatEntry('DEBUG', msg, meta));
    }
  }
};

module.exports = logger;
