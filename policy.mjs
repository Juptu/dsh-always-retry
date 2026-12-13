// Pure retry-policy logic for dsh-always-retry. No DSH imports here so the
// whole module is unit-testable with plain `node --test`.
//
// Mechanism: DSH's built-in @deepseek-ai/dsh-llm-retry executes the
// provider-owned retryPolicy carried on the agent/request-error payload.
// This plugin registers a prepend listener that rewrites that policy to a
// `normal` policy with this plugin's retryable-code whitelist and an
// effectively unbounded retry budget, then delegates with next(). The
// built-in executor still owns counting, durable llm/retry events, UI
// display, backoff and Retry-After handling, so there is exactly one
// counter and downstream recovery listeners (e.g. context compaction for
// CONTEXT_OVERFLOW, which is not in the default whitelist) keep working.
//
// We deliberately rewrite to `normal` + huge maxRetries instead of
// `mode: 'always'`: always mode retries *every* failure, including AUTH /
// INVALID_REQUEST, which can never succeed by retrying. A finite but huge
// budget also keeps the durable retry counter / UI denominator sane.

export const DEFAULT_RETRYABLE_CODES = Object.freeze([
  'EMPTY_RESPONSE',
  'RATE_LIMIT',
  'SERVER',
  'TIMEOUT',
  'TRANSPORT',
  // Generic upstream failures from relays/gateways. A pi-ai stream failure
  // carrying gateway text such as `upstream_error: Upstream request failed`
  // is classified as the catch-all PI_AI_ERROR (not SERVER/TRANSPORT), so
  // without these the turn ends with no retry at all. UNKNOWN/STREAM_CLOSED
  // cover the same class of unclassified/dropped-stream failures on other
  // adapters. Trade-off: an unrecoverable error misclassified as UNKNOWN
  // will also keep retrying until stopped manually; errors with a precise
  // code (AUTH, INVALID_REQUEST, ...) are still never retried.
  'PI_AI_ERROR',
  'UNKNOWN',
  'STREAM_CLOSED',
]);

// Budget used when maxRetries is 0 / unset ("unlimited"). At the default
// backoff cap this is years of continuous retrying; in practice the turn
// ends by success or by the user pressing stop.
export const UNLIMITED_RETRIES = 1_000_000;

export const DEFAULTS = Object.freeze({
  enabled: true,
  maxRetries: 0, // 0 = unlimited
  retryableCodes: DEFAULT_RETRYABLE_CODES,
  initialDelayMs: 1000,
  // Also bounds honored Retry-After: the built-in executor gives up when a
  // provider asks to wait longer than maxDelayMs, so keep this generous.
  maxDelayMs: 60_000,
  jitterRatio: 0.2,
});

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function numberField(input, key, { min, max = Infinity, integer = false }) {
  const value = input[key];
  if (value === undefined) return DEFAULTS[key];
  if (typeof value !== 'number' || !Number.isFinite(value)) {
    throw new TypeError(`always-retry config: ${key} must be a finite number`);
  }
  if (integer && !Number.isInteger(value)) {
    throw new TypeError(`always-retry config: ${key} must be an integer`);
  }
  if (value < min || value > max) {
    throw new RangeError(`always-retry config: ${key} must be between ${min} and ${max}`);
  }
  return value;
}

export function resolveConfig(input = {}) {
  if (!isPlainObject(input)) {
    throw new TypeError('always-retry config must be an object');
  }
  const known = new Set(Object.keys(DEFAULTS));
  for (const key of Object.keys(input)) {
    if (!known.has(key)) throw new TypeError(`always-retry config: unknown key "${key}"`);
  }

  let enabled = DEFAULTS.enabled;
  if (input.enabled !== undefined) {
    if (typeof input.enabled !== 'boolean') {
      throw new TypeError('always-retry config: enabled must be a boolean');
    }
    enabled = input.enabled;
  }

  let retryableCodes = [...DEFAULT_RETRYABLE_CODES];
  if (input.retryableCodes !== undefined) {
    if (!Array.isArray(input.retryableCodes) || input.retryableCodes.length === 0) {
      throw new TypeError('always-retry config: retryableCodes must be a non-empty array');
    }
    const seen = new Set();
    for (const code of input.retryableCodes) {
      if (typeof code !== 'string' || code.trim() === '') {
        throw new TypeError('always-retry config: retryableCodes entries must be non-empty strings');
      }
      seen.add(code.trim().toUpperCase());
    }
    retryableCodes = [...seen];
  }

  const config = {
    enabled,
    maxRetries: numberField(input, 'maxRetries', { min: 0, integer: true }),
    retryableCodes,
    initialDelayMs: numberField(input, 'initialDelayMs', { min: 0 }),
    maxDelayMs: numberField(input, 'maxDelayMs', { min: 0 }),
    jitterRatio: numberField(input, 'jitterRatio', { min: 0, max: 1 }),
  };
  if (config.initialDelayMs > config.maxDelayMs) {
    throw new RangeError('always-retry config: initialDelayMs must not exceed maxDelayMs');
  }
  return Object.freeze({ ...config, retryableCodes: Object.freeze(retryableCodes) });
}

// DSH's *resolved* retryPolicy (what the agent loop carries on the
// agent/request-error payload and @deepseek-ai/dsh-llm-retry executes) is a
// FLAT, immutable object: { mode, maxRetries, retryableCodes,
// initialDelayMs, maxDelayMs, jitterRatio }. The nested `backoff: {...}`
// shape exists only in provider *configuration* input; resolveRetryPolicy
// flattens it at route registration. The executor computes the delay from
// the flat fields (localDelay reads policy.initialDelayMs etc.) and writes
// it into the durable llm/retry event, so handing it a config-shaped policy
// with nested backoff makes every delay NaN and the event append throw
// `session event "llm/retry" carries non-JSON-serializable data`
// (0.1.0/0.1.1 bug). Always rewrite in resolved shape, preserving the
// original object's fields.

function finiteOr(value, fallback) {
  return typeof value === 'number' && Number.isFinite(value) ? value : fallback;
}

function normalizeCodes(codes) {
  if (!Array.isArray(codes)) return [];
  const seen = new Set();
  for (const code of codes) {
    if (typeof code === 'string' && code.trim() !== '') seen.add(code.trim().toUpperCase());
  }
  return [...seen];
}

// Rewrite the payload's resolved policy: shallow-copy the original (it is
// frozen), keep every field it carries (including ones we don't know
// about), and override only mode / maxRetries / retryableCodes. Backoff
// fields are filled from config only when the original lacks a finite
// value; a config-shaped nested `backoff` on the original is read as a
// fallback source and dropped so the result is pure resolved shape.
// Non-JSON-serializable top-level values (undefined, functions, symbols,
// bigints, NaN/Infinity) are dropped so the policyKey / llm/retry event
// the executor derives from this object always serialize.
export function rewriteRetryPolicy(config, original) {
  const source = isPlainObject(original) ? original : {};
  const nested = isPlainObject(source.backoff) ? source.backoff : {};
  const policy = {};
  for (const [key, value] of Object.entries(source)) {
    if (key === 'backoff') continue;
    if (value === undefined || typeof value === 'function'
      || typeof value === 'symbol' || typeof value === 'bigint') continue;
    if (typeof value === 'number' && !Number.isFinite(value)) continue;
    policy[key] = value;
  }
  policy.mode = 'normal';
  policy.maxRetries = config.maxRetries === 0 ? UNLIMITED_RETRIES : config.maxRetries;
  policy.retryableCodes = Object.freeze([
    ...new Set([...normalizeCodes(source.retryableCodes), ...config.retryableCodes]),
  ]);
  policy.initialDelayMs = finiteOr(source.initialDelayMs, finiteOr(nested.initialDelayMs, config.initialDelayMs));
  policy.maxDelayMs = finiteOr(source.maxDelayMs, finiteOr(nested.maxDelayMs, config.maxDelayMs));
  policy.jitterRatio = finiteOr(source.jitterRatio, finiteOr(nested.jitterRatio, config.jitterRatio));
  if (policy.initialDelayMs > policy.maxDelayMs) policy.initialDelayMs = policy.maxDelayMs;
  return Object.freeze(policy);
}

// A resolved-shape policy built from config alone (no original to preserve).
export function buildRetryPolicy(config) {
  return rewriteRetryPolicy(config, undefined);
}

// Whether a failure code is eligible under this config. The built-in
// executor enforces the same whitelist; this mirrors it for tests/logging.
export function isRetryable(config, code) {
  return config.enabled
    && typeof code === 'string'
    && config.retryableCodes.includes(code.trim().toUpperCase());
}

// Backoff delay before retry number `retry` (1-based), mirroring the
// built-in formula: exponential, capped, symmetric jitter, and a provider
// Retry-After wins when it is within the cap. `random` is injectable.
export function backoffDelayMs(config, retry, { retryAfterMs, random = Math.random } = {}) {
  if (!Number.isInteger(retry) || retry < 1) {
    throw new RangeError('retry must be a positive integer');
  }
  if (typeof retryAfterMs === 'number' && Number.isFinite(retryAfterMs) && retryAfterMs >= 0) {
    return Math.min(retryAfterMs, config.maxDelayMs);
  }
  const exponential = Math.min(
    config.initialDelayMs * 2 ** Math.min(retry - 1, 1024),
    config.maxDelayMs,
  );
  const jittered = exponential * (1 - config.jitterRatio + 2 * config.jitterRatio * random());
  return Math.min(jittered, config.maxDelayMs);
}

// agent/request-error waterfall listener. Registered with { prepend: true }
// so the policy is rewritten before the built-in executor (and any other
// downstream recovery listener) reads it; next() then runs the rest of the
// waterfall unchanged.
export function createRequestErrorListener(config, { log } = {}) {
  return function requestError(payload, next) {
    if (config.enabled && payload && typeof payload === 'object') {
      const policy = rewriteRetryPolicy(config, payload.retryPolicy);
      payload.retryPolicy = policy;
      log?.(`always-retry: retryPolicy overridden (maxRetries=${policy.maxRetries}, codes=${policy.retryableCodes.join(',')})`);
    }
    return next();
  };
}
