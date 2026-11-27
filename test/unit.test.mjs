import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import { readFileSync } from "node:fs";
import {
  Verifactu, verifyWebhook, parseRetryAfter, SignatureError, NotFoundError, ValidationError,
  AuthenticationError, ConflictError, RateLimitError, ServerError, ApiError, ConnectionError,
} from "../dist/esm/index.js";

const vec = JSON.parse(readFileSync(new URL("./fixtures/webhook-signature-vector.json", import.meta.url), "utf8"));

test("signature vector: valid", () => {
  const ev = verifyWebhook(vec.body, vec.header, vec.secret, { now: vec.t });
  assert.equal(ev.type, "record.accepted");
  assert.equal(ev.data.note, "Pago en efectivo — ñ");
  // raw bytes work too, and the static alias
  assert.equal(Verifactu.verify(Buffer.from(vec.body, "utf8"), vec.header, vec.secret, { now: vec.t }).id, ev.id);
});

test("signature vector: tampered body, late, wrong secret, malformed header", () => {
  assert.throws(() => verifyWebhook(vec.tampered_body, vec.header, vec.secret, { now: vec.t }), SignatureError);
  assert.throws(() => verifyWebhook(vec.body, vec.header, vec.secret, { now: vec.t + 301 }), SignatureError);
  assert.doesNotThrow(() => verifyWebhook(vec.body, vec.header, vec.secret, { now: vec.t + 300 }));
  assert.throws(() => verifyWebhook(vec.body, vec.header, "whsec_wrong", { now: vec.t }), SignatureError);
  for (const h of ["", "garbage", "t=abc,v1=00", `t=${vec.t}`, "v1=" + vec.header.split("v1=")[1]]) {
    assert.throws(() => verifyWebhook(vec.body, h, vec.secret, { now: vec.t }), SignatureError);
  }
});

test("signature: any v1 in the header may match", () => {
  const h = vec.header + ",v1=" + "0".repeat(64);
  assert.ok(verifyWebhook(vec.body, h, vec.secret, { now: vec.t }));
  const h2 = `t=${vec.t},v1=${"0".repeat(64)},v1=${vec.header.split("v1=")[1]}`;
  assert.ok(verifyWebhook(vec.body, h2, vec.secret, { now: vec.t }));
});

test("parseRetryAfter", () => {
  assert.equal(parseRetryAfter("3"), 3);
  assert.equal(parseRetryAfter("0"), 0);
  assert.equal(parseRetryAfter("9999"), 9999);
  assert.equal(parseRetryAfter(null), undefined);
  assert.equal(parseRetryAfter("soon"), undefined);
  const now = Date.parse("2026-11-27T10:00:00Z");
  assert.equal(parseRetryAfter("Fri, 27 Nov 2026 10:00:05 GMT", now), 5);
});

// In-process stub server: handler(req, body, n) -> [status, headers, body]
async function stub(handler) {
  const calls = [];
  const server = http.createServer((req, res) => {
    const chunks = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString();
      calls.push({ method: req.method, url: req.url, headers: req.headers, body });
      const [status, headers, out] = handler(req, body, calls.length);
      res.writeHead(status, headers);
      res.end(out);
    });
  });
  await new Promise((r) => server.listen(0, "127.0.0.1", r));
  return { calls, url: `http://127.0.0.1:${server.address().port}`, close: () => server.closeAllConnections() || server.close() };
}
const J = { "Content-Type": "application/json" };

test("request headers, body and default key from env", async () => {
  const s = await stub(() => [201, { ...J, "X-Request-Id": "req_1", "Idempotent-Replayed": "true" }, '{"id":"iss_1"}']);
  const c = new Verifactu({ apiKey: "vf_test_x", baseUrl: s.url });
  const out = await c.issuers.create({ nif: "89890001K" });
  assert.deepEqual(out, { id: "iss_1" });
  const h = s.calls[0].headers;
  assert.equal(h.authorization, "Bearer vf_test_x");
  assert.equal(h.accept, "application/json");
  assert.match(h["user-agent"], /^verifactu-node\/\d/);
  assert.equal(h["content-type"], "application/json");
  assert.match(h["idempotency-key"], /^[0-9a-f-]{36}$/);
  assert.deepEqual(c.lastResponse && { r: c.lastResponse.requestId, p: c.lastResponse.replayed }, { r: "req_1", p: true });
  process.env.VERIFACTU_API_KEY = "vf_test_env";
  await new Verifactu({ baseUrl: s.url }).issuers.get("iss_1");
  assert.equal(s.calls[1].headers.authorization, "Bearer vf_test_env");
  assert.equal(s.calls[1].headers["idempotency-key"], undefined);
  assert.equal(s.calls[1].headers["content-type"], undefined);
  delete process.env.VERIFACTU_API_KEY;
  assert.throws(() => new Verifactu({}));
  s.close();
});

test("Problem JSON maps to typed errors", async () => {
  const problem = (status, code, extra = {}) => JSON.stringify({
    type: "https://www.verifactu.com/api/errores/#" + code, title: "T", status, detail: "D",
    instance: "/requests/req_9", code, ...extra,
  });
  const cases = [
    [401, "vf.authentication.invalid_key", AuthenticationError],
    [404, "vf.record.not_found", NotFoundError],
    [422, "vf.validation.failed", ValidationError],
    [500, "vf.server.internal", ServerError],
  ];
  for (const [status, code, cls] of cases) {
    const s = await stub(() => [status, J, problem(status, code, { errors: [{ field: "/nif", code: "vf.x.y", message: "m" }] })]);
    const c = new Verifactu({ apiKey: "k", baseUrl: s.url });
    await assert.rejects(c.issuers.get("x"), (e) => {
      assert.ok(e instanceof cls && e instanceof ApiError);
      assert.equal(e.status, status);
      assert.equal(e.code, code);
      assert.equal(e.title, "T");
      assert.equal(e.detail, "D");
      assert.equal(e.requestId, "req_9");
      assert.equal(e.errors.length, 1);
      assert.equal(e.body.code, code);
      return true;
    });
    assert.equal(s.calls.length, 1, "no retry on " + status);
    s.close();
  }
});

test("non-Problem body still raises, with empty code", async () => {
  const s = await stub(() => [502, { "Content-Type": "text/html" }, "<h1>Bad gateway</h1>"]);
  const c = new Verifactu({ apiKey: "k", baseUrl: s.url });
  await assert.rejects(c.usage.get({ from: "2026-11-01", to: "2026-11-02" }), (e) => {
    assert.ok(e instanceof ServerError);
    assert.equal(e.code, "");
    assert.deepEqual(e.errors, []);
    assert.equal(e.body, "<h1>Bad gateway</h1>");
    return true;
  });
  s.close();
});

test("429 and 503 are retried with the same Idempotency-Key and Retry-After", async () => {
  const s = await stub((_r, _b, n) =>
    n === 1 ? [429, { ...J, "Retry-After": "0" }, '{"code":"vf.rate_limit.exceeded","status":429}']
    : n === 2 ? [503, { ...J, "Retry-After": "0" }, "{}"]
    : [201, J, '{"id":"iss_1"}']);
  const c = new Verifactu({ apiKey: "k", baseUrl: s.url });
  const out = await c.issuers.create({ a: 1 });
  assert.equal(out.id, "iss_1");
  assert.equal(s.calls.length, 3);
  const keys = new Set(s.calls.map((x) => x.headers["idempotency-key"]));
  assert.equal(keys.size, 1);
  assert.equal(s.calls[0].body, s.calls[2].body);
  // a new call gets a new key
  await c.issuers.create({ a: 1 }).catch(() => {});
  assert.ok(!keys.has(s.calls[3].headers["idempotency-key"]));
  s.close();
});

test("caller idempotency key is used; retries stop at max_retries; 500 is not retried", async () => {
  const s = await stub(() => [429, { ...J, "Retry-After": "0" }, '{"code":"vf.rate_limit.exceeded","status":429}']);
  const c = new Verifactu({ apiKey: "k", baseUrl: s.url, maxRetries: 1 });
  await assert.rejects(c.webhooks.create({ url: "u" }, { idempotencyKey: "mine" }), (e) => e instanceof RateLimitError && e.retryAfter === 0);
  assert.equal(s.calls.length, 2);
  assert.ok(s.calls.every((x) => x.headers["idempotency-key"] === "mine"));
  s.close();
  const s5 = await stub(() => [500, J, '{"code":"vf.server.internal"}']);
  await assert.rejects(new Verifactu({ apiKey: "k", baseUrl: s5.url }).issuers.get("x"), ServerError);
  assert.equal(s5.calls.length, 1);
  s5.close();
});

test("network errors are retried, then raise ConnectionError", async () => {
  let n = 0;
  const failing = async () => { n++; throw new TypeError("fetch failed"); };
  const c = new Verifactu({ apiKey: "k", baseUrl: "http://x", maxRetries: 1, fetch: failing });
  await assert.rejects(c.issuers.get("x"), ConnectionError);
  assert.equal(n, 2);
});

test("pagination follows next and 204 returns undefined", async () => {
  const s = await stub((req, _b, n) => {
    if (req.method === "DELETE") return [204, {}, ""];
    const u = new URL(req.url, "http://x");
    return u.searchParams.get("cursor") === "c2"
      ? [200, J, '{"data":[{"id":"b"}],"next":null}']
      : [200, J, '{"data":[{"id":"a"}],"next":"c2"}'];
  });
  const c = new Verifactu({ apiKey: "k", baseUrl: s.url });
  const ids = [];
  for await (const it of c.records.listAll("iss_1", { limit: 1 })) ids.push(it.id);
  assert.deepEqual(ids, ["a", "b"]);
  assert.match(s.calls[0].url, /^\/v1\/issuers\/iss_1\/records\?limit=1$/);
  assert.match(s.calls[1].url, /limit=1&cursor=c2$/);
  assert.equal(await c.webhooks.delete("whk_1"), undefined);
  s.close();
});

test("signature: missing, null or empty secret fails, never an empty-key HMAC", async () => {
  const { createHmac } = await import("node:crypto");
  const body = '{"a":1}';
  const sig = createHmac("sha256", "").update(`${vec.t}.${body}`).digest("hex");
  const header = `t=${vec.t},v1=${sig}`;
  for (const secret of ["", null, undefined]) {
    assert.throws(() => verifyWebhook(body, header, secret, { now: vec.t }), SignatureError);
  }
});

test("path ids: empty, dot and dot-dot are rejected before any request; others are one encoded segment", async () => {
  const s = await stub(() => [200, J, "{}"]);
  const c = new Verifactu({ apiKey: "k", baseUrl: s.url });
  for (const bad of ["", ".", ".."]) {
    await assert.rejects(c.issuers.get(bad), TypeError);
    await assert.rejects(c.issuers.update(bad, {}), TypeError);
    await assert.rejects(c.records.create(bad, {}), TypeError);
    await assert.rejects(c.records.list(bad), TypeError);
    await assert.rejects(c.records.get(bad), TypeError);
    await assert.rejects(c.webhooks.delete(bad), TypeError);
    await assert.rejects(c.webhooks.listDeliveries(bad), TypeError);
    await assert.rejects(c.webhooks.redeliver(bad), TypeError);
  }
  await assert.rejects(c.issuers.get(undefined), TypeError);
  assert.equal(s.calls.length, 0);
  await c.issuers.get("a/b ?#%");
  assert.equal(s.calls[0].url, "/v1/issuers/a%2Fb%20%3F%23%25");
  s.close();
});

test("the API key is not shown by inspect or JSON.stringify", async () => {
  const { inspect } = await import("node:util");
  const c = new Verifactu({ apiKey: "vf_test_secret" });
  assert.ok(!inspect(c, { depth: 5, showHidden: true }).includes("vf_test_secret"));
  assert.ok(!JSON.stringify(c).includes("vf_test_secret"));
  assert.ok(!JSON.stringify({ c }).includes("vf_test_secret"));
});

test("retryAfter on the error is the server's value; the wait is capped at 60 s", async () => {
  const s = await stub(() => [429, { ...J, "Retry-After": "43200" }, '{"code":"vf.limit.records_per_day","status":429}']);
  const c = new Verifactu({ apiKey: "k", baseUrl: s.url, maxRetries: 0 });
  await assert.rejects(c.issuers.get("x"), (e) => e instanceof RateLimitError && e.retryAfter === 43200);
  s.close();
  // the sleep is capped: observe the timer delay requested for a 43200 s Retry-After
  const delays = [];
  const realSetTimeout = globalThis.setTimeout;
  globalThis.setTimeout = (fn, ms, ...a) => { delays.push(ms); return realSetTimeout(fn, 0, ...a); };
  try {
    let n = 0;
    const f = async () => (++n === 1
      ? new Response("{}", { status: 503, headers: { "Retry-After": "43200" } })
      : new Response("{}", { status: 200 }));
    await new Verifactu({ apiKey: "k", baseUrl: "http://x", fetch: f }).issuers.get("x");
  } finally { globalThis.setTimeout = realSetTimeout; }
  assert.ok(delays.includes(60000), "waited " + delays);
  assert.ok(!delays.includes(43200000), "uncapped wait requested");
});

test("409 vf.idempotency.in_progress is retried with the same key; other 409 is not", async () => {
  const s = await stub((_r, _b, n) => n === 1
    ? [409, { ...J, "Retry-After": "0" }, '{"code":"vf.idempotency.in_progress","status":409}']
    : [201, J, '{"id":"iss_1"}']);
  const c = new Verifactu({ apiKey: "k", baseUrl: s.url });
  assert.equal((await c.issuers.create({ a: 1 })).id, "iss_1");
  assert.equal(s.calls.length, 2);
  assert.equal(s.calls[0].headers["idempotency-key"], s.calls[1].headers["idempotency-key"]);
  s.close();
  const s2 = await stub(() => [409, J, '{"code":"vf.idempotency.key_reused","status":409}']);
  await assert.rejects(new Verifactu({ apiKey: "k", baseUrl: s2.url }).issuers.create({}), ConflictError);
  assert.equal(s2.calls.length, 1);
  s2.close();
  // exhausted retries surface the conflict
  const s3 = await stub(() => [409, { ...J, "Retry-After": "0" }, '{"code":"vf.idempotency.in_progress","status":409}']);
  await assert.rejects(new Verifactu({ apiKey: "k", baseUrl: s3.url, maxRetries: 1 }).issuers.create({}), ConflictError);
  assert.equal(s3.calls.length, 2);
  s3.close();
});

test("lastResponse is reset when a request starts, also after a ConnectionError", async () => {
  const s = await stub(() => [200, J, "{}"]);
  const c = new Verifactu({ apiKey: "k", baseUrl: s.url });
  await c.issuers.get("x");
  assert.ok(c.lastResponse);
  s.close();
  const c2 = new Verifactu({ apiKey: "k", baseUrl: "http://x", maxRetries: 0, fetch: async () => { throw new TypeError("down"); } });
  c2.lastResponse = { status: 200 };
  await assert.rejects(c2.issuers.get("x"), ConnectionError);
  assert.equal(c2.lastResponse, undefined);
});

test("redirects are never followed; a 3xx is an error and the key goes to no other host", async () => {
  const other = await stub(() => [200, J, "{}"]);
  const s = await stub(() => [302, { Location: other.url + "/v1/issuers/x" }, ""]);
  const c = new Verifactu({ apiKey: "k", baseUrl: s.url });
  await assert.rejects(c.issuers.get("x"), (e) => e instanceof ApiError && e.status === 302);
  assert.equal(s.calls.length, 1);
  assert.equal(other.calls.length, 0);
  s.close(); other.close();
});
