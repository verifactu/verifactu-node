# verifactu-node

Node.js and TypeScript client for the [verifactu.com API](https://www.verifactu.com/api/). Node 18+, no runtime dependencies, ESM and CommonJS, types included.

## Install

Not yet published to npm; install from GitHub:

```sh
npm install github:verifactu/verifactu-node
```

The package builds itself on install (`prepare` script).

## Quick start

```js
import { Verifactu } from "verifactu";

const vf = new Verifactu({ apiKey: process.env.VERIFACTU_API_KEY }); // or just set VERIFACTU_API_KEY

const issuer = await vf.issuers.create({
  nif: "89890001K",
  legal_name: "Tienda Ejemplo SL",
  issuance_model: "own",
});

const batch = await vf.records.create(issuer.id, {
  records: [{
    operation: "registration",
    reference: "order-5531",
    invoice_number: "A-2026-0001",
    issue_date: "2026-11-27",
    invoice_type: "F1",
    description: "Venta de material de oficina",
    recipients: [{ name: "Cliente Ejemplo SL", nif: "89890002E" }],
    lines: [{ regime_key: "01", qualification: "S1", tax_rate: "21", base: "100.00" }],
    total_tax_amount: "21.00",
    total_amount: "121.00",
  }],
});
console.log(batch.records[0].hash, batch.records[0].qr.url);
```

Keys starting with `vf_test_` work against the AEAT test environment.

Requests and responses are plain JSON objects with the API's own `snake_case` field names. Nothing is dropped or renamed, so new fields and new enum values pass through.

Methods: `issuers.create/list/get/update`, `records.create/list/get`, `webhooks.create/list/delete/listDeliveries/redeliver`, `usage.get`. Options: `apiKey`, `baseUrl`, `timeout` (ms, default 30000), `maxRetries` (default 2).

### Verify a webhook

Pass the raw request body (string or bytes), not a re-serialized object:

```js
import { Verifactu } from "verifactu";

const event = Verifactu.verify(rawBody, req.headers["verifactu-signature"], process.env.WEBHOOK_SECRET);
// throws SignatureError if the signature or the timestamp (default tolerance 300 s) is wrong
```

`verifyWebhook` is also exported on its own; options: `{ tolerance, now }`.

## Errors

Non-2xx responses throw `ApiError` with `status`, `code` (`vf.…`), `title`, `detail`, `errors` (`{field, code, message}[]`), `requestId`, `retryAfter` and the raw `body`. Subclasses: `AuthenticationError` (401), `PermissionError` (403), `NotFoundError` (404), `ConflictError` (409), `ValidationError` (400, 422), `RateLimitError` (429), `ServerError` (5xx). `ConnectionError` is thrown when the network fails after the last retry.

```js
import { NotFoundError } from "verifactu";

try {
  await vf.records.get("rec_doesnotexist");
} catch (e) {
  if (e instanceof NotFoundError) console.log(e.code, e.requestId);
}
```

## Retries and idempotency

429, 503, 409 `vf.idempotency.in_progress` (the first attempt with that key is still running) and network errors are retried up to `maxRetries` times, waiting `Retry-After` (at most 60 s) or 0.5 s, 1 s, 2 s with jitter. Other 4xx and 500 are never retried.

Every POST sends an `Idempotency-Key`: yours (`vf.issuers.create(body, { idempotencyKey: "order-5531" })`) or a UUID generated once per call and reused on its retries. After each call, `vf.lastResponse` holds `{ status, requestId, replayed, headers }`; `replayed` is true when the server answered from a stored response. It is reset when each request starts, so read it right after an awaited call; it is not reliable when calls run concurrently (`Promise.all`).

Ids passed into a path are percent-encoded as one segment; an empty id, `.` or `..` throws `TypeError` before any request.

## Pagination

List methods return one page, `{ data, next }`, and take `cursor` and `limit`. The `listAll` helpers follow `next` for you:

```js
for await (const record of vf.records.listAll(issuer.id, { limit: 100 })) {
  console.log(record.id, record.status);
}
```

## Links

- Docs: https://www.verifactu.com/api/
- Contract (OpenAPI): https://github.com/verifactu/api
- Questions: https://github.com/verifactu/api/discussions

## Development

```sh
npm install
npm test
```

License: MIT.
