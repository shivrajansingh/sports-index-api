'use strict';

const net = require('node:net');

const INDEXING_BASE_URL = 'https://indexing.googleapis.com/v3';
const INDEXING_SCOPE = 'https://www.googleapis.com/auth/indexing';
const PUBLISH_TYPES = new Set(['URL_UPDATED', 'URL_DELETED']);
const MAX_URL_LENGTH = 2048;
const REQUEST_TIMEOUT_MS = 10000;

class ValidationError extends Error {
  constructor(code, message) {
    super(message);
    this.name = 'ValidationError';
    this.code = code;
  }
}

class IndexerError extends Error {
  constructor(status, message, details) {
    super(message);
    this.name = 'IndexerError';
    this.status = status;
    this.details = details;
  }
}

function normalizeHostname(hostname) {
  return hostname.toLowerCase().replace(/\.$/, '');
}

function isHostAllowed(hostname, allowedHosts) {
  return allowedHosts.some(
    (allowed) => hostname === allowed || hostname.endsWith(`.${allowed}`),
  );
}

function validateUrl(rawUrl, allowedHosts) {
  if (typeof rawUrl !== 'string' || rawUrl.trim() === '') {
    throw new ValidationError('INVALID_URL', 'url is required and must be a non-empty string');
  }
  const trimmed = rawUrl.trim();
  if (trimmed.length > MAX_URL_LENGTH) {
    throw new ValidationError('INVALID_URL', `url must be at most ${MAX_URL_LENGTH} characters`);
  }

  let parsed;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new ValidationError('INVALID_URL', 'url must be an absolute http(s) URL');
  }

  if (parsed.protocol !== 'https:') {
    throw new ValidationError('INVALID_URL', 'url must use https');
  }
  if (parsed.username || parsed.password) {
    throw new ValidationError('INVALID_URL', 'url must not contain embedded credentials');
  }

  const hostname = normalizeHostname(parsed.hostname);
  if (net.isIP(hostname.replace(/^\[|\]$/g, '')) !== 0 || hostname === 'localhost') {
    throw new ValidationError('INVALID_URL', 'url must use a public hostname, not an IP address');
  }
  if (!isHostAllowed(hostname, allowedHosts)) {
    throw new ValidationError(
      'HOST_NOT_ALLOWED',
      `url host "${hostname}" is not in ALLOWED_HOSTS`,
    );
  }

  parsed.hash = '';
  return parsed.toString();
}

function validatePublishInput(body, allowedHosts) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new ValidationError('INVALID_BODY', 'request body must be a JSON object');
  }
  const url = validateUrl(body.url, allowedHosts);
  const type = body.type === undefined ? 'URL_UPDATED' : body.type;
  if (typeof type !== 'string' || !PUBLISH_TYPES.has(type)) {
    throw new ValidationError('INVALID_TYPE', 'type must be URL_UPDATED or URL_DELETED');
  }
  return { url, type };
}

function buildDemoPublish(url, type) {
  return {
    url,
    type,
    notifiedAt: new Date().toISOString(),
    simulated: true,
  };
}

function buildDemoMetadata(url) {
  return {
    url,
    latestUpdate: {
      url,
      type: 'URL_UPDATED',
      notifyTime: '2026-01-15T12:00:00.000Z',
      simulated: true,
    },
    latestRemove: null,
    simulated: true,
  };
}

class DemoIndexer {
  constructor() {
    this.mode = 'demo';
  }

  async publish(url, type) {
    return buildDemoPublish(url, type);
  }

  async getMetadata(url) {
    return buildDemoMetadata(url);
  }
}

async function defaultGetAccessToken(google) {
  const { JWT } = require('google-auth-library');
  const client = new JWT({
    email: google.email,
    key: google.privateKey,
    scopes: [INDEXING_SCOPE],
  });
  const result = await client.getAccessToken();
  const token = typeof result === 'string' ? result : result && result.token;
  if (!token) {
    throw new IndexerError(502, 'Failed to obtain a Google access token');
  }
  return token;
}

async function readJsonSafely(response) {
  const text = await response.text();
  if (!text) {
    return null;
  }
  try {
    return JSON.parse(text);
  } catch {
    return { raw: text.slice(0, 500) };
  }
}

function extractGoogleErrorMessage(payload) {
  if (payload && payload.error && typeof payload.error.message === 'string') {
    return payload.error.message;
  }
  return 'Google Indexing API request failed';
}

class LiveIndexer {
  constructor({ google, allowedHosts, getAccessToken, fetchImpl, timeoutMs }) {
    this.mode = 'live';
    this.allowedHosts = allowedHosts;
    this.getAccessToken = getAccessToken || (() => defaultGetAccessToken(google));
    this.fetchImpl = fetchImpl || ((...args) => fetch(...args));
    this.timeoutMs = timeoutMs || REQUEST_TIMEOUT_MS;
  }

  async request(path, init) {
    let token;
    try {
      token = await this.getAccessToken();
    } catch (error) {
      if (error instanceof IndexerError) {
        throw error;
      }
      throw new IndexerError(502, 'Google authentication failed');
    }

    let response;
    try {
      response = await this.fetchImpl(`${INDEXING_BASE_URL}${path}`, {
        ...init,
        headers: {
          Accept: 'application/json',
          Authorization: `Bearer ${token}`,
          ...(init.headers || {}),
        },
        signal: AbortSignal.timeout(this.timeoutMs),
      });
    } catch (error) {
      const timedOut = error && (error.name === 'TimeoutError' || error.name === 'AbortError');
      throw new IndexerError(
        timedOut ? 504 : 502,
        timedOut ? 'Google Indexing API request timed out' : 'Google Indexing API is unreachable',
      );
    }

    const payload = await readJsonSafely(response);
    if (!response.ok) {
      const status = response.status === 429 ? 429 : 502;
      throw new IndexerError(
        status,
        extractGoogleErrorMessage(payload),
        { googleStatus: response.status },
      );
    }
    return payload || {};
  }

  async publish(url, type) {
    const payload = await this.request('/urlNotifications:publish', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url, type }),
    });
    return {
      url: payload.url || url,
      type,
      notifiedAt:
        (payload.urlNotificationMetadata &&
          payload.urlNotificationMetadata.latestUpdate &&
          payload.urlNotificationMetadata.latestUpdate.notifyTime) ||
        new Date().toISOString(),
      simulated: false,
      google: payload,
    };
  }

  async getMetadata(url) {
    const payload = await this.request(
      `/urlNotifications/metadata?url=${encodeURIComponent(url)}`,
      { method: 'GET' },
    );
    return payload;
  }
}

function createIndexer(config) {
  if (config.mode === 'live') {
    return new LiveIndexer({ google: config.google, allowedHosts: config.allowedHosts });
  }
  return new DemoIndexer();
}

module.exports = {
  createIndexer,
  DemoIndexer,
  LiveIndexer,
  IndexerError,
  ValidationError,
  validateUrl,
  validatePublishInput,
  isHostAllowed,
  PUBLISH_TYPES,
  INDEXING_BASE_URL,
};
