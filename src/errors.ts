// Errors. The daemon raises DaemonError for what it refuses itself, and passes on the SDK's
// BitbreakError. The control API answers both as `{ "error": { "code", "rule", "message" } }`, with
// an HTTP status that matches the code.

/** The daemon's own error codes, besides the SDK's. */
export type DaemonErrorCode = 'bad_request' | 'unauthorized' | 'not_allowed' | 'not_found' | 'daemon_running';

export class DaemonError extends Error {
  readonly code: string;
  /** The rule that refused the request, when there is one. */
  readonly rule: string | null;

  constructor(code: DaemonErrorCode, message: string, { rule }: { rule?: string } = {}) {
    super(message);
    this.name = 'DaemonError';
    this.code = code;
    this.rule = rule ?? null;
  }
}

/** The HTTP status of each error code the control API answers with. Any other error is a 500. */
export const ERROR_STATUS: Readonly<Record<string, number>> = {
  bad_request: 400,
  unauthorized: 401,
  not_allowed: 403,
  not_found: 404,
  block_not_found: 404,
  wrong_state: 409,
  claimed: 409,
  colony_mismatch: 409,
  no_colony: 409,
  daemon_running: 409,
  invalid_reference: 422,
  checks_failed: 422,
  invalid_rules: 422,
  unsupported_protocol: 422,
  no_content_key: 422,
};

/** The code of an error the control API doesn't know, which it answers with 500. */
export const INTERNAL = 'internal';

export interface ErrorBody {
  error: { code: string; rule: string | null; message: string };
}

/** The HTTP status for an error code. */
export function errorStatus(code: unknown): number {
  return typeof code === 'string' && Object.hasOwn(ERROR_STATUS, code) ? ERROR_STATUS[code] : 500;
}

/**
 * The answer to a request that failed with `err`: the SDK's or the daemon's code and rule with
 * their status, or `internal` with 500 for anything else.
 */
export function errorAnswer(err: unknown): { status: number; body: ErrorBody } {
  const e = err as { code?: unknown; rule?: unknown; message?: unknown } | null;
  const message = err instanceof Error ? err.message : typeof e?.message === 'string' ? e.message : String(err);
  const status = errorStatus(e?.code);
  if (status === 500) return { status, body: { error: { code: INTERNAL, rule: null, message } } };
  const rule = typeof e?.rule === 'string' ? e.rule : null;
  return { status, body: { error: { code: e!.code as string, rule, message } } };
}
