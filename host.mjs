import { createRequire } from 'node:module';
import { join } from 'node:path';
import { DEFAULTS, resolveConfig, createRequestErrorListener } from './policy.mjs';

// Resolve shipped APIs from the running installation, including Desktop
// ASAR, so the plugin needs no node_modules of its own.
const installation = process.env.DSH_INSTALL_DIR
  || (process.resourcesPath && join(process.resourcesPath, 'app.asar/dsh/node_modules/@deepseek-ai/dsh'));
if (!installation) {
  throw new Error('dsh-always-retry requires DSH_INSTALL_DIR or the Desktop runtime resource path');
}
const require = createRequire(join(installation, 'package.json'));
const schema = require('@deepseek-ai/schemastery');

export const name = 'always-retry';
export const inject = [];

export const Config = schema.object({
  enabled: schema.boolean().default(DEFAULTS.enabled),
  // 0 = unlimited (effectively unbounded budget; see policy.mjs).
  maxRetries: schema.number().step(1).min(0).default(DEFAULTS.maxRetries),
  retryableCodes: schema.array(schema.string().required()).default([...DEFAULTS.retryableCodes]),
  initialDelayMs: schema.number().min(0).default(DEFAULTS.initialDelayMs),
  maxDelayMs: schema.number().min(0).default(DEFAULTS.maxDelayMs),
  jitterRatio: schema.number().min(0).max(1).default(DEFAULTS.jitterRatio),
});

export function apply(ctx, input) {
  const config = resolveConfig(input);
  if (!config.enabled) {
    ctx.logger.info('always-retry: disabled by config; provider retry policies untouched');
    return;
  }
  // Prepend so the rewritten policy is what the built-in llm-retry executor
  // and downstream recovery listeners see. We never retry by ourselves:
  // counting, durable events, UI and Retry-After stay with the built-in.
  ctx.on('agent/request-error', createRequestErrorListener(config), { prepend: true });
  ctx.logger.info(
    `always-retry: model requests retry ${config.maxRetries === 0 ? 'without limit' : `up to ${config.maxRetries} times`} `
    + `on ${config.retryableCodes.join(', ')} (backoff ${config.initialDelayMs}ms→${config.maxDelayMs}ms, jitter ${config.jitterRatio})`,
  );
}
