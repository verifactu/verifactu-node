import { test } from "node:test";
import assert from "node:assert/strict";
import {
  Verifactu, AuthenticationError, ValidationError, NotFoundError,
} from "../dist/esm/index.js";

const { VERIFACTU_API_KEY: key, VERIFACTU_BASE_URL: baseUrl, VERIFACTU_TEST_NIF: nif } = process.env;
const skip = !(key && baseUrl && nif) && "VERIFACTU_API_KEY, VERIFACTU_BASE_URL and VERIFACTU_TEST_NIF not set";

test("integration: full flow against the API", { skip }, async () => {
  const c = new Verifactu({ apiKey: key, baseUrl });
  const idem = "node-sdk-" + Date.now();
  const body = { nif, legal_name: "Tienda Ejemplo SL", reference: "customer-1042", user_ref: "user-77", issuance_model: "own" };

  const iss = await c.issuers.create(body, { idempotencyKey: idem });
  assert.ok(iss.id.startsWith("iss_"));
  assert.equal(c.lastResponse.replayed, false);
  const again = await c.issuers.create(body, { idempotencyKey: idem });
  assert.equal(again.id, iss.id);
  assert.equal(c.lastResponse.replayed, true);
  assert.ok(c.lastResponse.requestId);

  const list = await c.issuers.list({ nif });
  assert.ok(list.data.some((i) => i.id === iss.id));
  assert.equal((await c.issuers.get(iss.id)).id, iss.id);
  const upd = await c.issuers.update(iss.id, {
    representation: { status: "registered", type: "direct", document_ref: "REP-2026-118", date: "2026-11-02" },
  });
  assert.equal(upd.id, iss.id);

  const wh = await c.webhooks.create({ url: "https://example.com/hooks/verifactu", events: ["record.accepted", "record.rejected"] });
  assert.ok(wh.secret);

  const rec = {
    operation: "registration", reference: "order-5531", invoice_number: "A-2026-0001", issue_date: "2026-11-27",
    invoice_type: "F1", description: "Venta de material de oficina",
    recipients: [{ name: "Cliente Ejemplo SL", nif: "89890002E" }],
    lines: [{ regime_key: "01", qualification: "S1", tax_rate: "21", base: "100.00" }],
    total_tax_amount: "21.00", total_amount: "121.00",
  };
  const batch = await c.records.create(iss.id, {
    records: [rec, { ...rec, reference: "order-5532", invoice_number: "A-2026-0002" }],
  });
  assert.equal(batch.records.length, 2);
  assert.ok(batch.records[0].hash);
  assert.ok(batch.records[0].qr.url);

  const finalStates = ["accepted", "accepted_with_errors", "rejected", "duplicate"];
  let got;
  const deadline = Date.now() + 60000;
  for (;;) {
    got = await c.records.get(batch.records[0].id);
    if (finalStates.includes(got.status) || Date.now() > deadline) break;
    await new Promise((r) => setTimeout(r, 1000));
  }
  assert.ok(finalStates.includes(got.status), "final status, got " + got.status);

  const one = await c.records.list(iss.id, { limit: 1 });
  assert.equal(one.data.length, 1);
  let n = 0;
  for await (const _ of c.records.listAll(iss.id, { limit: 1 })) n++;
  assert.ok(n >= 2);

  const today = new Date().toISOString().slice(0, 10);
  const usage = await c.usage.get({ from: today, to: today });
  assert.ok(usage && typeof usage === "object");
  assert.ok((await c.webhooks.list()).data.some((w) => w.id === wh.id));
  await c.webhooks.listDeliveries(wh.id);
  await c.webhooks.delete(wh.id);
  assert.equal(c.lastResponse.status, 204);

  await assert.rejects(new Verifactu({ apiKey: "vf_test_bad", baseUrl }).issuers.list(), (e) =>
    e instanceof AuthenticationError && e.code === "vf.authentication.invalid_key");
  await assert.rejects(c.issuers.create({ ...body, unknown_field: 1 }), (e) =>
    e instanceof ValidationError && e.errors.length > 0);
  await assert.rejects(c.records.get("rec_doesnotexist"), NotFoundError);
});
