'use strict';

const crypto = require('node:crypto');
const express = require('express');
const { loadConfig } = require('./lib/config');
const {
  createIndexer,
  IndexerError,
  ValidationError,
  validatePublishInput,
  validateUrl,
} = require('./lib/indexer');
const sampleRecords = require('./data/sample-records.json');
const pkg = require('./package.json');

const RATE_WINDOW_MS = 60 * 1000;
const RATE_LIMIT_MAX_KEYS = 10000;

function timingSafeEqualText(a, b) {
  const digestA = crypto.createHash('sha256').update(String(a)).digest();
  const digestB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(digestA, digestB);
}

function extractApiKey(req) {
  const headerKey = req.get('x-api-key');
  if (headerKey) {
    return headerKey.trim();
  }
  const authorization = req.get('authorization') || '';
  const match = /^Bearer\s+(.+)$/i.exec(authorization);
  return match ? match[1].trim() : '';
}

function createRateLimiter({ limit, windowMs = RATE_WINDOW_MS }) {
  const buckets = new Map();

  return function rateLimit(req, res, next) {
    const now = Date.now();
    const key = req.ip || 'unknown';
    let bucket = buckets.get(key);
    if (!bucket || bucket.resetAt <= now) {
      bucket = { count: 0, resetAt: now + windowMs };
      buckets.set(key, bucket);
    }
    bucket.count += 1;

    if (buckets.size > RATE_LIMIT_MAX_KEYS) {
      for (const [bucketKey, value] of buckets) {
        if (value.resetAt <= now) {
          buckets.delete(bucketKey);
        }
      }
    }

    const remaining = Math.max(0, limit - bucket.count);
    res.set('RateLimit-Limit', String(limit));
    res.set('RateLimit-Remaining', String(remaining));

    if (bucket.count > limit) {
      const retryAfter = Math.max(1, Math.ceil((bucket.resetAt - now) / 1000));
      res.set('Retry-After', String(retryAfter));
      return res.status(429).json({
        ok: false,
        error: {
          code: 'RATE_LIMITED',
          message: 'Too many indexing requests. Try again later.',
          retryAfterSeconds: retryAfter,
        },
      });
    }
    return next();
  };
}

function createApp(options = {}) {
  const config = options.config || loadConfig(options.env || process.env);
  const indexer = options.indexer || createIndexer(config);

  const app = express();
  app.disable('x-powered-by');

  app.use((req, res, next) => {
    res.set('X-Content-Type-Options', 'nosniff');
    res.set('Referrer-Policy', 'no-referrer');
    res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '16kb' }));

  const requireApiKey = (req, res, next) => {
    if (!config.apiKey) {
      return next();
    }
    const provided = extractApiKey(req);
    if (!provided || !timingSafeEqualText(provided, config.apiKey)) {
      res.set('WWW-Authenticate', 'Bearer realm="sports-index-api"');
      return res.status(401).json({
        ok: false,
        error: {
          code: 'UNAUTHORIZED',
          message: 'Provide a valid API key via the x-api-key header or Authorization: Bearer',
        },
      });
    }
    return next();
  };

  const rateLimit = createRateLimiter({ limit: config.rateLimitPerMinute });

  app.get('/', (req, res) => {
    res.json({
      name: 'Sports Index API',
      description:
        'Submits URL updates and deletions to the Google Indexing API, with a credential-free demo mode.',
      version: pkg.version,
      mode: config.mode,
      endpoints: {
        health: 'GET /health',
        samples: 'GET /api/v1/samples',
        publish: 'POST /api/v1/indexing/publish',
        metadata: 'GET /api/v1/indexing/metadata?url=',
      },
    });
  });

  app.get('/health', (req, res) => {
    res.json({
      status: 'ok',
      mode: config.mode,
      version: pkg.version,
      timestamp: new Date().toISOString(),
      uptimeSeconds: Math.round(process.uptime()),
    });
  });

  app.get('/api/v1/samples', (req, res) => {
    res.json({
      ok: true,
      mode: config.mode,
      count: sampleRecords.length,
      records: sampleRecords,
    });
  });

  app.post('/api/v1/indexing/publish', requireApiKey, rateLimit, async (req, res, next) => {
    try {
      const { url, type } = validatePublishInput(req.body, config.allowedHosts);
      const data = await indexer.publish(url, type);
      res.json({ ok: true, mode: config.mode, data });
    } catch (error) {
      next(error);
    }
  });

  app.get('/api/v1/indexing/metadata', requireApiKey, rateLimit, async (req, res, next) => {
    try {
      const url = validateUrl(req.query.url, config.allowedHosts);
      const data = await indexer.getMetadata(url);
      res.json({ ok: true, mode: config.mode, data });
    } catch (error) {
      next(error);
    }
  });

  app.use((req, res) => {
    res.status(404).json({
      ok: false,
      error: { code: 'NOT_FOUND', message: `No route matches ${req.method} ${req.path}` },
    });
  });

  app.use((error, req, res, next) => {
    if (error instanceof ValidationError) {
      return res.status(400).json({
        ok: false,
        error: { code: error.code, message: error.message },
      });
    }
    if (error instanceof IndexerError) {
      const body = {
        ok: false,
        error: { code: 'UPSTREAM_ERROR', message: error.message },
      };
      if (error.status === 429) {
        body.error.code = 'UPSTREAM_RATE_LIMITED';
      }
      return res.status(error.status >= 400 && error.status < 600 ? error.status : 502).json(body);
    }
    if (error && error.type === 'entity.parse.failed') {
      return res.status(400).json({
        ok: false,
        error: { code: 'INVALID_JSON', message: 'Request body must be valid JSON' },
      });
    }
    if (error && error.type === 'entity.too.large') {
      return res.status(413).json({
        ok: false,
        error: { code: 'PAYLOAD_TOO_LARGE', message: 'Request body exceeds 16kb' },
      });
    }
    console.error('Unexpected error:', error && error.message ? error.message : error);
    return res.status(500).json({
      ok: false,
      error: { code: 'INTERNAL_ERROR', message: 'Unexpected server error' },
    });
  });

  return app;
}

if (require.main === module) {
  let config;
  let app;
  try {
    config = loadConfig(process.env);
    app = createApp({ config });
  } catch (error) {
    console.error(`Configuration error: ${error.message}`);
    process.exit(1);
  }
  app.listen(config.port, () => {
    console.log(`Sports Index API listening on http://localhost:${config.port} (mode: ${config.mode})`);
    if (config.mode === 'demo') {
      console.log('Demo mode: no Google credentials configured, responses are simulated.');
    }
  });
}

let vercelApp;

function handler(req, res) {
  if (!vercelApp) {
    vercelApp = createApp({ config: loadConfig(process.env) });
  }
  return vercelApp(req, res);
}

handler.createApp = createApp;
module.exports = handler;
module.exports.createApp = createApp;
