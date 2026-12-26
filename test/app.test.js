'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('node:http');
const { createApp } = require('../app');
const { loadConfig } = require('../lib/config');

function startServer(app) {
  return new Promise((resolve) => {
    const server = http.createServer(app);
    server.listen(0, '127.0.0.1', () => {
      const { port } = server.address();
      resolve({
        baseUrl: `http://127.0.0.1:${port}`,
        close: () => new Promise((done) => server.close(done)),
      });
    });
  });
}

async function withServer(t, options = {}) {
  const config = loadConfig({ INDEXING_MODE: 'demo', ...(options.env || {}) });
  const app = createApp({ config, indexer: options.indexer });
  const started = await startServer(app);
  t.after(() => started.close());
  return started.baseUrl;
}

test('GET /health returns ok in demo mode', async (t) => {
  const baseUrl = await withServer(t);
  const response = await fetch(`${baseUrl}/health`);
  assert.equal(response.status, 200);
  const body = await response.json();
  assert.equal(body.status, 'ok');
  assert.equal(body.mode, 'demo');
  assert.equal(response.headers.get('x-content-type-options'), 'nosniff');
});

test('GET / describes the service and endpoints', async (t) => {
  const baseUrl = await withServer(t);
  const response = await fetch(`${baseUrl}/`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.name, 'Sports Index API');
  assert.equal(body.mode, 'demo');
  assert.ok(body.endpoints.publish);
});

test('GET /api/v1/samples returns bundled example records', async (t) => {
  const baseUrl = await withServer(t);
  const response = await fetch(`${baseUrl}/api/v1/samples`);
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.ok(body.count >= 4);
  for (const record of body.records) {
    assert.match(record.url, /^https:\/\/example\.(com|org|net)\//);
  }
});

test('POST /api/v1/indexing/publish returns a simulated response by default', async (t) => {
  const baseUrl = await withServer(t);
  const response = await fetch(`${baseUrl}/api/v1/indexing/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/scores/final', type: 'URL_UPDATED' }),
  });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.mode, 'demo');
  assert.equal(body.data.url, 'https://example.com/scores/final');
  assert.equal(body.data.type, 'URL_UPDATED');
  assert.equal(body.data.simulated, true);
  assert.ok(body.data.notifiedAt);
});

test('POST /api/v1/indexing/publish defaults type to URL_UPDATED and strips fragments', async (t) => {
  const baseUrl = await withServer(t);
  const response = await fetch(`${baseUrl}/api/v1/indexing/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://scores.example.com/report#top' }),
  });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.data.type, 'URL_UPDATED');
  assert.equal(body.data.url, 'https://scores.example.com/report');
});

test('POST /api/v1/indexing/publish accepts URL_DELETED', async (t) => {
  const baseUrl = await withServer(t);
  const response = await fetch(`${baseUrl}/api/v1/indexing/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.org/old-page', type: 'URL_DELETED' }),
  });
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.data.type, 'URL_DELETED');
});

test('POST /api/v1/indexing/publish rejects invalid URLs and types', async (t) => {
  const baseUrl = await withServer(t);
  const cases = [
    { payload: {}, status: 400, code: 'INVALID_URL' },
    { payload: { url: 'not-a-url' }, status: 400, code: 'INVALID_URL' },
    { payload: { url: 'http://example.com/insecure' }, status: 400, code: 'INVALID_URL' },
    { payload: { url: 'https://evil.test/page' }, status: 400, code: 'HOST_NOT_ALLOWED' },
    { payload: { url: 'https://example.com.evil.test/page' }, status: 400, code: 'HOST_NOT_ALLOWED' },
    { payload: { url: 'https://127.0.0.1/admin' }, status: 400, code: 'INVALID_URL' },
    { payload: { url: 'https://user:pass@example.com/page' }, status: 400, code: 'INVALID_URL' },
    { payload: { url: 'https://example.com/x', type: 'URL_REMOVED' }, status: 400, code: 'INVALID_TYPE' },
    { payload: { url: `https://example.com/${'a'.repeat(2100)}` }, status: 400, code: 'INVALID_URL' },
  ];

  for (const item of cases) {
    const response = await fetch(`${baseUrl}/api/v1/indexing/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(item.payload),
    });
    const body = await response.json();
    assert.equal(response.status, item.status, JSON.stringify(item.payload));
    assert.equal(body.ok, false);
    assert.equal(body.error.code, item.code, JSON.stringify(item.payload));
  }
});

test('POST /api/v1/indexing/publish rejects arrays and malformed JSON', async (t) => {
  const baseUrl = await withServer(t);
  const arrayResponse = await fetch(`${baseUrl}/api/v1/indexing/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify(['https://example.com/a']),
  });
  const arrayBody = await arrayResponse.json();
  assert.equal(arrayResponse.status, 400);
  assert.equal(arrayBody.error.code, 'INVALID_BODY');

  const jsonResponse = await fetch(`${baseUrl}/api/v1/indexing/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: '{"url": ',
  });
  const jsonBody = await jsonResponse.json();
  assert.equal(jsonResponse.status, 400);
  assert.equal(jsonBody.error.code, 'INVALID_JSON');
});

test('GET /api/v1/indexing/metadata returns simulated metadata in demo mode', async (t) => {
  const baseUrl = await withServer(t);
  const response = await fetch(
    `${baseUrl}/api/v1/indexing/metadata?url=${encodeURIComponent('https://example.com/standings')}`,
  );
  const body = await response.json();
  assert.equal(response.status, 200);
  assert.equal(body.ok, true);
  assert.equal(body.mode, 'demo');
  assert.equal(body.data.url, 'https://example.com/standings');
  assert.equal(body.data.latestUpdate.type, 'URL_UPDATED');
  assert.equal(body.data.simulated, true);
});

test('GET /api/v1/indexing/metadata validates the url query parameter', async (t) => {
  const baseUrl = await withServer(t);
  const response = await fetch(`${baseUrl}/api/v1/indexing/metadata`);
  const body = await response.json();
  assert.equal(response.status, 400);
  assert.equal(body.error.code, 'INVALID_URL');
});

test('API key is enforced on indexing routes when configured', async (t) => {
  const baseUrl = await withServer(t, { env: { API_KEY: 'test-key-123' } });
  const payload = JSON.stringify({ url: 'https://example.com/page' });

  const missing = await fetch(`${baseUrl}/api/v1/indexing/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: payload,
  });
  assert.equal(missing.status, 401);
  assert.equal((await missing.json()).error.code, 'UNAUTHORIZED');

  const wrong = await fetch(`${baseUrl}/api/v1/indexing/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': 'nope' },
    body: payload,
  });
  assert.equal(wrong.status, 401);

  const viaHeader = await fetch(`${baseUrl}/api/v1/indexing/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'x-api-key': 'test-key-123' },
    body: payload,
  });
  assert.equal(viaHeader.status, 200);

  const viaBearer = await fetch(
    `${baseUrl}/api/v1/indexing/metadata?url=${encodeURIComponent('https://example.com/page')}`,
    { headers: { Authorization: 'Bearer test-key-123' } },
  );
  assert.equal(viaBearer.status, 200);

  const publicRoute = await fetch(`${baseUrl}/health`);
  assert.equal(publicRoute.status, 200);
});

test('Indexing routes are rate limited per client', async (t) => {
  const baseUrl = await withServer(t, { env: { RATE_LIMIT_PER_MINUTE: '2' } });
  const publish = () =>
    fetch(`${baseUrl}/api/v1/indexing/publish`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ url: 'https://example.com/ratelimit' }),
    });

  assert.equal((await publish()).status, 200);
  assert.equal((await publish()).status, 200);
  const limited = await publish();
  const body = await limited.json();
  assert.equal(limited.status, 429);
  assert.equal(body.error.code, 'RATE_LIMITED');
  assert.ok(limited.headers.get('retry-after'));

  const samples = await fetch(`${baseUrl}/api/v1/samples`);
  assert.equal(samples.status, 200);
});

test('Upstream indexer failures are mapped to safe error responses', async (t) => {
  const { IndexerError } = require('../lib/indexer');
  const failingIndexer = {
    mode: 'live',
    async publish() {
      throw new IndexerError(502, 'Google Indexing API request failed', { googleStatus: 403 });
    },
    async getMetadata() {
      throw new IndexerError(429, 'Quota exceeded');
    },
  };
  const baseUrl = await withServer(t, { indexer: failingIndexer });

  const publish = await fetch(`${baseUrl}/api/v1/indexing/publish`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ url: 'https://example.com/page' }),
  });
  const publishBody = await publish.json();
  assert.equal(publish.status, 502);
  assert.equal(publishBody.error.code, 'UPSTREAM_ERROR');
  assert.equal(publishBody.ok, false);

  const metadata = await fetch(
    `${baseUrl}/api/v1/indexing/metadata?url=${encodeURIComponent('https://example.com/page')}`,
  );
  const metadataBody = await metadata.json();
  assert.equal(metadata.status, 429);
  assert.equal(metadataBody.error.code, 'UPSTREAM_RATE_LIMITED');
});

test('Unknown routes return a JSON 404', async (t) => {
  const baseUrl = await withServer(t);
  const response = await fetch(`${baseUrl}/does-not-exist`);
  const body = await response.json();
  assert.equal(response.status, 404);
  assert.equal(body.error.code, 'NOT_FOUND');
});
