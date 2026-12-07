// Failure classes. The engine reads "retryable" to decide on retries.
export type FailureClass =
  | 'session_expired'
  | 'transient'
  | 'rate_limited'
  | 'schema_change'
  | 'no_locator'
  | 'bad_output'
  | 'blocked'
  | 'human_timeout'
  | 'unknown_write_state'
  | 'login_failed'
  | 'step_failed';

export class RunError extends Error {
  constructor(
    readonly cls: FailureClass,
    message: string,
    readonly retryable = false,
    /** Wait this long before a retry (from Retry-After). */
    readonly retryAfterMs?: number,
    /** For a write: did the server apply it? (2xx with a changed answer shape = applied) */
    readonly applied?: boolean,
  ) {
    super(message);
  }
}

export const isRetryable = (e: unknown) => e instanceof RunError && e.retryable;
export const failureClass = (e: unknown): FailureClass => (e instanceof RunError ? e.cls : 'step_failed');
