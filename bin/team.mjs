import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { fileURLToPath } from 'node:url';
import { readConfig, defaultConfig } from '../lib/config.mjs';
import { readQuota } from '../lib/quota.mjs';
import { runMorning } from '../lib/morning.mjs';
import {
  foldTasks, formatStatusMarkdown, formatStatusText, ledgerPath, parseSince, readEvents, SOURCES, STATES,
} from '../lib/ledger.mjs';
import {
  ackMessage, inbox, isValidAgentId, mailboxPath, pendingReplies, readMailbox, sendMessage,
} from '../lib/mailbox.mjs';

const USAGE = [
  'Kullanım: node bin/team.mjs status [--ledger <path>] [--json] [--md <file>] [--state <s>] [--since <ISO|Nh|Nd>] [--source <s>]',
  '        | node bin/team.mjs morning [--ledger <path>] [--vault <dir>] [--runs <dir>] [--out <file>] [--since <ISO|Nh|Nd>] [--quota] [--no-brain] [--now <ISO>]',
  '        | node bin/team.mjs send --from <agent> [--to <agent|all>] (--body <text> | --body-file <path>) [--reply-to <M-id>] [--expects-reply] [--task <T-id>]',
  '        | node bin/team.mjs inbox <agent> [--unread] [--json]',
  '        | node bin/team.mjs ack <M-id> --by <agent>',
].join('\n');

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
    let output = formatStatusText({ tasks, invalid, violations, windowStartMs, windowLabel });
    const mbPath = resolveStatusMailboxPath(values.ledger);
    if (mbPath) {
      const { records } = await readMailbox(mbPath);
      const msgCount = records.filter((r) => r.kind === 'msg').length;
      if (msgCount > 0) {
        const unreadLead = inbox(records, 'lead', { unreadOnly: true }).length;
        const pending = pendingReplies(records).length;
        output += `Mesaj kutusu: ${msgCount} mesaj, ${unreadLead} okunmamış (lead), ${pending} yanıt bekleyen\n`;
      }
    }
    process.stdout.write(output);
  }

  return 0;
}

function resolveStatusMailboxPath(ledgerFlag) {
  const hasExplicitMailbox = Object.keys(process.env).some(
    (k) => (process.platform === 'win32' ? k.toUpperCase() === 'TEAM_MAILBOX' : k === 'TEAM_MAILBOX')
      && process.env[k] !== undefined && String(process.env[k]).trim() !== '',
  );
  if (hasExplicitMailbox) return mailboxPath(process.env);
  if (ledgerFlag) return join(dirname(resolve(ledgerFlag)), 'mailbox.jsonl');
  return mailboxPath(process.env);
}

function formatInboxPreview(body) {
  const singleLine = body.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= 80) return singleLine;
  return `${singleLine.slice(0, 79)}…`;
}

function formatInboxTable(items) {
  if (items.length === 0) return '(mesaj yok)\n';
  const headers = ['ID', 'Zaman', 'Kimden', 'Mesaj', 'Okundu', 'Yanıt'];
  const rows = items.map((item) => [
    item.id,
    item.ts,
    item.from,
    formatInboxPreview(item.body),
    item.read ? 'evet' : 'hayır',
    item.expects_reply ? 'evet' : 'hayır',
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const fmtRow = (cols) => cols.map((c, i) => (i === cols.length - 1 ? c : c.padEnd(widths[i]))).join(' | ');
  const sep = widths.map((w) => '-'.repeat(w)).join('-+-');
  return `${[fmtRow(headers), sep, ...rows.map(fmtRow)].join('\n')}\n`;
}

async function runSend(args) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        from: { type: 'string' },
        to: { type: 'string' },
        body: { type: 'string' },
        'body-file': { type: 'string' },
        'reply-to': { type: 'string' },
        'expects-reply': { type: 'boolean' },
        task: { type: 'string' },
      },
    }));
  } catch (error) {
    throw new UsageError(error.message);
  }

  if (positionals.length > 0) {
    throw new UsageError(`Bilinmeyen argüman: ${positionals.join(' ')}`);
  }

  const mbPath = mailboxPath(process.env);
  if (!mbPath) {
    console.error('team: Mesaj kutusu kapalı.');
    return 1;
  }

  if (values.body !== undefined && values['body-file'] !== undefined) {
    throw new UsageError('--body ve --body-file birlikte kullanılamaz.');
  }
  if (values.body === undefined && values['body-file'] === undefined) {
    throw new UsageError('--body veya --body-file gerekli.');
  }

  let bodyText = values.body;
  if (values['body-file'] !== undefined) {
    try {
      bodyText = await readFile(resolve(values['body-file']), 'utf8');
    } catch (error) {
      throw new UsageError(`Gövde dosyası okunamadı (${values['body-file']}): ${error.message}`);
    }
  }

  const res = await sendMessage({
    from: values.from,
    to: values.to,
    body: bodyText,
    replyTo: values['reply-to'] ?? null,
    expectsReply: Boolean(values['expects-reply']),
    taskId: values.task ?? null,
    path: mbPath,
  });

  if (!res.ok) {
    if (res.code === 'VALIDATION') {
      throw new UsageError(res.error);
    }
    console.error(`team: ${res.error}`);
    return 1;
  }

  process.stdout.write(`${res.id}\n`);
  return 0;
}

async function runInbox(args) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        unread: { type: 'boolean' },
        json: { type: 'boolean' },
      },
    }));
  } catch (error) {
    throw new UsageError(error.message);
  }

  if (positionals.length !== 1) {
    throw new UsageError('inbox için tam olarak bir ajan kimliği gerekli.');
  }
  const [agent] = positionals;
  if (!isValidAgentId(agent) || agent === 'all') {
    throw new UsageError(`Geçersiz ajan kimliği: ${agent}`);
  }

  const mbPath = mailboxPath(process.env);
  if (!mbPath) {
    return 0;
  }

  const { records } = await readMailbox(mbPath);
  const items = inbox(records, agent, { unreadOnly: Boolean(values.unread) });

  if (values.json) {
    process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
  } else {
    process.stdout.write(formatInboxTable(items));
  }
  return 0;
}

async function runAck(args) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        by: { type: 'string' },
      },
    }));
  } catch (error) {
    throw new UsageError(error.message);
  }

  if (positionals.length !== 1) {
    throw new UsageError('ack için tam olarak bir mesaj kimliği gerekli.');
  }
  const [msgId] = positionals;

  const mbPath = mailboxPath(process.env);
  if (!mbPath) {
    console.error('team: Mesaj kutusu kapalı.');
    return 1;
  }

  const res = await ackMessage({
    msgId,
    by: values.by,
    path: mbPath,
  });

  if (!res.ok) {
    if (res.code === 'VALIDATION') {
      throw new UsageError(res.error);
    }
    console.error(`team: ${res.error}`);
    return 1;
  }

  if (res.alreadyAcked) {
    process.stdout.write('zaten okundu\n');
  } else {
    process.stdout.write(`okundu: ${msgId}\n`);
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
  if (command === 'send') return runSend(rest);
  if (command === 'inbox') return runInbox(rest);
  if (command === 'ack') return runAck(rest);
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
