'use strict';

const test = require('node:test');
const assert = require('node:assert/strict');
const { loadConfig } = require('../lib/config');
const {
  LiveIndexer,
  DemoIndexer,
  ValidationError,
  IndexerError,
  validateUrl,
  validatePublishInput,
  INDEXING_BASE_URL,
} = require('../lib/indexer');

const LIVE_ENV = {
  INDEXING_MODE: 'live',
  API_KEY: 'test-key',
  ALLOWED_HOSTS: 'example.com, scores.example.com',
  GOOGLE_SERVICE_ACCOUNT_EMAIL: 'indexer@example.iam.gserviceaccount.com',
  GOOGLE_PRIVATE_KEY: 'line-one\\nline-two',
};

test('loadConfig defaults to demo mode without credentials', () => {
  const config = loadConfig({});
  assert.equal(config.mode, 'demo');
  assert.equal(config.apiKey, '');
  assert.equal(config.port, 3001);
  assert.deepEqual(config.allowedHosts, ['example.com', 'example.org', 'example.net']);
});

test('loadConfig switches to live mode when credentials are present', () => {
  const config = loadConfig(LIVE_ENV);
  assert.equal(config.mode, 'live');
  assert.equal(config.google.privateKey, 'line-one\nline-two');
  assert.deepEqual(config.allowedHosts, ['example.com', 'scores.example.com']);
});

test('loadConfig refuses live mode without an API key or allowed hosts', () => {
  assert.throws(() => loadConfig({ ...LIVE_ENV, API_KEY: '' }), /API_KEY is required/);
  assert.throws(() => loadConfig({ ...LIVE_ENV, ALLOWED_HOSTS: '' }), /ALLOWED_HOSTS is required/);
  assert.throws(
    () => loadConfig({ ...LIVE_ENV, GOOGLE_PRIVATE_KEY: '' }),
    /GOOGLE_SERVICE_ACCOUNT_EMAIL/,
  );
});

test('loadConfig rejects unknown modes and falls back to demo when forced', () => {
  assert.throws(() => loadConfig({ INDEXING_MODE: 'production' }), /INDEXING_MODE/);
  assert.equal(loadConfig({ ...LIVE_ENV, INDEXING_MODE: 'demo' }).mode, 'demo');
  assert.equal(loadConfig({ ...LIVE_ENV, INDEXING_MODE: 'demo' }).google.privateKey, '');
});

test('validateUrl enforces https, host allowlist and public hostnames', () => {
  assert.equal(validateUrl('https://example.com/a#frag', ['example.com']), 'https://example.com/a');
  assert.equal(validateUrl('https://sub.example.com/b', ['example.com']), 'https://sub.example.com/b');

  assert.throws(() => validateUrl('http://example.com', ['example.com']), ValidationError);
  assert.throws(() => validateUrl('https://example.com.evil.test', ['example.com']), /ALLOWED_HOSTS/);
  assert.throws(() => validateUrl('https://evilexample.com', ['example.com']), /ALLOWED_HOSTS/);
  assert.throws(() => validateUrl('https://localhost/x', ['localhost']), /public hostname/);
  assert.throws(() => validateUrl('https://10.0.0.1/x', ['10.0.0.1']), /public hostname/);
  assert.throws(() => validateUrl('javascript:alert(1)', ['example.com']), ValidationError);
  assert.throws(() => validateUrl(42, ['example.com']), ValidationError);
});

test('validatePublishInput validates body shape and type', () => {
  assert.deepEqual(validatePublishInput({ url: 'https://example.com/a' }, ['example.com']), {
    url: 'https://example.com/a',
    type: 'URL_UPDATED',
  });
  assert.equal(
    validatePublishInput({ url: 'https://example.com/a', type: 'URL_DELETED' }, ['example.com']).type,
    'URL_DELETED',
  );
  assert.throws(() => validatePublishInput(null, ['example.com']), /JSON object/);
  assert.throws(() => validatePublishInput({}, ['example.com']), /url is required/);
  assert.throws(
    () => validatePublishInput({ url: 'https://example.com', type: 'PING' }, ['example.com']),
    /URL_UPDATED or URL_DELETED/,
  );
});

test('DemoIndexer returns simulated publish and metadata results', async () => {
  const indexer = new DemoIndexer();
  const published = await indexer.publish('https://example.com/a', 'URL_UPDATED');
  assert.equal(published.simulated, true);
  assert.equal(published.url, 'https://example.com/a');
  const metadata = await indexer.getMetadata('https://example.com/a');
  assert.equal(metadata.simulated, true);
  assert.equal(metadata.latestUpdate.url, 'https://example.com/a');
});

test('LiveIndexer publishes through the Google Indexing API with a bearer token', async () => {
  const calls = [];
  const fetchImpl = async (url, init) => {
    calls.push({ url, init });
    return new Response(
      JSON.stringify({
        url: 'https://example.com/a',
        type: 'URL_UPDATED',
        urlNotificationMetadata: {
          url: 'https://example.com/a',
          latestUpdate: { url: 'https://example.com/a', type: 'URL_UPDATED', notifyTime: '2026-02-01T00:00:00Z' },
        },
      }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
  const indexer = new LiveIndexer({
    allowedHosts: ['example.com'],
    getAccessToken: async () => 'fake-token',
    fetchImpl,
  });

  const result = await indexer.publish('https://example.com/a', 'URL_UPDATED');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].url, `${INDEXING_BASE_URL}/urlNotifications:publish`);
  assert.equal(calls[0].init.method, 'POST');
  assert.equal(calls[0].init.headers.Authorization, 'Bearer fake-token');
  assert.deepEqual(JSON.parse(calls[0].init.body), {
    url: 'https://example.com/a',
    type: 'URL_UPDATED',
  });
  assert.equal(result.simulated, false);
  assert.equal(result.notifiedAt, '2026-02-01T00:00:00Z');
});

test('LiveIndexer fetches metadata with an encoded url', async () => {
  const calls = [];
  const fetchImpl = async (url) => {
    calls.push(url);
    return new Response(
      JSON.stringify({ url: 'https://example.com/a?b=1', latestUpdate: { type: 'URL_UPDATED' } }),
      { status: 200, headers: { 'Content-Type': 'application/json' } },
    );
  };
  const indexer = new LiveIndexer({
    allowedHosts: ['example.com'],
    getAccessToken: async () => 'fake-token',
    fetchImpl,
  });
  const result = await indexer.getMetadata('https://example.com/a?b=1');
  assert.equal(
    calls[0],
    `${INDEXING_BASE_URL}/urlNotifications/metadata?url=${encodeURIComponent('https://example.com/a?b=1')}`,
  );
  assert.equal(result.latestUpdate.type, 'URL_UPDATED');
});

test('LiveIndexer maps upstream and network failures to IndexerError', async () => {
  const unauthorized = new LiveIndexer({
    allowedHosts: ['example.com'],
    getAccessToken: async () => 'fake-token',
    fetchImpl: async () =>
      new Response(
        JSON.stringify({ error: { code: 403, message: 'Permission denied for this property' } }),
        { status: 403, headers: { 'Content-Type': 'application/json' } },
      ),
  });
  await assert.rejects(
    () => unauthorized.publish('https://example.com/a', 'URL_UPDATED'),
    (error) => error instanceof IndexerError && error.status === 502 && /Permission denied/.test(error.message),
  );

  const unreachable = new LiveIndexer({
    allowedHosts: ['example.com'],
    getAccessToken: async () => 'fake-token',
    fetchImpl: async () => {
      throw new TypeError('fetch failed');
    },
  });
  await assert.rejects(
    () => unreachable.publish('https://example.com/a', 'URL_UPDATED'),
    (error) => error instanceof IndexerError && error.status === 502 && error.details === undefined,
  );

  const authFailure = new LiveIndexer({
    allowedHosts: ['example.com'],
    getAccessToken: async () => {
      throw new Error('invalid_grant: secret-ish detail');
    },
    fetchImpl: async () => {
      throw new Error('should not be called');
    },
  });
  await assert.rejects(
    () => authFailure.publish('https://example.com/a', 'URL_UPDATED'),
    (error) => error instanceof IndexerError && error.status === 502 && error.message === 'Google authentication failed',
  );
});
