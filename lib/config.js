'use strict';

const DEFAULT_ALLOWED_HOSTS = ['example.com', 'example.org', 'example.net'];
const DEFAULT_PORT = 3001;
const DEFAULT_RATE_LIMIT = 30;
const VALID_MODES = new Set(['auto', 'demo', 'live']);

function parseHostList(value) {
  return String(value || '')
    .split(',')
    .map((host) => host.trim().toLowerCase().replace(/\.$/, ''))
    .filter(Boolean);
}

function parsePositiveInt(value, fallback) {
  const parsed = Number.parseInt(value, 10);
  return Number.isFinite(parsed) && parsed > 0 ? parsed : fallback;
}

function loadConfig(env = process.env) {
  const email = String(env.GOOGLE_SERVICE_ACCOUNT_EMAIL || '').trim();
  const privateKey = String(env.GOOGLE_PRIVATE_KEY || '').replace(/\\n/g, '\n').trim();
  const hasCredentials = Boolean(email && privateKey);

  const requestedMode = String(env.INDEXING_MODE || 'auto').trim().toLowerCase();
  if (!VALID_MODES.has(requestedMode)) {
    throw new Error('INDEXING_MODE must be one of: auto, demo, live');
  }

  let mode;
  if (requestedMode === 'live') {
    if (!hasCredentials) {
      throw new Error(
        'INDEXING_MODE=live requires GOOGLE_SERVICE_ACCOUNT_EMAIL and GOOGLE_PRIVATE_KEY',
      );
    }
    mode = 'live';
  } else if (requestedMode === 'demo') {
    mode = 'demo';
  } else {
    mode = hasCredentials ? 'live' : 'demo';
  }

  const apiKey = String(env.API_KEY || '').trim();
  const configuredHosts = parseHostList(env.ALLOWED_HOSTS);

  if (mode === 'live') {
    if (!apiKey) {
      throw new Error('API_KEY is required in live mode so indexing endpoints are not left open');
    }
    if (configuredHosts.length === 0) {
      throw new Error('ALLOWED_HOSTS is required in live mode (comma-separated hostnames)');
    }
  }

  return {
    mode,
    apiKey,
    allowedHosts: configuredHosts.length > 0 ? configuredHosts : DEFAULT_ALLOWED_HOSTS,
    port: parsePositiveInt(env.PORT, DEFAULT_PORT),
    rateLimitPerMinute: parsePositiveInt(env.RATE_LIMIT_PER_MINUTE, DEFAULT_RATE_LIMIT),
    google: {
      email: mode === 'live' ? email : '',
      privateKey: mode === 'live' ? privateKey : '',
    },
  };
}

module.exports = { loadConfig, parseHostList, DEFAULT_ALLOWED_HOSTS };
