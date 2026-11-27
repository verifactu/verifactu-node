import { randomUUID } from "node:crypto";
import { ConnectionError, VerifactuError, errorFor } from "./errors.js";
import { verifyWebhook } from "./webhook.js";

export const VERSION = "0.1.0";

export type Json = any;

export interface VerifactuOptions {
  /** Defaults to the VERIFACTU_API_KEY environment variable. */
  apiKey?: string;
  /** Default `https://api.verifactu.com`; `/v1/...` is appended. */
  baseUrl?: string;
  /** Per-attempt timeout in milliseconds. Default 30000. */
  timeout?: number;
  /** Retries after the first attempt. Default 2. */
  maxRetries?: number;
  /** Replaceable fetch, for tests. Default: global fetch. */
  fetch?: typeof fetch;
}

export interface RequestOptions {
  /** Used as `Idempotency-Key` on POSTs; a UUID v4 is generated when absent. */
  idempotencyKey?: string;
}

export interface ResponseInfo {
  status: number;
  requestId: string;
  /** True when the server answered from a stored response (`Idempotent-Replayed: true`). */
  replayed: boolean;
  headers: Headers;
}

export interface Page<T = Json> {
  data: T[];
  next: string | null;
}

type Query = Record<string, string | number | boolean | undefined | null>;

/** Seconds from a Retry-After header (delta-seconds or HTTP date), as the server sent it (not capped); undefined if absent or invalid. */
export function parseRetryAfter(value: string | null | undefined, now: number = Date.now()): number | undefined {
  if (value == null || value.trim() === "") return undefined;
  const v = value.trim();
  let secs: number;
  if (/^\d+(\.\d+)?$/.test(v)) secs = Number(v);
  else {
    const d = Date.parse(v);
    if (Number.isNaN(d)) return undefined;
    secs = Math.max(0, (d - now) / 1000);
  }
  return secs;
}

/** The wait before a retry never exceeds this many seconds. */
const MAX_WAIT_SECONDS = 60;

/** Percent-encode an id as one path segment; empty, `.` and `..` are rejected before any request. */
function enc(id: string): string {
  if (typeof id !== "string" || id === "" || id === "." || id === "..") {
    throw new TypeError(`invalid id: ${JSON.stringify(id)}`);
  }
  return encodeURIComponent(id);
}
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

export class Verifactu {
  /**
   * Metadata of the most recent response (status, request id, replayed flag). Reset to undefined when a
   * request starts, so it is only reliable when calls run one after another, not under Promise.all.
   */
  lastResponse?: ResponseInfo;

  /** Verify a webhook signature and return the event. See `verifyWebhook`. */
  static verify = verifyWebhook;

  readonly #apiKey: string;
  private readonly baseUrl: string;
  private readonly timeout: number;
  private readonly maxRetries: number;
  private readonly fetchFn: typeof fetch;

  constructor(options: VerifactuOptions = {}) {
    const key = options.apiKey ?? process.env.VERIFACTU_API_KEY;
    if (!key) throw new VerifactuError("no API key: pass apiKey or set VERIFACTU_API_KEY");
    this.#apiKey = key;
    this.baseUrl = (options.baseUrl ?? "https://api.verifactu.com").replace(/\/+$/, "");
    this.timeout = options.timeout ?? 30000;
    this.maxRetries = options.maxRetries ?? 2;
    this.fetchFn = options.fetch ?? ((...a) => fetch(...a));
  }

  /** Never shows the API key. */
  toJSON(): object {
    return { baseUrl: this.baseUrl };
  }

  [Symbol.for("nodejs.util.inspect.custom")](): string {
    return `Verifactu { baseUrl: '${this.baseUrl}' }`;
  }

  readonly issuers = {
    create: (body: Json, opts?: RequestOptions): Promise<Json> => this.request("POST", "/v1/issuers", { body, opts }),
    list: (params?: Query): Promise<Page> => this.request("GET", "/v1/issuers", { query: params }),
    get: (id: string): Promise<Json> => this.request("GET", () => `/v1/issuers/${enc(id)}`),
    update: (id: string, body: Json): Promise<Json> => this.request("PATCH", () => `/v1/issuers/${enc(id)}`, { body }),
    listAll: (params?: Query): AsyncGenerator<Json> => this.iterate((q) => this.issuers.list(q), params),
  };

  readonly records = {
    create: (issuerId: string, body: Json, opts?: RequestOptions): Promise<Json> =>
      this.request("POST", () => `/v1/issuers/${enc(issuerId)}/records`, { body, opts }),
    list: (issuerId: string, params?: Query): Promise<Page> =>
      this.request("GET", () => `/v1/issuers/${enc(issuerId)}/records`, { query: params }),
    get: (id: string): Promise<Json> => this.request("GET", () => `/v1/records/${enc(id)}`),
    listAll: (issuerId: string, params?: Query): AsyncGenerator<Json> =>
      this.iterate((q) => this.records.list(issuerId, q), params),
  };

  readonly webhooks = {
    create: (body: Json, opts?: RequestOptions): Promise<Json> => this.request("POST", "/v1/webhooks", { body, opts }),
    list: (params?: Query): Promise<Page> => this.request("GET", "/v1/webhooks", { query: params }),
    delete: (id: string): Promise<void> => this.request("DELETE", () => `/v1/webhooks/${enc(id)}`),
    listDeliveries: (id: string, params?: Query): Promise<Page> =>
      this.request("GET", () => `/v1/webhooks/${enc(id)}/deliveries`, { query: params }),
    redeliver: (deliveryId: string, opts?: RequestOptions): Promise<Json> =>
      this.request("POST", () => `/v1/webhooks/deliveries/${enc(deliveryId)}/redeliver`, { opts }),
    listAll: (params?: Query): AsyncGenerator<Json> => this.iterate((q) => this.webhooks.list(q), params),
  };

  readonly usage = {
    get: (params: Query & { from: string; to: string }): Promise<Json> =>
      this.request("GET", "/v1/usage", { query: params }),
  };

  private async *iterate(list: (q?: Query) => Promise<Page>, params?: Query): AsyncGenerator<Json> {
    let cursor: string | undefined = params?.cursor == null ? undefined : String(params.cursor);
    for (;;) {
      const page = await list({ ...params, cursor });
      for (const item of page.data ?? []) yield item;
      if (!page.next) return;
      cursor = page.next;
    }
  }

  private async request(
    method: string,
    path: string | (() => string),
    o: { query?: Query; body?: Json; opts?: RequestOptions } = {},
  ): Promise<any> {
    this.lastResponse = undefined;
    // path builders run here so an invalid id rejects the promise instead of throwing synchronously
    let url = this.baseUrl + (typeof path === "function" ? path() : path);
    if (o.query) {
      const qs = new URLSearchParams();
      for (const [k, v] of Object.entries(o.query)) if (v != null) qs.set(k, String(v));
      const q = qs.toString();
      if (q) url += `?${q}`;
    }
    const headers: Record<string, string> = {
      Authorization: `Bearer ${this.#apiKey}`,
      Accept: "application/json",
      "User-Agent": `verifactu-node/${VERSION}`,
    };
    let payload: string | undefined;
    if (o.body !== undefined) {
      payload = JSON.stringify(o.body);
      headers["Content-Type"] = "application/json";
    }
    if (method === "POST") headers["Idempotency-Key"] = o.opts?.idempotencyKey ?? randomUUID();

    for (let attempt = 0; ; attempt++) {
      let res: Response;
      try {
        res = await this.fetchFn(url, {
          method,
          headers,
          redirect: "manual", // never follow redirects: the key must not go to another host
          body: payload,
          signal: AbortSignal.timeout(this.timeout),
        });
      } catch (e) {
        if (attempt < this.maxRetries) {
          await sleep(backoff(attempt));
          continue;
        }
        throw new ConnectionError(`request failed: ${(e as Error)?.message ?? e}`, { cause: e });
      }
      const retryAfter = parseRetryAfter(res.headers.get("retry-after"));
      const wait = () => (retryAfter !== undefined ? Math.min(retryAfter, MAX_WAIT_SECONDS) * 1000 : backoff(attempt));
      if ((res.status === 429 || res.status === 503) && attempt < this.maxRetries) {
        await res.arrayBuffer().catch(() => undefined);
        await sleep(wait());
        continue;
      }
      let text: string;
      try {
        text = await res.text();
      } catch (e) {
        if (attempt < this.maxRetries) {
          await sleep(backoff(attempt));
          continue;
        }
        throw new ConnectionError(`reading the response failed: ${(e as Error)?.message ?? e}`, { cause: e });
      }
      let parsed: any = text;
      if (text !== "") {
        try {
          parsed = JSON.parse(text);
        } catch {
          /* keep raw text */
        }
      } else parsed = undefined;
      const instance = typeof parsed?.instance === "string" ? parsed.instance.replace(/^\/requests\//, "") : "";
      const requestId = res.headers.get("x-request-id") ?? instance;
      if (res.status === 409 && attempt < this.maxRetries && parsed?.code === "vf.idempotency.in_progress") {
        await sleep(wait());
        continue;
      }
      this.lastResponse = {
        status: res.status,
        requestId,
        replayed: res.headers.get("idempotent-replayed") === "true",
        headers: res.headers,
      };
      if (res.status >= 200 && res.status < 300) return parsed;
      const p = parsed && typeof parsed === "object" ? parsed : {};
      throw errorFor({
        status: res.status,
        code: typeof p.code === "string" ? p.code : "",
        title: typeof p.title === "string" ? p.title : "",
        detail: typeof p.detail === "string" ? p.detail : "",
        errors: Array.isArray(p.errors) ? p.errors : [],
        requestId,
        retryAfter,
        body: parsed,
      });
    }
  }
}

/** 0.5 s, 1 s, 2 s… with up to 25% jitter. */
function backoff(attempt: number): number {
  return 500 * 2 ** attempt * (1 + Math.random() * 0.25);
}
