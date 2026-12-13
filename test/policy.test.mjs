import test from 'node:test';
import assert from 'node:assert/strict';
import {
  DEFAULTS,
  UNLIMITED_RETRIES,
  resolveConfig,
  buildRetryPolicy,
  isRetryable,
  backoffDelayMs,
  createRequestErrorListener,
} from '../policy.mjs';

test('defaults are unlimited with the transient-error whitelist', () => {
  const config = resolveConfig();
  assert.equal(config.enabled, true);
  assert.equal(config.maxRetries, 0);
  assert.deepEqual([...config.retryableCodes], [
    'EMPTY_RESPONSE', 'RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT',
    'PI_AI_ERROR', 'UNKNOWN', 'STREAM_CLOSED',
  ]);
  const policy = buildRetryPolicy(config);
  assert.equal(policy.mode, 'normal');
  assert.equal(policy.maxRetries, UNLIMITED_RETRIES);
  assert.ok(policy.maxRetries > 5, 'budget far beyond the built-in default of 5');
});

test('finite maxRetries is passed through; 0 means unlimited', () => {
  assert.equal(buildRetryPolicy(resolveConfig({ maxRetries: 50 })).maxRetries, 50);
  assert.equal(buildRetryPolicy(resolveConfig({ maxRetries: 0 })).maxRetries, UNLIMITED_RETRIES);
});

test('only whitelisted codes are retryable; auth/parameter errors are not', () => {
  const config = resolveConfig();
  for (const code of ['RATE_LIMIT', 'SERVER', 'TIMEOUT', 'TRANSPORT', 'EMPTY_RESPONSE', 'PI_AI_ERROR', 'UNKNOWN', 'STREAM_CLOSED', ' rate_limit ']) {
    assert.equal(isRetryable(config, code), true, code);
  }
  for (const code of ['AUTH', 'MISSING_CREDENTIAL', 'INVALID_REQUEST', 'PROTOCOL', 'CONTEXT_OVERFLOW', 'QUOTA', '', undefined, null]) {
    assert.equal(isRetryable(config, code), false, String(code));
  }
  assert.equal(isRetryable(resolveConfig({ enabled: false }), 'SERVER'), false);
});

test('generic relay upstream_error codes retry with unlimited budget by default', async () => {
  // Regression: `upstream_error: Upstream request failed` from a relay is
  // classified PI_AI_ERROR by DSH (UNKNOWN/STREAM_CLOSED on other adapters);
  // 0.1.0's whitelist missed it, so the turn failed with no retry at all.
  const config = resolveConfig();
  for (const code of ['PI_AI_ERROR', 'UNKNOWN', 'STREAM_CLOSED']) {
    assert.equal(isRetryable(config, code), true, code);
  }
  const listener = createRequestErrorListener(config);
  const payload = {
    retryPolicy: { mode: 'normal', maxRetries: 5 },
    failure: { code: 'PI_AI_ERROR', message: 'upstream_error: Upstream request failed' },
  };
  await listener(payload, async () => ({ kind: 'retry' }));
  assert.equal(payload.retryPolicy.maxRetries, UNLIMITED_RETRIES);
  for (const code of ['PI_AI_ERROR', 'UNKNOWN', 'STREAM_CLOSED']) {
    assert.ok(payload.retryPolicy.retryableCodes.includes(code), code);
  }
});

test('custom retryableCodes replace the whitelist and are normalized', () => {
  const config = resolveConfig({ retryableCodes: ['server', 'QUOTA', 'SERVER'] });
  assert.deepEqual([...config.retryableCodes], ['SERVER', 'QUOTA']);
  assert.equal(isRetryable(config, 'RATE_LIMIT'), false);
  assert.equal(isRetryable(config, 'QUOTA'), true);
});

test('config validation rejects bad shapes', () => {
  assert.throws(() => resolveConfig(null), TypeError);
  assert.throws(() => resolveConfig({ nope: 1 }), /unknown key/);
  assert.throws(() => resolveConfig({ enabled: 'yes' }), TypeError);
  assert.throws(() => resolveConfig({ maxRetries: -1 }), RangeError);
  assert.throws(() => resolveConfig({ maxRetries: 1.5 }), TypeError);
  assert.throws(() => resolveConfig({ retryableCodes: [] }), TypeError);
  assert.throws(() => resolveConfig({ retryableCodes: [''] }), TypeError);
  assert.throws(() => resolveConfig({ jitterRatio: 2 }), RangeError);
  assert.throws(() => resolveConfig({ initialDelayMs: 5000, maxDelayMs: 1000 }), RangeError);
});

test('backoff grows exponentially, caps at maxDelayMs, jitter stays in band', () => {
  const config = resolveConfig({ initialDelayMs: 1000, maxDelayMs: 60000, jitterRatio: 0.2 });
  const noJitter = () => 0.5; // jitter factor exactly 1
  assert.equal(backoffDelayMs(config, 1, { random: noJitter }), 1000);
  assert.equal(backoffDelayMs(config, 2, { random: noJitter }), 2000);
  assert.equal(backoffDelayMs(config, 3, { random: noJitter }), 4000);
  assert.equal(backoffDelayMs(config, 20, { random: noJitter }), 60000);
  assert.equal(backoffDelayMs(config, 1000, { random: noJitter }), 60000);
  for (const r of [0, 0.25, 0.75, 1]) {
    const delay = backoffDelayMs(config, 3, { random: () => r });
    assert.ok(delay >= 4000 * 0.8 - 1e-9 && delay <= Math.min(4000 * 1.2, 60000) + 1e-9, `jitter band r=${r}: ${delay}`);
  }
  assert.throws(() => backoffDelayMs(config, 0), RangeError);
});

test('Retry-After is honored up to the cap', () => {
  const config = resolveConfig({ maxDelayMs: 60000 });
  assert.equal(backoffDelayMs(config, 1, { retryAfterMs: 30000 }), 30000);
  assert.equal(backoffDelayMs(config, 1, { retryAfterMs: 3600000 }), 60000);
  assert.equal(backoffDelayMs(config, 1, { retryAfterMs: 0 }), 0);
});

test('listener rewrites payload.retryPolicy then delegates to next()', async () => {
  const listener = createRequestErrorListener(resolveConfig());
  const payload = { retryPolicy: { mode: 'normal', maxRetries: 5 }, failure: { code: 'SERVER' } };
  let nextCalls = 0;
  const result = await listener(payload, async () => { nextCalls += 1; return { kind: 'retry' }; });
  assert.equal(nextCalls, 1);
  assert.deepEqual(result, { kind: 'retry' });
  assert.equal(payload.retryPolicy.mode, 'normal');
  assert.equal(payload.retryPolicy.maxRetries, UNLIMITED_RETRIES);
  assert.deepEqual(payload.retryPolicy.retryableCodes, [...DEFAULTS.retryableCodes]);
  assert.deepEqual(payload.retryPolicy.backoff, {
    initialDelayMs: DEFAULTS.initialDelayMs,
    maxDelayMs: DEFAULTS.maxDelayMs,
    jitterRatio: DEFAULTS.jitterRatio,
  });
});

test('listener overrides even an always-mode provider policy with the whitelist', async () => {
  // mode:'always' would retry AUTH forever; the plugin constrains it.
  const listener = createRequestErrorListener(resolveConfig({ maxRetries: 10 }));
  const payload = { retryPolicy: { mode: 'always' } };
  await listener(payload, async () => ({ kind: 'retry' }));
  assert.equal(payload.retryPolicy.mode, 'normal');
  assert.equal(payload.retryPolicy.maxRetries, 10);
});

test('disabled listener leaves the payload untouched but still delegates', async () => {
  const listener = createRequestErrorListener(resolveConfig({ enabled: false }));
  const original = { mode: 'normal', maxRetries: 5 };
  const payload = { retryPolicy: original };
  let nextCalls = 0;
  await listener(payload, async () => { nextCalls += 1; });
  assert.equal(nextCalls, 1);
  assert.equal(payload.retryPolicy, original);
});
