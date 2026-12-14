// Errors the daemon raises itself. The control API answers them, and the SDK's BitbreakError, as
// `{ "error": { "code", "rule", "message" } }`.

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
