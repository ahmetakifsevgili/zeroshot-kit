import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';

const endpoint = 'https://openrouter.ai/api/v1/models';
const maxAge = 86_400_000;

function rate(value) {
  const numeric = typeof value === 'string' && value.trim() ? Number(value) : value;
  return Number.isFinite(numeric) && numeric >= 0 ? numeric : null;
}

function listPrices(models) {
  return Object.fromEntries(models.flatMap(({ id, pricing }) => {
    if (typeof id !== 'string') return [];
    const prompt = rate(pricing?.prompt);
    const completion = rate(pricing?.completion);
    return prompt === null || completion === null ? [] : [[id, {
      prompt, completion, input_cache_read: rate(pricing?.input_cache_read),
    }]];
  }));
}

async function loadPrices(path, now, fetchPrices) {
  const cached = await readFile(path, 'utf8').then(JSON.parse).catch(() => null);
  const age = +now - Date.parse(cached?.at);
  if (age >= 0 && age < maxAge && cached.prices && typeof cached.prices === 'object') return cached;

  const response = await fetchPrices(endpoint, { signal: AbortSignal.timeout(5_000), redirect: 'error' });
  if (!response.ok) throw new Error('OpenRouter pricing failed');
  const { data } = await response.json();
  const catalog = { at: now.toISOString(), prices: listPrices(data) };
  const temporary = `${path}.${randomUUID()}.tmp`;
  try {
    await mkdir(dirname(path), { recursive: true });
    await writeFile(temporary, JSON.stringify(catalog), { flag: 'wx' });
    await rename(temporary, path);
  } catch {
    await rm(temporary, { force: true }).catch(() => {});
  }
  return catalog;
}

export async function estimateRunCost(selection, tokenUsage, runsRoot, {
  now = new Date(), fetchPrices = fetch, postmortem = false,
} = {}) {
  const selected = [selection.worker, selection.acceptance, selection.code];
  const payg = selected.filter((lane) => lane?.billing === 'payg');
  if (!payg.length) return {};
  const unavailable = (costEstimateReason, pricingCollectedAt = null) =>
    ({ estimatedCostUsd: null, pricingCollectedAt, costEstimateReason });
  const models = new Set(payg.map(({ model }) => model));
  if (models.size !== 1 || payg.some(({ provider }) => provider !== 'openrouter')) {
    return unavailable('unsupported-payg-mix');
  }
  const [model] = models;
  const { inputTokens, outputTokens, cacheReadInputTokens = 0 } = tokenUsage ?? {};
  if (tokenUsage?.complete === false ||
      ![inputTokens, outputTokens, cacheReadInputTokens].every((value) => Number.isSafeInteger(value) && value >= 0)) {
    return unavailable('token-usage-unavailable');
  }
  let catalog;
  try {
    catalog = await loadPrices(join(runsRoot, '.cache', 'openrouter-prices.json'), now, fetchPrices);
  } catch {
    return unavailable('pricing-unavailable');
  }
  const price = Object.hasOwn(catalog.prices, model) ? catalog.prices[model] : null;
  const prompt = rate(price?.prompt);
  const completion = rate(price?.completion);
  if (prompt === null || completion === null) return unavailable('model-price-unavailable', catalog.at);
  const cache = rate(price.input_cache_read) ?? prompt;
  const estimatedCostUsd = inputTokens * prompt + outputTokens * completion + cacheReadInputTokens * cache;
  if (!Number.isFinite(estimatedCostUsd)) return unavailable('invalid-estimate', catalog.at);
  return {
    estimatedCostUsd, pricingCollectedAt: catalog.at,
    costEstimateScope: payg.length === selected.length && !postmortem ? 'run' : 'run-tokens-at-payg-rates',
  };
}
