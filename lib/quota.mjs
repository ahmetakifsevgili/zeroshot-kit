import { randomUUID } from 'node:crypto';
import { readFile, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { captureProgram } from './process.mjs';

const quotaRows = ['antigravity', 'antigravity-claude', 'codex', 'claude'];
const quotaTimeoutMs = 110_000;
const rowPattern = /^[a-z][a-z0-9-]*:\s+5h=(?<h5>N\/A|\d+(?:\.\d+)?%)\s+\|\s+weekly=(?<weekly>N\/A|\d+(?:\.\d+)?%)\s+\|\s+reset=(?<reset>N\/A|\d{2}:\d{2})\s+\|\s+status=(?<status>OK|SKIP|UNKNOWN)\s+\|\s+wreset=(?<wreset>N\/A|\d{4}-\d{2}-\d{2} \d{2}:\d{2})(?:\s+\|\s+wleft=(?<wleft>N\/A|(?:\d+d)?(?:\d+h)?(?:\d+m)?))?$/;

export function weeklyResetTime(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}$/.test(value)) return NaN;
  const [year, month, day, hour, minute] = value.split(/[- :]/).map(Number);
  const date = new Date(`${value.replace(' ', 'T')}:00`);
  if (date.getFullYear() !== year || date.getMonth() + 1 !== month || date.getDate() !== day ||
      date.getHours() !== hour || date.getMinutes() !== minute) return NaN;
  return date.getTime();
}

export function fiveHourResetTime(value, at) {
  if (!/^(?:[01]\d|2[0-3]):[0-5]\d$/.test(value ?? '')) return NaN;
  const base = new Date(at);
  const reset = new Date(base);
  const [hour, minute] = value.split(':').map(Number);
  reset.setHours(hour, minute, 0, 0);
  const currentMinute = new Date(base);
  currentMinute.setSeconds(0, 0);
  if (+reset < +currentMinute) reset.setDate(reset.getDate() + 1);
  return +reset;
}

export function freshQuota(collectedAt, now) {
  const age = +now - Date.parse(collectedAt);
  return age >= 0 && age <= 120_000;
}

export function crossedFiveHourReset({ quota, observedAt, collectedAt }) {
  const start = Date.parse(observedAt);
  const end = Date.parse(collectedAt);
  return Object.values(quota).some(({ reset }) => {
    const time = fiveHourResetTime(reset, start);
    return start <= time && time <= end;
  });
}

export function sampleQuota(before, after, rowName) {
  const result = { five: null, week: null };
  const first = before.quota[rowName];
  const last = after.quota[rowName];
  const start = Date.parse(before.collectedAt);
  const end = Date.parse(after.collectedAt);
  if (first?.status !== 'OK' || !['OK', 'SKIP'].includes(last?.status) ||
      !(Date.parse(after.observedAt) >= start) || !(end > start) ||
      !freshQuota(after.observedAt, end)) return result;

  const delta = (initial, current, firstReset, lastReset) =>
    firstReset === lastReset && end < firstReset &&
    [initial, current].every((value) => Number.isFinite(value) && value >= 0 && value <= 100) &&
    current >= initial ? Number((current - initial).toFixed(3)) : null;
  result.five = delta(first.h5, last.h5,
    fiveHourResetTime(first.reset, Date.parse(before.observedAt ?? before.collectedAt)),
    fiveHourResetTime(last.reset, Date.parse(after.observedAt)));
  result.week = delta(first.weekly, last.weekly, weeklyResetTime(first.wreset), weeklyResetTime(last.wreset));
  return result;
}

function remainingHours(value) {
  const parts = /^(?:(\d+)d)?(?:(\d+)h)?(?:(\d+)m)?$/.exec(value ?? '');
  if (!parts?.[0]) return null;
  const [, days = 0, hours = 0, minutes = 0] = parts;
  const result = Number(days) * 24 + Number(hours) + Number(minutes) / 60;
  return Number.isFinite(result) ? result : null;
}

function unknown(row = null) {
  return { row, h5: null, weekly: null, reset: null, status: 'UNKNOWN', wreset: null, wleftHours: null };
}

export function parseQuota(text) {
  const rows = new Map(quotaRows.map((name) => [name, unknown()]));
  const seen = new Set();
  for (const line of text.replace(/^\uFEFF/, '').split(/\r?\n/)) {
    const row = line.trim();
    const name = /^([a-z][a-z0-9-]*):/.exec(row)?.[1];
    if (!name) continue;
    const fields = rowPattern.exec(row)?.groups;
    if (seen.has(name) || !fields) {
      rows.set(name, unknown());
    } else {
      const { reset, status, wreset, wleft } = fields;
      const h5 = Number.parseFloat(fields.h5);
      const weekly = Number.parseFloat(fields.weekly);
      const validReset = reset === 'N/A' ? h5 === 0 : /^(?:[01]\d|2[0-3]):[0-5]\d$/.test(reset);
      const wleftHours = remainingHours(wleft);
      const valid = status !== 'UNKNOWN' && h5 <= 100 && weekly <= 100 && validReset &&
        (Number.isFinite(weeklyResetTime(wreset)) || (status === 'SKIP' && wreset === 'N/A')) &&
        (wleft === undefined || wleft === 'N/A' || wleftHours !== null);
      rows.set(name, valid ? {
        row, h5, weekly, reset: reset === 'N/A' ? null : reset, status,
        wreset: wreset === 'N/A' ? null : wreset, wleftHours,
      } : unknown(row));
    }
    seen.add(name);
  }
  return Object.fromEntries(rows);
}

export function quotaCachePath(env = process.env) {
  return env.ZS_QUOTA_CACHE || join(tmpdir(), 'zs-kit-quota-cache.json');
}

async function readCache(path) {
  try {
    const cache = JSON.parse((await readFile(path, 'utf8')).replace(/^﻿/, ''));
    return typeof cache?.savedAt === 'string' && typeof cache?.text === 'string' ? cache : null;
  } catch {
    return null;
  }
}

async function writeCache(path, entry) {
  const temp = `${path}.${process.pid}.${randomUUID()}.tmp`;
  try {
    await writeFile(temp, JSON.stringify(entry));
    await rename(temp, path);
  } catch {
    await rm(temp, { force: true }).catch(() => {});
  }
}

// A reading is degraded when a row the last good cache had usable is now UNKNOWN.
// Without a good cache, a reading with no usable row at all is degraded.
function degradedReading(quota, previous) {
  if (!previous) return Object.values(quota).every(({ status }) => status === 'UNKNOWN');
  const baseline = parseQuota(previous.text);
  return Object.entries(baseline).some(([name, row]) => row.status !== 'UNKNOWN' && (quota[name]?.status ?? 'UNKNOWN') === 'UNKNOWN');
}

export async function readQuota({
  quotaCmd, timeoutMs = quotaTimeoutMs, cacheSec = 0, cachePath = quotaCachePath(), now = new Date(),
}, capture = captureProgram) {
  const ttlMs = cacheSec * 1000;
  const nowMs = +now;
  const previous = ttlMs > 0 ? await readCache(cachePath) : null;
  if (previous) {
    const age = nowMs - Date.parse(previous.savedAt);
    if (age >= 0 && age < ttlMs) return parseQuota(previous.text);
  }
  const text = await capture(quotaCmd, [], { timeout: Math.min(timeoutMs, quotaTimeoutMs) });
  const quota = parseQuota(text);
  if (ttlMs > 0 && !degradedReading(quota, previous)) {
    await writeCache(cachePath, { savedAt: new Date(nowMs).toISOString(), text });
  }
  return quota;
}
