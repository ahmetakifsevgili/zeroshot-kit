import * as crypto from 'node:crypto';
import { appendFile, mkdir, open, readFile, readdir, rm, stat } from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export const SCHEMA = 'team-event/1';
export const DEFAULT_LEDGER_PATH = 'D:\\devhome\\team-ledger\\events.jsonl';
export const TASK_ID_RE = /^T-\d{8}-\d{6}-[0-9a-f]{4}$/;
const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,9})?Z$/;

export const SOURCES = new Set([
  'dispatch', 'zeroshot', 'batch', 'accept', 'council', 'scan', 'improve', 'learn', 'manual',
]);
export const STATES = new Set([
  'submitted', 'working', 'input_required', 'completed', 'failed', 'canceled', 'rejected',
]);
export const TERMINAL_STATES = new Set(['completed', 'failed', 'canceled', 'rejected']);
export const RISKS = new Set(['small', 'normal', 'critical']);
export const PHASES = new Set(['proposed', 'approved', 'queued', 'verifying', 'blocked', 'worker_done', 'stuck_observed']);

const ALLOWED_FIELDS = new Set([
  'schema', 'event_id', 'ts', 'task_id', 'parent_id', 'run_id', 'source', 'state', 'title',
  'project', 'cwd', 'lane', 'risk', 'quota', 'tokens', 'duration_s', 'result_ref', 'summary',
  'brain_records', 'lesson_ids', 'phase', 'attempt', 'idempotency_key', 'base_sha', 'approval', 'needs',
  'trace_id', 'span_id', 'parent_span_id', 'duration_ms', 'turns', 'quota_delta',
]);

const ALLOWED_TRANSITIONS = {
  submitted: new Set(['submitted', 'working', 'input_required', 'failed', 'canceled', 'rejected']),
  working: new Set(['working', 'input_required', 'completed', 'failed', 'canceled', 'rejected']),
  input_required: new Set(['working', 'input_required', 'completed', 'failed', 'canceled', 'rejected']),
  completed: new Set(),
  failed: new Set(),
  canceled: new Set(),
  rejected: new Set(),
};

const LOCK_RETRY_MS = 50;
const LOCK_TIMEOUT_MS = 20_000;
const STALE_LOCK_MS = 30_000;

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isValidUtcIso(ts) {
  if (typeof ts !== 'string' || !TS_RE.test(ts)) return false;
  const ms = Date.parse(ts);
  if (!Number.isFinite(ms)) return false;
  return new Date(ms).toISOString().startsWith(ts.slice(0, 19));
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function truncate(text, max) {
  if (typeof text !== 'string') return '';
  return text.length <= max ? text : text.slice(0, max);
}

export function isValidTaskId(value) {
  return typeof value === 'string' && TASK_ID_RE.test(value);
}

export function newTaskId(now = new Date(), random = crypto) {
  const d = now instanceof Date ? now : new Date(now);
  const pad = (n, len = 2) => String(n).padStart(len, '0');
  const date = `${pad(d.getUTCFullYear(), 4)}${pad(d.getUTCMonth() + 1)}${pad(d.getUTCDate())}`;
  const time = `${pad(d.getUTCHours())}${pad(d.getUTCMinutes())}${pad(d.getUTCSeconds())}`;
  const hex = random.randomBytes(2).toString('hex').toLowerCase();
  return `T-${date}-${time}-${hex}`;
}

export function validateEvent(obj) {
  const errors = [];
  if (!isPlainObject(obj)) {
    return { ok: false, errors: ['event must be a plain object'] };
  }

  if (obj.schema !== SCHEMA) {
    errors.push(`schema must be "${SCHEMA}"`);
  }
  if (typeof obj.event_id !== 'string' || !obj.event_id.trim()) {
    errors.push('event_id must be a non-empty string');
  }
  if (!isValidUtcIso(obj.ts)) {
    errors.push('ts must be a valid UTC ISO-8601 string ending with Z');
  }
  if (!isValidTaskId(obj.task_id)) {
    errors.push('task_id must match T-YYYYMMDD-HHMMSS-xxxx');
  }
  if (!SOURCES.has(obj.source)) {
    errors.push(`source must be one of: ${[...SOURCES].join(', ')}`);
  }
  if (!STATES.has(obj.state)) {
    errors.push(`state must be one of: ${[...STATES].join(', ')}`);
  }
  if (typeof obj.title !== 'string' || !obj.title.trim() || obj.title.length > 120) {
    errors.push('title must be a non-empty string with length <= 120');
  }

  if (obj.parent_id !== undefined && !isValidTaskId(obj.parent_id)) {
    errors.push('parent_id must match T-YYYYMMDD-HHMMSS-xxxx');
  }
  if (obj.run_id !== undefined && (typeof obj.run_id !== 'string' || !obj.run_id.trim())) {
    errors.push('run_id must be a non-empty string');
  }
  for (const field of ['project', 'cwd', 'lane', 'result_ref', 'idempotency_key', 'base_sha', 'needs']) {
    if (obj[field] !== undefined && typeof obj[field] !== 'string') {
      errors.push(`${field} must be a string`);
    }
  }
  if (obj.risk !== undefined && !RISKS.has(obj.risk)) {
    errors.push(`risk must be one of: ${[...RISKS].join(', ')}`);
  }
  if (obj.phase !== undefined && !PHASES.has(obj.phase)) {
    errors.push(`phase must be one of: ${[...PHASES].join(', ')}`);
  }
  if (obj.summary !== undefined && (typeof obj.summary !== 'string' || obj.summary.length > 300)) {
    errors.push('summary must be a string with length <= 300');
  }
  if (obj.duration_s !== undefined && (typeof obj.duration_s !== 'number' || !Number.isFinite(obj.duration_s) || obj.duration_s < 0)) {
    errors.push('duration_s must be a non-negative finite number');
  }
  if (obj.brain_records !== undefined && (typeof obj.brain_records !== 'number' || !Number.isFinite(obj.brain_records) || obj.brain_records < 0)) {
    errors.push('brain_records must be a non-negative finite number');
  }
  if (obj.attempt !== undefined && (!Number.isInteger(obj.attempt) || obj.attempt < 1)) {
    errors.push('attempt must be an integer >= 1');
  }
  for (const [field, pattern] of [['trace_id', /^[0-9a-f]{32}$/], ['span_id', /^[0-9a-f]{16}$/], ['parent_span_id', /^[0-9a-f]{16}$/]]) {
    if (obj[field] !== undefined && (typeof obj[field] !== 'string' || !pattern.test(obj[field]))) errors.push(`${field} has invalid format`);
  }
  for (const field of ['duration_ms', 'turns']) {
    if (obj[field] !== undefined && (!Number.isSafeInteger(obj[field]) || obj[field] < 0)) errors.push(`${field} must be a non-negative integer`);
  }
  if (obj.quota_delta !== undefined && (!isPlainObject(obj.quota_delta) ||
      Object.keys(obj.quota_delta).some((key) => !['five', 'week'].includes(key)) ||
      Object.values(obj.quota_delta).some((value) => typeof value !== 'number' || !Number.isFinite(value)))) {
    errors.push('quota_delta must be an object with optional numeric five and week');
  }
  if (obj.lesson_ids !== undefined && (!Array.isArray(obj.lesson_ids) || !obj.lesson_ids.every((id) => typeof id === 'string'))) {
    errors.push('lesson_ids must be an array of strings');
  }
  if (obj.quota !== undefined) {
    if (!isPlainObject(obj.quota) ||
        typeof obj.quota.row !== 'string' || !obj.quota.row.trim() ||
        typeof obj.quota.h5 !== 'number' || !Number.isFinite(obj.quota.h5) ||
        typeof obj.quota.weekly !== 'number' || !Number.isFinite(obj.quota.weekly)) {
      errors.push('quota must be { row: string, h5: number, weekly: number }');
    }
  }
  if (obj.tokens !== undefined) {
    if (!isPlainObject(obj.tokens) ||
        typeof obj.tokens.input !== 'number' || !Number.isFinite(obj.tokens.input) || obj.tokens.input < 0 ||
        typeof obj.tokens.output !== 'number' || !Number.isFinite(obj.tokens.output) || obj.tokens.output < 0) {
      errors.push('tokens must be { input: number, output: number }');
    }
  }
  if (obj.approval !== undefined) {
    if (!isPlainObject(obj.approval) ||
        (obj.approval.by !== 'owner' && obj.approval.by !== 'lead') ||
        typeof obj.approval.scope_sha256 !== 'string' ||
        typeof obj.approval.note !== 'string') {
      errors.push('approval must be { by: "owner"|"lead", scope_sha256: string, note: string }');
    }
  }

  return { ok: errors.length === 0, errors };
}

function readEnvVar(env, name) {
  if (!env || typeof env !== 'object') return undefined;
  if (env[name] !== undefined) return env[name];
  if (process.platform === 'win32') {
    const upper = name.toUpperCase();
    for (const [key, value] of Object.entries(env)) {
      if (key.toUpperCase() === upper) return value;
    }
  }
  return undefined;
}

export function ledgerPath(env = process.env) {
  const raw = readEnvVar(env, 'TEAM_LEDGER');
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.toLowerCase() === 'off') return null;
    if (trimmed.length > 0) return trimmed;
  }
  return DEFAULT_LEDGER_PATH;
}

export function resolveLedgerEnv(env) {
  const explicit = readEnvVar(env, 'TEAM_LEDGER');
  if (explicit !== undefined) return env;
  const globalVal = readEnvVar(process.env, 'TEAM_LEDGER');
  if (globalVal !== undefined) return { ...(env ?? {}), TEAM_LEDGER: globalVal };
  if (process.execArgv.includes('--test')) return { ...(env ?? {}), TEAM_LEDGER: 'off' };
  return env ?? process.env;
}

export function extractWorkerQuota(quota, workerLane) {
  const row = workerLane?.quotaRow;
  if (typeof row !== 'string' || !row) return undefined;
  const entry = quota?.[row];
  if (!entry || !Number.isFinite(entry.h5) || !Number.isFinite(entry.weekly)) return undefined;
  return { row, h5: entry.h5, weekly: entry.weekly };
}

export function extractTokens(tokenUsage) {
  if (!isPlainObject(tokenUsage)) return undefined;
  const input = tokenUsage.inputTokens ?? tokenUsage.input;
  const output = tokenUsage.outputTokens ?? tokenUsage.output;
  if (typeof input === 'number' && Number.isFinite(input) && input >= 0 &&
      typeof output === 'number' && Number.isFinite(output) && output >= 0) {
    return { input, output };
  }
  return undefined;
}

function sanitizeEvent(partial, now) {
  const base = isPlainObject(partial) ? partial : {};
  const timestamp = now instanceof Date ? now : new Date(now ?? Date.now());
  const event = {
    schema: base.schema ?? SCHEMA,
    event_id: base.event_id ?? crypto.randomUUID(),
    ts: base.ts ?? timestamp.toISOString(),
  };
  for (const [key, value] of Object.entries(base)) {
    if (key === 'schema' || key === 'event_id' || key === 'ts') continue;
    if (!ALLOWED_FIELDS.has(key) || value === undefined) continue;
    if (key === 'tokens' && isPlainObject(value)) {
      event.tokens = { input: value.input, output: value.output };
    } else if (key === 'quota' && isPlainObject(value)) {
      event.quota = { row: value.row, h5: value.h5, weekly: value.weekly };
    } else if (key === 'quota_delta' && isPlainObject(value)) {
      event.quota_delta = { ...value };
    } else if (key === 'approval' && isPlainObject(value)) {
      event.approval = { by: value.by, scope_sha256: value.scope_sha256, note: value.note };
    } else {
      event[key] = value;
    }
  }
  return event;
}

export async function appendEvent(partial, { env = process.env, now, path, fs: fsImpl, lockTimeoutMs = LOCK_TIMEOUT_MS } = {}) {
  const fsOps = {
    mkdir: fsImpl?.mkdir ?? mkdir,
    open: fsImpl?.open ?? open,
    stat: fsImpl?.stat ?? stat,
    rm: fsImpl?.rm ?? fsImpl?.unlink ?? rm,
    appendFile: fsImpl?.appendFile ?? appendFile,
    readdir: fsImpl?.readdir ?? readdir,
    readFile: fsImpl?.readFile ?? readFile,
  };
  let lockPath = null;
  let lockAcquired = false;
  try {
    const targetPath = path !== undefined ? path : ledgerPath(env);
    if (!targetPath || (typeof targetPath === 'string' && targetPath.trim().toLowerCase() === 'off')) {
      return { ok: true };
    }
    const event = sanitizeEvent(partial, now);
    const validation = validateEvent(event);
    if (!validation.ok) {
      return { ok: false, warning: `Invalid ledger event: ${validation.errors.join('; ')}` };
    }

    await fsOps.mkdir(dirname(targetPath), { recursive: true });
    lockPath = `${targetPath}.lock`;
    const deadline = Date.now() + lockTimeoutMs;
    const line = `${JSON.stringify(event)}\n`;
    const spoolOnTimeout = async () => {
      const spoolPath = `${targetPath}.spool-${process.pid}-${crypto.randomBytes(4).toString('hex')}.jsonl`;
      try {
        const handle = await fsOps.open(spoolPath, 'wx');
        try {
          await handle.writeFile(line, 'utf8');
        } finally {
          await handle.close();
        }
        return { ok: true, warning: 'spooled: lock busy' };
      } catch (error) {
        return { ok: false, warning: `Timed out waiting for ledger lock; spool write failed: ${error?.message ?? String(error)}` };
      }
    };

    while (!lockAcquired) {
      try {
        const handle = await fsOps.open(lockPath, 'wx');
        try {
          await handle.writeFile(`${process.pid}\n`, 'utf8');
        } finally {
          await handle.close();
        }
        lockAcquired = true;
      } catch (error) {
        if (error?.code !== 'EEXIST') {
          return { ok: false, warning: `Ledger lock error: ${error?.message ?? String(error)}` };
        }
        if (Date.now() >= deadline) {
          return await spoolOnTimeout();
        }
        try {
          const info = await fsOps.stat(lockPath);
          if (Date.now() - info.mtimeMs > STALE_LOCK_MS) {
            let removed = false;
            try {
              await fsOps.rm(lockPath, { force: true });
              removed = true;
            } catch {
              removed = false;
            }
            if (Date.now() >= deadline) {
              return await spoolOnTimeout();
            }
            if (removed) continue;
          }
        } catch {
          if (Date.now() >= deadline) {
            return await spoolOnTimeout();
          }
          // Lock vanished between EEXIST and stat; retry immediately.
          continue;
        }
        if (Date.now() >= deadline) {
          return await spoolOnTimeout();
        }
        await sleep(LOCK_RETRY_MS);
      }
    }

    const spoolPrefix = `${basename(targetPath)}.spool-`;
    let spoolNames = [];
    try {
      spoolNames = (await fsOps.readdir(dirname(targetPath)))
        .filter((name) => name.startsWith(spoolPrefix) && name.endsWith('.jsonl'))
        .sort();
    } catch { /* A missing or unreadable spool directory does not prevent this append. */ }
    for (const name of spoolNames) {
      const spoolPath = join(dirname(targetPath), name);
      try {
        const spoolText = await fsOps.readFile(spoolPath, 'utf8');
        await fsOps.appendFile(targetPath, spoolText, { encoding: 'utf8' });
        await fsOps.rm(spoolPath, { force: true });
      } catch { /* Leave unreadable or unmergeable spool files for a later writer. */ }
    }
    await fsOps.appendFile(targetPath, line, { encoding: 'utf8' });
    return { ok: true };
  } catch (error) {
    return { ok: false, warning: `Ledger write failed: ${error?.message ?? String(error)}` };
  } finally {
    if (lockAcquired && lockPath) {
      await fsOps.rm(lockPath, { force: true }).catch(() => {});
    }
  }
}

export async function readEvents(path) {
  const contents = [];
  try {
    contents.push(await readFile(path, 'utf8'));
  } catch (error) {
    if (error?.code !== 'ENOENT') throw error;
  }
  const prefix = `${basename(path)}.spool-`;
  let spoolNames = [];
  try {
    spoolNames = (await readdir(dirname(path)))
      .filter((name) => name.startsWith(prefix) && name.endsWith('.jsonl'))
      .sort();
  } catch { /* Missing directory means there are no readable ledger entries. */ }
  for (const name of spoolNames) {
    try { contents.push(await readFile(join(dirname(path), name), 'utf8')); } catch { /* Skip unreadable spools. */ }
  }
  const events = [];
  const seen = new Set();
  let invalid = 0;

  for (const content of contents) {
    const normalized = content.replace(/^\uFEFF/, '');
    const lines = normalized.split(/\r?\n/);
    if (lines.length > 0 && lines[lines.length - 1] === '') lines.pop();
    for (const rawLine of lines) {
      if (!rawLine.trim()) continue;
      let parsed;
      try {
        parsed = JSON.parse(rawLine);
      } catch {
        invalid += 1;
        continue;
      }
      const { ok } = validateEvent(parsed);
      if (!ok) {
        invalid += 1;
        continue;
      }
      if (seen.has(parsed.event_id)) continue;
      seen.add(parsed.event_id);
      events.push(parsed);
    }
  }
  return { events, invalid };
}

export function foldTasks(events) {
  const byId = new Map();

  for (const ev of events) {
    const existing = byId.get(ev.task_id);
    if (!existing) {
      byId.set(ev.task_id, {
        task_id: ev.task_id,
        state: ev.state,
        phase: ev.phase ?? null,
        title: ev.title,
        source: ev.source,
        parent_id: ev.parent_id ?? null,
        run_id: ev.run_id ?? null,
        lane: ev.lane ?? null,
        first_ts: ev.ts,
        last_ts: ev.ts,
        needs: ev.state === 'input_required' ? (ev.needs ?? null) : null,
        result_ref: ev.result_ref ?? null,
        history: [{ ts: ev.ts, state: ev.state, phase: ev.phase ?? null }],
        violations: [],
      });
      continue;
    }

    if (TERMINAL_STATES.has(existing.state)) {
      existing.violations.push(
        `Terminal state "${existing.state}" rejected subsequent "${ev.state}" event (${ev.event_id}) at ${ev.ts}`,
      );
      continue;
    }

    const allowed = ALLOWED_TRANSITIONS[existing.state];
    if (!allowed || !allowed.has(ev.state)) {
      existing.violations.push(
        `Invalid transition "${existing.state}" -> "${ev.state}" (${ev.event_id}) at ${ev.ts}`,
      );
      continue;
    }

    existing.state = ev.state;
    existing.phase = ev.phase ?? null;
    existing.title = ev.title;
    existing.source = ev.source;
    if (ev.parent_id !== undefined) existing.parent_id = ev.parent_id;
    if (ev.run_id !== undefined) existing.run_id = ev.run_id;
    if (ev.lane !== undefined) existing.lane = ev.lane;
    existing.last_ts = ev.ts;
    existing.needs = ev.state === 'input_required' ? (ev.needs ?? existing.needs ?? null) : null;
    if (ev.result_ref !== undefined) existing.result_ref = ev.result_ref;
    existing.history.push({ ts: ev.ts, state: ev.state, phase: ev.phase ?? null });
  }

  return [...byId.values()];
}

export function parseSince(spec, now = new Date()) {
  if (typeof spec !== 'string' || !spec.trim()) {
    throw new Error('--since değeri boş olamaz');
  }
  const trimmed = spec.trim();
  const rel = /^(\d+)([hd])$/i.exec(trimmed);
  if (rel) {
    const amount = Number(rel[1]);
    const unit = rel[2].toLowerCase();
    const ms = unit === 'h' ? amount * 3_600_000 : amount * 86_400_000;
    return new Date(now.getTime() - ms);
  }
  const parsed = Date.parse(trimmed);
  if (!Number.isFinite(parsed)) {
    throw new Error(`Geçersiz --since değeri: ${spec}`);
  }
  return new Date(parsed);
}

function classifyForDisplay(tasks, windowStartMs) {
  const open = [];
  const waitingApproval = [];
  const recentDone = [];

  for (const task of tasks) {
    if (task.state === 'input_required' && task.needs) {
      waitingApproval.push(task);
    } else if (!TERMINAL_STATES.has(task.state)) {
      open.push(task);
    } else {
      const ts = Date.parse(task.last_ts);
      if (Number.isFinite(ts) && ts >= windowStartMs) {
        recentDone.push(task);
      }
    }
  }

  const byLastDesc = (a, b) => Date.parse(b.last_ts) - Date.parse(a.last_ts);
  open.sort(byLastDesc);
  waitingApproval.sort(byLastDesc);
  recentDone.sort(byLastDesc);

  return { open, waitingApproval, recentDone };
}

function formatTaskLine(task) {
  const phase = task.phase ? `/${task.phase}` : '';
  const lane = task.lane ? ` [${task.lane}]` : '';
  const needs = task.needs ? ` — ihtiyaç: ${task.needs}` : '';
  return `- ${task.task_id} (${task.source}) [${task.state}${phase}]${lane} ${task.title}${needs}`;
}

export function formatStatusText({ tasks, invalid, violations, windowStartMs, windowLabel = '24s' }) {
  const { open, waitingApproval, recentDone } = classifyForDisplay(tasks, windowStartMs);
  const lines = [];

  lines.push(`Açık işler (${open.length}):`);
  if (open.length === 0) lines.push('  (yok)');
  else for (const t of open) lines.push(`  ${formatTaskLine(t)}`);

  lines.push(`Onay bekleyenler (${waitingApproval.length}):`);
  if (waitingApproval.length === 0) lines.push('  (yok)');
  else for (const t of waitingApproval) lines.push(`  ${formatTaskLine(t)}`);

  lines.push(`Son biten/başarısız (${windowLabel}) (${recentDone.length}):`);
  if (recentDone.length === 0) lines.push('  (yok)');
  else for (const t of recentDone) lines.push(`  ${formatTaskLine(t)}`);

  lines.push(`İhlaller: ${violations.length} | Geçersiz satırlar: ${invalid}`);
  return `${lines.join('\n')}\n`;
}

export function formatStatusMarkdown({ tasks, invalid, violations, windowStartMs, windowLabel = '24s' }) {
  const { open, waitingApproval, recentDone } = classifyForDisplay(tasks, windowStartMs);
  const lines = ['# Takım Durumu', ''];

  lines.push(`## Açık İşler (${open.length})`, '');
  if (open.length === 0) lines.push('_Yok_');
  else for (const t of open) lines.push(formatTaskLine(t));

  lines.push('', `## Onay Bekleyenler (${waitingApproval.length})`, '');
  if (waitingApproval.length === 0) lines.push('_Yok_');
  else for (const t of waitingApproval) lines.push(formatTaskLine(t));

  lines.push('', `## Son Biten / Başarısız (${windowLabel}) (${recentDone.length})`, '');
  if (recentDone.length === 0) lines.push('_Yok_');
  else for (const t of recentDone) lines.push(formatTaskLine(t));

  lines.push('', '## Özet', '');
  lines.push(`- **İhlaller:** ${violations.length}`);
  lines.push(`- **Geçersiz satırlar:** ${invalid}`);
  if (violations.length > 0) {
    lines.push('', '### İhlal Ayrıntıları', '');
    for (const v of violations) {
      lines.push(`- \`${v.task_id}\`: ${v.message}`);
    }
  }
  return `${lines.join('\n')}\n`;
}
