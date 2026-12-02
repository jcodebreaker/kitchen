// What a lane session's stream says, one line at a time (claude's stream-json, codex exec --json): pure readers the
// scheduler folds over its session's lines. ADR 0037: which API errors are the API's or the account's, never the job's.

/** The session's spend, from its result line (what the dashboard's cost shows), or null. Pure. */
export function sessionCost(line: string): number | null {
  try {
    const e = JSON.parse(line) as { type?: string; total_cost_usd?: unknown };
    return e.type === "result" && typeof e.total_cost_usd === "number" ? e.total_cost_usd : null;
  } catch {
    return null;
  }
}

/** Pure: a stream line stamped with when it arrived (`_t`, what the Activity tab times calls by). Not JSON: as is. */
export function stamp(line: string, at = new Date().toISOString()): string {
  try {
    const e = JSON.parse(line) as unknown;
    if (e && typeof e === "object" && !Array.isArray(e)) return JSON.stringify({ _t: at, ...e });
  } catch {}
  return line;
}

/**
 * Pure: the agent did something (a message or a tool call): claude's assistant/user turns, codex's items. ADR 0037:
 * claude's synthetic API error message is not work.
 */
export function workLine(line: string): boolean {
  try {
    const e = JSON.parse(line) as ApiError & { type?: unknown; is_api_error_message?: unknown };
    // ADR 0037 §1: an API error message whose cause is the API's or the account's is not work; one that is the job's
    // (a context that overflows) is, so its session takes the normal path and spends a try rather than looping.
    if (e.type === "assistant" && e.is_api_error_message === true) return !claudeLost(e);
    // ADR 0045: a user message claude replays (the brief, the person's) is input, not work.
    if (e.type === "user" && (e as { isReplay?: unknown }).isReplay === true) return false;
    return e.type === "assistant" || e.type === "user" || e.type === "item.started" || e.type === "item.completed";
  } catch {
    return false;
  }
}

/** ADR 0037: what claude says of an API error (on its error message and its result line). */
export type ApiError = { api_error?: unknown; error?: unknown; api_error_status?: unknown };

/** Pure, ADR 0037: claude's API error message's typed fields, or null for any other line. */
export function apiErrorOf(line: string): ApiError | null {
  try {
    const e = JSON.parse(line) as ApiError & { type?: unknown; is_api_error_message?: unknown };
    if (e.type === "assistant" && e.is_api_error_message === true) return { api_error: e.api_error, error: e.error, api_error_status: e.api_error_status };
  } catch {}
  return null;
}

// ADR 0037: the causes that are the API's or the account's, never the job's. Anything else spends a try as before.
// Claude's typed kinds (`api_error`) and error classes (`error`), as its stream-json schema names them.
const CLAUDE_LOST_KINDS = new Set(["connection_failed", "stream_idle_timeout", "computer_slept", "no_response", "network_edge_blocked", "usage_limit_reached"]);
const CLAUDE_LOST_ERRORS = new Set(["overloaded", "server_error", "rate_limit", "authentication_failed", "billing_error"]);
// Codex exec's JSONL drops the error's code: the starts of codex-rs/protocol/src/error.rs's Display strings.
const CODEX_LOST = [
  "stream disconnected before completion", // CodexErr::Stream
  "Connection failed:", // ConnectionFailedError
  "Error while reading the server response", // ResponseStreamFailed
  "exceeded retry limit", // RetryLimitReachedError
  "request timed out", // CodexErr::RequestTimeout
  "We're currently experiencing high demand", // CodexErr::InternalServerError
  "Selected model is at capacity", // CodexErr::ServerOverloaded
  "unexpected status 5", // UnexpectedResponseError, a 5xx
  "unexpected status 429", // UnexpectedResponseError, too many requests
  "You've hit your usage limit", // UsageLimitReachedError
  "Quota exceeded.", // CodexErr::QuotaExceeded
];

/** Pure, ADR 0037: a typed kind decides alone (an unknown kind is the job's); without one, the class or HTTP status. */
function claudeLost(e: ApiError): boolean {
  if (typeof e.api_error === "string") return CLAUDE_LOST_KINDS.has(e.api_error);
  const status = typeof e.api_error_status === "number" ? e.api_error_status : 0;
  return CLAUDE_LOST_ERRORS.has(String(e.error)) || status === 429 || status >= 500;
}

/**
 * Pure, ADR 0037: the API ended the session for a cause that isn't the job's (the network, the service, the
 * account): its words, or null. Claude: a result with `terminal_reason: "api_error"`, read from its own fields, then
 * from the last API error message's (`before`). Codex: a `turn.failed` whose message is one of CODEX_LOST.
 */
export function apiLost(line: string, before: ApiError | null = null): string | null {
  try {
    const e = JSON.parse(line) as ApiError & { type?: unknown; terminal_reason?: unknown; result?: unknown; error?: unknown };
    if (e.type === "result" && e.terminal_reason === "api_error") {
      const b = before ?? {};
      const f = { api_error: e.api_error ?? b.api_error, error: b.error, api_error_status: e.api_error_status ?? b.api_error_status };
      return claudeLost(f) ? (typeof e.result === "string" && e.result) || "api_error" : null;
    }
    const m = e.type === "turn.failed" ? (e.error as { message?: unknown } | undefined)?.message : undefined;
    if (typeof m === "string" && CODEX_LOST.some((p) => m.startsWith(p))) return m;
  } catch {}
  return null;
}

/** Pure: codex exec's token usage on a `turn.completed` line (it reports tokens, not dollars), or null. */
export function codexUsage(line: string): Record<string, number> | null {
  try {
    const e = JSON.parse(line) as { type?: string; usage?: Record<string, unknown> };
    if (e.type !== "turn.completed" || !e.usage) return null;
    const u = Object.fromEntries(Object.entries(e.usage).filter((x): x is [string, number] => typeof x[1] === "number"));
    return Object.keys(u).length ? u : null;
  } catch {
    return null;
  }
}

/**
 * Pure, ADR 0045: what a result line adds to its session's cost, and the session's total after it; null for any other
 * line. A live session has one result per turn, and claude's `total_cost_usd` is the session's running total (a real
 * two-turn session, fixtures/claude-two-turns.jsonl: 0.00063139, then 0.00074466): each turn adds what it grew by.
 */
export function turnCost(line: string, total: number): { add: number; total: number } | null {
  const usd = sessionCost(line);
  if (usd === null) return null;
  return { add: Math.max(0, usd - total), total: Math.max(usd, total) };
}

/**
 * Pure, ADR 0046: what a codex `turn.completed` adds to its thread's tokens (input and output; cached input is part of
 * input), and the thread's total after it; null for any other line. Its `usage` is the thread's running total
 * (exec's usage_from_last_total, and a resumed thread starts from the total its rollout kept), as claude's cost is.
 */
export function codexTurnTokens(line: string, total: number): { add: number; total: number } | null {
  const u = codexUsage(line);
  if (!u) return null;
  const now = (u.input_tokens ?? 0) + (u.output_tokens ?? 0);
  return { add: Math.max(0, now - total), total: Math.max(now, total) };
}
