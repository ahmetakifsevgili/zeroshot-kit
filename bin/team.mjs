import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readConfig, defaultConfig } from '../lib/config.mjs';
import { readQuota } from '../lib/quota.mjs';
import { runMorning } from '../lib/morning.mjs';
import {
  foldTasks, formatStatusMarkdown, formatStatusText, ledgerPath, parseSince, readEvents, SOURCES, STATES,
} from '../lib/ledger.mjs';

const USAGE = 'Kullanım: node bin/team.mjs status [--ledger <path>] [--json] [--md <file>] [--state <s>] [--since <ISO|Nh|Nd>] [--source <s>] | node bin/team.mjs morning [--ledger <path>] [--vault <dir>] [--runs <dir>] [--out <file>] [--since <ISO|Nh|Nd>] [--quota] [--no-brain] [--now <ISO>]';

class UsageError extends Error {}

async function runStatus(args) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        ledger: { type: 'string' },
        json: { type: 'boolean' },
        md: { type: 'string' },
        state: { type: 'string' },
        since: { type: 'string' },
        source: { type: 'string' },
      },
    }));
  } catch (error) {
    throw new UsageError(error.message);
  }

  if (positionals.length > 0) {
    throw new UsageError(`Bilinmeyen argüman: ${positionals.join(' ')}`);
  }
  if (values.state !== undefined && !STATES.has(values.state)) {
    throw new UsageError(`Geçersiz --state: ${values.state}`);
  }
  if (values.source !== undefined && !SOURCES.has(values.source)) {
    throw new UsageError(`Geçersiz --source: ${values.source}`);
  }

  const now = new Date();
  let sinceDate = null;
  if (values.since !== undefined) {
    try {
      sinceDate = parseSince(values.since, now);
    } catch (error) {
      throw new UsageError(error.message);
    }
  }

  const targetPath = values.ledger ? resolve(values.ledger) : ledgerPath(process.env);
  const { events, invalid } = targetPath ? await readEvents(targetPath) : { events: [], invalid: 0 };
  let tasks = foldTasks(events);

  if (values.state !== undefined) {
    tasks = tasks.filter((t) => t.state === values.state);
  }
  if (values.source !== undefined) {
    tasks = tasks.filter((t) => t.source === values.source);
  }
  if (sinceDate !== null) {
    const sinceMs = sinceDate.getTime();
    tasks = tasks.filter((t) => Date.parse(t.last_ts) >= sinceMs);
  }

  const violations = tasks.flatMap((t) => t.violations.map((message) => ({ task_id: t.task_id, message })));
  const windowStartMs = sinceDate ? sinceDate.getTime() : now.getTime() - 24 * 3_600_000;
  const windowLabel = values.since ?? '24s';

  if (values.md) {
    const mdPath = resolve(values.md);
    await mkdir(dirname(mdPath), { recursive: true });
    const markdown = formatStatusMarkdown({ tasks, invalid, violations, windowStartMs, windowLabel });
    await writeFile(mdPath, markdown, 'utf8');
  }

  if (values.json) {
    process.stdout.write(`${JSON.stringify({ tasks, invalid, violations }, null, 2)}\n`);
  } else {
    process.stdout.write(formatStatusText({ tasks, invalid, violations, windowStartMs, windowLabel }));
  }

  return 0;
}

async function runTrace(args) {
  let values, positionals;
  try { ({ values, positionals } = parseArgs({ args, allowPositionals: true, options: { ledger: { type: 'string' } } })); }
  catch (error) { throw new UsageError(error.message); }
  const [traceId, ...extra] = positionals;
  if (!traceId || extra.length || !/^[0-9a-f]{32}$/.test(traceId)) throw new UsageError('trace için 32 küçük hex karakterli trace_id gerekli');
  const path = values.ledger ? resolve(values.ledger) : ledgerPath(process.env);
  const { events } = path ? await readEvents(path) : { events: [] };
  const spans = events.filter((event) => event.trace_id === traceId);
  if (!spans.length) return 1;
  const ids = new Set(spans.map((event) => event.span_id));
  const children = new Map();
  for (const event of spans) {
    const parent = ids.has(event.parent_span_id) ? event.parent_span_id : null;
    if (!children.has(parent)) children.set(parent, []);
    children.get(parent).push(event);
  }
  const lines = [];
  const visit = (parent, depth) => {
    for (const event of children.get(parent) ?? []) {
      lines.push(`${'  '.repeat(depth)}${event.state} ${event.title}${event.duration_ms === undefined ? '' : ` ${event.duration_ms}ms`}`);
      visit(event.span_id, depth + 1);
    }
  };
  visit(null, 0);
  process.stdout.write(`${lines.join('\n')}\n`);
  return 0;
}

export async function runMorningCommand(args, write = (text) => process.stdout.write(text), deps = {}) {
  const readConfigFn = deps.readConfig ?? readConfig;
  const readQuotaFn = deps.readQuota ?? readQuota;
  const runMorningFn = deps.runMorning ?? runMorning;
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        ledger: { type: 'string' }, vault: { type: 'string' }, runs: { type: 'string' },
        out: { type: 'string' }, since: { type: 'string' }, quota: { type: 'boolean' }, now: { type: 'string' },
        'no-brain': { type: 'boolean' },
      },
    }));
  } catch (error) { throw new UsageError(error.message); }
  if (positionals.length) throw new UsageError(`Bilinmeyen argüman: ${positionals.join(' ')}`);
  const now = values.now === undefined ? new Date() : new Date(values.now);
  if (!Number.isFinite(+now)) throw new UsageError(`Geçersiz --now değeri: ${values.now}`);
  const repoRoot = fileURLToPath(new URL('..', import.meta.url));
  const ledger = values.ledger ? resolve(values.ledger) : ledgerPath(process.env);
  try {
    const result = await runMorningFn({
      ledger, vault: values.vault ?? 'D:\\devhome\\AgentHub',
      runs: values.runs ? resolve(values.runs) : resolve(repoRoot, 'runs'),
      out: values.out ? resolve(values.out) : null, since: values.since ?? '24h',
      quota: values.quota, now,
      noBrain: values['no-brain'],
      quotaReader: async () => {
        const config = await readConfigFn(defaultConfig);
        return readQuotaFn({
          quotaCmd: config.quotaCmd,
          timeoutMs: config.quotaTimeoutMs,
          cacheSec: config.quotaCacheSec,
        });
      },
    });
    write(`${result.out}\n`);
    return 0;
  } catch (error) {
    if (error instanceof UsageError) throw error;
    if (error.code === 'MORNING_USAGE') throw new UsageError(error.message);
    throw error;
  }
}

export async function main(args = process.argv.slice(2)) {
  const [command, ...rest] = args;
  if (command === 'trace') return runTrace(rest);
  if (command === 'morning') return runMorningCommand(rest);
  if (command !== 'status') {
    console.error(USAGE);
    return 2;
  }
  return runStatus(rest);
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`team: ${error.message}`);
    if (error instanceof UsageError) {
      console.error(USAGE);
      process.exitCode = 2;
    } else {
      process.exitCode = 1;
    }
  }
}
