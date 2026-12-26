# Sports Index API

A small, production-minded Node.js service that submits URL updates and removals to the
[Google Indexing API](https://developers.google.com/search/docs/crawling-indexing/indexing-api) for a
sports content site, and reports the latest notification for a URL.

It is designed to be safe to run anywhere:

- **Demo mode out of the box** - without Google credentials every indexing request returns a
  deterministic simulated response, so you can explore the API, run tests, or deploy a preview
  without any secrets.
- **Live mode via environment variables** - supply a Google service account and an API key to send
  real notifications.
- **Locked down by default** - indexing endpoints require an API key in live mode, only accept
  `https` URLs on hosts you allow-list, and are rate limited per client.

> This project was rewritten from an older internal indexing helper and is not affiliated with
> Google, Search Console, or any sports data provider.

## Features

- Publish `URL_UPDATED` and `URL_DELETED` notifications to the Google Indexing API.
- Fetch the latest notification metadata for a URL.
- Credential-free demo mode with bundled sample records (`data/sample-records.json`).
- API key authentication (`x-api-key` header or `Authorization: Bearer`) with timing-safe comparison.
- Strict input validation: absolute `https` URLs only, no embedded credentials, no IP-literal or
  `localhost` hosts, normalized (fragment-free) URLs, length limit, allow-listed hostnames including
  subdomains.
- Simple in-memory per-IP rate limiting on indexing routes with standard `RateLimit-*` headers.
- JSON error envelope with stable error codes, safe upstream error mapping (no credential leakage).
- Health endpoint and service metadata endpoint.
- Zero-config local run, Vercel-ready serverless export, and a Node test suite using `node:test`.

## Tech stack

- [Node.js](https://nodejs.org/) 20+ (uses built-in `fetch` and `node:test`)
- [Express 5](https://expressjs.com/)
- [`google-auth-library`](https://www.npmjs.com/package/google-auth-library) for service-account JWT
  signing (no deprecated `request` or heavy API client bundle)
- CommonJS modules, no build step

## Project structure

```text
sports-index-api/
|-- api/
|   `-- index.js              # Vercel serverless entry point (exports the Express app)
|-- data/
|   `-- sample-records.json   # Example indexing records used by GET /api/v1/samples
|-- lib/
|   |-- config.js             # Environment parsing, mode selection, startup safety checks
|   `-- indexer.js            # URL validation, demo indexer, live Google Indexing API client
|-- test/
|   |-- app.test.js           # HTTP-level tests (auth, validation, rate limit, errors)
|   `-- indexer.test.js       # Config, validation and live client tests with a fake fetch
|-- app.js                    # Express app factory + local server bootstrap
|-- vercel.json               # Routes all requests to the serverless entry point
|-- .env.example              # Documented environment variables with placeholders
|-- LICENSE
`-- README.md
```

## Quick start

Requires Node.js 20 or newer.

```bash
npm install
npm start
# Sports Index API listening on http://localhost:3001 (mode: demo)
```

No environment variables are required to start in demo mode. Try it:

```bash
curl http://localhost:3001/health
curl http://localhost:3001/api/v1/samples
curl -X POST http://localhost:3001/api/v1/indexing/publish \
  -H "Content-Type: application/json" \
  -d '{"url":"https://example.com/scores/lakers-vs-celtics","type":"URL_UPDATED"}'
```

Run the tests:

```bash
npm test
```

## Configuration

Copy `.env.example` to `.env` and adjust the values. The app reads `process.env` directly; Node 20+
can load a local `.env` file with `node --env-file=.env app.js` (or use your process manager of
choice). Never commit `.env` or a service-account JSON key.

| Variable | Required | Default | Description |
| --- | --- | --- | --- |
| `PORT` | No | `3001` | Local HTTP port. Ignored when deployed on Vercel. |
| `INDEXING_MODE` | No | `auto` | `auto` uses live mode when Google credentials are set, otherwise demo. `demo` forces simulated responses. `live` requires all live settings and fails fast at startup if any are missing. |
| `API_KEY` | Live mode | _(empty)_ | Shared secret clients send as `x-api-key` or `Authorization: Bearer`. If set in demo mode, it is enforced there too. |
| `ALLOWED_HOSTS` | Live mode | `example.com,example.org,example.net` | Comma-separated hostnames accepted in submitted URLs. Subdomains of a listed host are allowed. Ignored as a requirement in demo (defaults shown are used when unset). |
| `RATE_LIMIT_PER_MINUTE` | No | `30` | Maximum publish/metadata requests per client IP per minute. |
| `GOOGLE_SERVICE_ACCOUNT_EMAIL` | Live mode | _(empty)_ | `client_email` of the Google service account key. |
| `GOOGLE_PRIVATE_KEY` | Live mode | _(empty)_ | `private_key` of the service account key, on one line with literal `\n` escapes. The app converts them to newlines. |

Example placeholders (see `.env.example`):

```dotenv
PORT=3001
INDEXING_MODE=auto
API_KEY=replace-with-a-long-random-token
ALLOWED_HOSTS=example.com,www.example.com
RATE_LIMIT_PER_MINUTE=30
GOOGLE_SERVICE_ACCOUNT_EMAIL=indexer@your-project.iam.gserviceaccount.com
GOOGLE_PRIVATE_KEY=replace-with-service-account-private-key-with-escaped-newlines
```

Startup safety checks in live mode:

- `API_KEY` must be set, otherwise the service refuses to start (indexing endpoints are never left
  open against a real Google quota).
- `ALLOWED_HOSTS` must contain at least one hostname.
- Both Google credential variables must be present.

## API reference

Base URL locally: `http://localhost:3001`. All responses are JSON. Errors use the shape
`{ "ok": false, "error": { "code": "...", "message": "..." } }`.

### `GET /`

Service metadata and endpoint index.

```json
{
  "name": "Sports Index API",
  "description": "Submits URL updates and deletions to the Google Indexing API, with a credential-free demo mode.",
  "version": "1.0.0",
  "mode": "demo",
  "endpoints": {
    "health": "GET /health",
    "samples": "GET /api/v1/samples",
    "publish": "POST /api/v1/indexing/publish",
    "metadata": "GET /api/v1/indexing/metadata?url="
  }
}
```

### `GET /health`

Always public. Useful for uptime checks.

```json
{
  "status": "ok",
  "mode": "demo",
  "version": "1.0.0",
  "timestamp": "2026-01-15T12:00:00.000Z",
  "uptimeSeconds": 12
}
```

### `GET /api/v1/samples`

Returns the bundled example indexing records. Public, read-only, never calls Google.

```json
{
  "ok": true,
  "mode": "demo",
  "count": 4,
  "records": [
    {
      "id": "sample-001",
      "url": "https://example.com/scores/lakers-vs-celtics",
      "type": "URL_UPDATED",
      "status": "simulated",
      "notifiedAt": "2026-01-15T12:00:00.000Z"
    }
  ]
}
```

### `POST /api/v1/indexing/publish`

Submits a URL notification. Requires `Content-Type: application/json`. In live mode (or whenever
`API_KEY` is configured) requires `x-api-key: <key>` or `Authorization: Bearer <key>`. Rate limited.

Request body:

| Field | Type | Required | Description |
| --- | --- | --- | --- |
| `url` | string | Yes | Absolute `https` URL on an allow-listed host (subdomains allowed). Maximum 2048 characters. Fragments are stripped. |
| `type` | string | No | `URL_UPDATED` (default) or `URL_DELETED`. |

```bash
curl -X POST http://localhost:3001/api/v1/indexing/publish \
  -H "Content-Type: application/json" \
  -H "x-api-key: replace-with-a-long-random-token" \
  -d '{"url":"https://example.com/fixtures/premier-league-matchday-21","type":"URL_UPDATED"}'
```

Demo mode response (`200`):

```json
{
  "ok": true,
  "mode": "demo",
  "data": {
    "url": "https://example.com/fixtures/premier-league-matchday-21",
    "type": "URL_UPDATED",
    "notifiedAt": "2026-01-15T12:05:00.000Z",
    "simulated": true
  }
}
```

Live mode response (`200`): same envelope with `"mode": "live"`, `"simulated": false`, the Google
notification time, and a `google` object containing the raw Indexing API payload.

Validation and error responses:

| Status | `error.code` | When |
| --- | --- | --- |
| `400` | `INVALID_JSON` | Body is not valid JSON. |
| `400` | `INVALID_BODY` | Body is not a JSON object. |
| `400` | `INVALID_URL` | Missing, malformed, non-`https`, too long, has credentials, or uses an IP/`localhost` host. |
| `400` | `HOST_NOT_ALLOWED` | URL hostname is not covered by `ALLOWED_HOSTS`. |
| `400` | `INVALID_TYPE` | `type` is not `URL_UPDATED` or `URL_DELETED`. |
| `401` | `UNAUTHORIZED` | Missing or incorrect API key. |
| `413` | `PAYLOAD_TOO_LARGE` | Body exceeds 16kb. |
| `429` | `RATE_LIMITED` | More than `RATE_LIMIT_PER_MINUTE` indexing requests per minute from one IP. Includes `Retry-After`. |
| `429` | `UPSTREAM_RATE_LIMITED` | Google returned 429. |
| `502` | `UPSTREAM_ERROR` | Google rejected the request, was unreachable, or credentials were rejected. |

Example error:

```json
{
  "ok": false,
  "error": { "code": "HOST_NOT_ALLOWED", "message": "url host \"evil.test\" is not in ALLOWED_HOSTS" }
}
```

### `GET /api/v1/indexing/metadata?url=<encoded url>`

Returns the latest notification Google holds for a URL. Same auth, host validation, rate limit and
error rules as publish. In demo mode a simulated record is returned for any valid URL.

```bash
curl "http://localhost:3001/api/v1/indexing/metadata?url=https%3A%2F%2Fexample.com%2Fstandings%2F2025-26"
```

Demo mode response (`200`):

```json
{
  "ok": true,
  "mode": "demo",
  "data": {
    "url": "https://example.com/standings/2025-26",
    "latestUpdate": {
      "url": "https://example.com/standings/2025-26",
      "type": "URL_UPDATED",
      "notifyTime": "2026-01-15T12:00:00.000Z",
      "simulated": true
    },
    "latestRemove": null,
    "simulated": true
  }
}
```

Live mode returns Google's `urlNotificationMetadata` object (or an `UPSTREAM_ERROR` if Google
reports that no notification exists for the URL).

## Demo mode and example data

- Demo mode is selected automatically when Google credentials are absent (`INDEXING_MODE=auto`), or
  forced with `INDEXING_MODE=demo`.
- Demo responses never make network calls. `notifiedAt` on publish is the current time with
  `"simulated": true`; metadata returns a fixed example timestamp.
- `data/sample-records.json` contains four realistic example records on `example.com` (three updates,
  one removal) served by `GET /api/v1/samples`.
- All hostnames use the reserved `example.com` / `example.org` / `example.net` domains.

## Using live mode (Google Indexing API)

1. Create or pick a Google Cloud project and enable the **Indexing API**.
2. Create a service account and download a JSON key. Keep it out of this repository.
3. In Google Search Console, add the service account's `client_email` as an **owner** of the
   property whose URLs you will submit.
4. Set `GOOGLE_SERVICE_ACCOUNT_EMAIL`, `GOOGLE_PRIVATE_KEY` (single line, `\n` escaped),
   `API_KEY`, `ALLOWED_HOSTS`, and `INDEXING_MODE=live` (or `auto`).
5. Start the service and send a request for a URL you own.

Google's Indexing API is intended for pages with time-sensitive updates such as job postings or
livestreams; treat it accordingly and respect Google's quota and guidelines.

## Deploying on Vercel

The repository is ready to import into Vercel as-is and runs in demo mode with no secrets.

| Setting | Value |
| --- | --- |
| Framework preset | Other (no framework detected; Express app served as a Node.js function) |
| Root directory | Repository root |
| Build command | None (leave empty / default) |
| Install command | `npm install` (default) |
| Output directory | None (leave empty / default) |
| Entry point | `api/index.js`, which exports the Express app from `app.js` |
| Routing | `vercel.json` rewrites every path to `/api`, so all routes are served by the function |
| Node.js version | 20 or newer (20.x / 22.x project setting) |

Environment variables to configure in the Vercel project (names only):

- `INDEXING_MODE` - leave unset or `demo` for a credential-free preview; `auto` or `live` with credentials for real indexing.
- `API_KEY` - required for live mode, strongly recommended for any shared demo deployment.
- `ALLOWED_HOSTS` - required for live mode.
- `RATE_LIMIT_PER_MINUTE` - optional.
- `GOOGLE_SERVICE_ACCOUNT_EMAIL` and `GOOGLE_PRIVATE_KEY` - only for live mode. Paste the private key with literal `\n` escapes.

Notes:

- Do not set `PORT` on Vercel.
- The API key is sent to your own function and compared in-process; it is not forwarded to Google.
- The rate limiter is in-memory per function instance. It is a basic abuse guard, not a global quota;
  use a shared store or platform firewall rules if you need strict global limits.
- Live mode requires outbound HTTPS access to `indexing.googleapis.com` and Google's OAuth token
  endpoint. No extra configuration is normally needed on Vercel.

## Limitations

- Single-URL operations only; batch submission is left to the caller.
- Requests are sent with a 10 second upstream timeout and no automatic retries or queueing.
- In-memory rate limiting resets per process / serverless instance.
- No persistence: notification history is not stored; use Google's metadata endpoint or your own logs.
- `ALLOWED_HOSTS` matches hostnames only (no per-path filtering). Review URLs before submitting.
- Google Indexing API access, quotas, and eligibility are controlled by Google and are outside this
  project's scope.
- Demo mode always succeeds for valid requests; it is not a simulation of Google's quota or errors.

## Security notes

- Never commit `.env`, service-account JSON files, or private keys. `.gitignore` covers common
  credential file names.
- Use a long random `API_KEY` in live mode; the service refuses to start in live mode without one.
- Grant the service account ownership only of the Search Console properties you need.
- Error responses never include Google credential contents; authentication failures are reported
  generically and upstream errors are truncated to Google's error message.
- This repository intentionally contains no real credentials, account identifiers, or production
  domains. Hostnames in examples use reserved `example.com` domains. `GOOGLE_SERVICE_ACCOUNT_EMAIL`
  and `GOOGLE_PRIVATE_KEY` in `.env.example` are placeholders only.

## License and attribution

Released under the [MIT License](./LICENSE). The original internal project had no license file; the
MIT license was added for this rewritten, generic release and is Copyright (c) 2026 Sports Index API
contributors. Google Indexing API and Google Search Console are trademarks of Google LLC and are
referenced only to describe interoperability.
