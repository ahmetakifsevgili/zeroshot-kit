import { readFile } from 'node:fs/promises';
import { delimiter, dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const defaultConfig = fileURLToPath(new URL('../zs-kit.config.json', import.meta.url));
export const codexShimDir = fileURLToPath(new URL('../shims/codex', import.meta.url));
export const defaultMaxIterations = Object.freeze({ small: 3, normal: 5, critical: 8 });
const riskLevels = ['small', 'normal', 'critical'];

export async function readJson(path) {
  return JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
}

const nonempty = (value) => typeof value === 'string' && value.trim().length > 0;
const positiveInteger = (value, max = Number.MAX_SAFE_INTEGER) =>
  Number.isSafeInteger(value) && value >= 1 && value <= max;

function validThresholds(value) {
  return value === undefined || (value && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([key, limit]) => ['h5', 'weekly'].includes(key) &&
      Number.isFinite(limit) && limit >= 0 && limit <= 100));
}

function validMaxIterations(value) {
  return value === undefined || (value && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([key, limit]) => riskLevels.includes(key) && positiveInteger(limit, 10)));
}

function validConnections(value) {
  return value && typeof value === 'object' && !Array.isArray(value) &&
    Object.entries(value).every(([key, fields]) => nonempty(key) && Array.isArray(fields) && fields.length > 0 &&
      fields.every((field) => typeof field === 'string' && /^[A-Za-z_][A-Za-z0-9_]{0,127}$/.test(field)) &&
      new Set(fields).size === fields.length);
}

function validHarnessArgs(value) {
  return value === undefined || (Array.isArray(value) && value.length <= 8 &&
    value.every((arg) => typeof arg === 'string' && arg.length >= 1 && arg.length <= 200 &&
      !['--dangerously-skip-permissions', '--allow-dangerously-skip-permissions'].includes(arg)));
}

function validLane(lane) {
  if (!lane || !['id', 'harness', 'provider', 'model', 'family'].every((key) => nonempty(lane[key])) ||
      typeof lane.enabled !== 'boolean' || !Array.isArray(lane.roles) ||
      lane.roles.some((role) => !['worker', 'reviewer'].includes(role)) ||
      !['subscription', 'payg'].includes(lane.billing ?? 'subscription') ||
      !validThresholds(lane.thresholds) || (lane.priority !== undefined && !Number.isFinite(lane.priority)) ||
      (lane.tier !== undefined && !positiveInteger(lane.tier, 3)) ||
      (lane.strong !== undefined && typeof lane.strong !== 'boolean') ||
      (lane.connections !== undefined && !validConnections(lane.connections)) ||
      !validHarnessArgs(lane.harnessArgs) || !validHarnessArgs(lane.reviewerHarnessArgs) ||
      ['contextWindow', 'maxTokens'].some((key) => lane[key] != null && !positiveInteger(lane[key], 10_000_000))) {
    return false;
  }
  if (lane.billing !== 'payg') return nonempty(lane.quotaRow);
  return lane.quotaRow == null && validConnections(lane.connections) && Object.keys(lane.connections).length > 0;
}

export async function readConfig(path) {
  const config = await readJson(path);
  for (const key of ['zeroshotCmd', 'quotaCmd', 'zeroshotConfigDir', 'zeroshotStateDir']) {
    if (!nonempty(config?.[key])) throw new Error(`Config alanı gerekli: ${key}`);
    config[key] = resolve(dirname(path), config[key]);
  }
  const extraPath = config.extraPath ?? (config.mingitDir === undefined ? [] : [config.mingitDir]);
  if (!Array.isArray(extraPath) || !extraPath.every(nonempty)) throw new Error('Config extraPath alanı geçersiz');
  config.extraPath = extraPath.map((entry) => resolve(dirname(path), entry));
  if (!Array.isArray(config.lanes) || !config.lanes.every(validLane) ||
      new Set(config.lanes.map(({ id }) => id)).size !== config.lanes.length) {
    throw new Error('Config lanes alanı geçersiz');
  }
  if (!validThresholds(config.thresholds)) throw new Error('Config thresholds alanı geçersiz');
  if (config.postmortem !== undefined && typeof config.postmortem !== 'boolean') {
    throw new Error('Config postmortem alanı boolean olmalı');
  }
  config.codexExitShim ??= false;
  if (typeof config.codexExitShim !== 'boolean') throw new Error('Config codexExitShim alanı boolean olmalı');
  config.escalate ??= false;
  if (typeof config.escalate !== 'boolean') throw new Error('Config escalate alanı boolean olmalı');
  config.councilAuto ??= true;
  if (typeof config.councilAuto !== 'boolean') throw new Error('Config councilAuto alanı boolean olmalı');
  config.stuckDetector ??= 'off';
  if (!['off', 'observe'].includes(config.stuckDetector)) {
    throw new Error('Config stuckDetector alanı off veya observe olmalı');
  }
  if (config.quotaTimeoutMs !== undefined && !positiveInteger(config.quotaTimeoutMs, 2_147_483_647)) {
    throw new Error('Config quotaTimeoutMs alanı geçersiz');
  }
  config.quotaCacheSec ??= 90;
  if (!Number.isSafeInteger(config.quotaCacheSec) || config.quotaCacheSec < 0 || config.quotaCacheSec > 3600) {
    throw new Error('Config quotaCacheSec alanı 0..3600 tam sayı olmalı');
  }
  config.maxParallelRuns ??= 2;
  config.maxParallelPerLane ??= 1;
  for (const key of ['maxParallelRuns', 'maxParallelPerLane']) {
    if (!positiveInteger(config[key])) throw new Error(`Config ${key} alanı pozitif bir tamsayı olmalı`);
  }
  if (!validMaxIterations(config.maxIterations)) {
    throw new Error('Config maxIterations alanı 1..10 tam sayı olmalı');
  }
  config.maxIterations = { ...defaultMaxIterations, ...config.maxIterations };
  if (!['subscription-only', 'allow-payg'].includes(config.reviewerPolicy ?? 'subscription-only')) {
    throw new Error('reviewerPolicy subscription-only veya allow-payg olmalı');
  }
  workerPolicy(config);
  return config;
}

export function workerPolicy(config, override) {
  const value = override ?? config.workerPolicy ?? 'subscription-first';
  if (!['subscription-first', 'payg-first'].includes(value)) {
    throw new Error('workerPolicy subscription-first veya payg-first olmalı');
  }
  return value;
}

export function stuckDetectorMode(config, override) {
  const value = override ?? config?.stuckDetector ?? 'off';
  if (!['off', 'observe'].includes(value)) {
    throw new Error('stuckDetector off veya observe olmalı');
  }
  return value;
}

export function zeroshotEnv(config, baseEnv = process.env) {
  const env = { ...baseEnv };
  const pathKey = Object.keys(env).find((key) =>
    process.platform === 'win32' ? key.toUpperCase() === 'PATH' : key === 'PATH') ?? 'PATH';
  const shimDirs = config.codexExitShim === true ? [codexShimDir] : [];
  env[pathKey] = [...shimDirs, ...config.extraPath, env[pathKey]].filter(Boolean).join(delimiter);
  env.ZEROSHOT_CONFIG_DIR = config.zeroshotConfigDir;
  env.ZEROSHOT_STATE_DIR = config.zeroshotStateDir;
  return env;
}
