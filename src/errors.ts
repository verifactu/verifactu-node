export interface FieldError {
  field?: string;
  code?: string;
  message?: string;
  [key: string]: unknown;
}

export interface ErrorInit {
  status: number;
  code?: string;
  title?: string;
  detail?: string;
  errors?: FieldError[];
  requestId?: string;
  retryAfter?: number;
  body?: unknown;
}

/** Root of every error thrown by this SDK. */
export class VerifactuError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = new.target.name;
    if (options?.cause !== undefined) (this as { cause?: unknown }).cause = options.cause;
  }
}

/** A non-2xx response. `code` is the stable `vf.…` code, empty if the body was not Problem JSON. */
export class ApiError extends VerifactuError {
  readonly status: number;
  readonly code: string;
  readonly title: string;
  readonly detail: string;
  readonly errors: FieldError[];
  readonly requestId: string;
  readonly retryAfter?: number;
  /** Parsed JSON body, or the raw text when it was not JSON. */
  readonly body: unknown;

  constructor(init: ErrorInit) {
    super(init.detail || init.title || `HTTP ${init.status}`);
    this.status = init.status;
    this.code = init.code ?? "";
    this.title = init.title ?? "";
    this.detail = init.detail ?? "";
    this.errors = init.errors ?? [];
    this.requestId = init.requestId ?? "";
    this.retryAfter = init.retryAfter;
    this.body = init.body;
  }
}

export class AuthenticationError extends ApiError {}
export class PermissionError extends ApiError {}
export class NotFoundError extends ApiError {}
export class ConflictError extends ApiError {}
export class ValidationError extends ApiError {}
export class RateLimitError extends ApiError {}
export class ServerError extends ApiError {}

/** The request failed after the last retry without an HTTP response. */
export class ConnectionError extends VerifactuError {}

/** Webhook signature verification failed. */
export class SignatureError extends VerifactuError {}

export function errorFor(init: ErrorInit): ApiError {
  const s = init.status;
  if (s === 401) return new AuthenticationError(init);
  if (s === 403) return new PermissionError(init);
  if (s === 404) return new NotFoundError(init);
  if (s === 409) return new ConflictError(init);
  if (s === 400 || s === 422) return new ValidationError(init);
  if (s === 429) return new RateLimitError(init);
  if (s >= 500) return new ServerError(init);
  return new ApiError(init);
}
