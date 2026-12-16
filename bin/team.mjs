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
  ackMessage, formatForAgent, inbox, isValidAgentId, mailboxPath, parseOutgoing, pendingReplies,
  readMailbox, sendMessage,
} from '../lib/mailbox.mjs';
import {
  launchAgent, listAgents, orcaBin, readAgent, sendToAgent, summarizeAgents,
} from '../lib/orca.mjs';

const USAGE = [
  'Kullanım: node bin/team.mjs status [--ledger <path>] [--json] [--md <file>] [--state <s>] [--since <ISO|Nh|Nd>] [--source <s>]',
  '        | node bin/team.mjs morning [--ledger <path>] [--vault <dir>] [--runs <dir>] [--out <file>] [--since <ISO|Nh|Nd>] [--quota] [--no-brain] [--now <ISO>]',
  '        | node bin/team.mjs send --from <agent> [--to <agent|all|@grup>] (--body <text> | --body-file <path>) [--type <tür>] [--reply-to <M-id>] [--expects-reply] [--task <T-id>]',
  '        | node bin/team.mjs inbox <agent> [--groups <a,b>] [--all] [--format table|json|agent] [--unread] [--json] [--mark-read]',
  '        | node bin/team.mjs ack <M-id> --by <agent>',
  '        | node bin/team.mjs send-from-result --from <agent> --file <path> [--task <T-id>]',
  '        | node bin/team.mjs orca list [--json]',
  '        | node bin/team.mjs orca read <session-id> [--limit <N>] [--json]',
  '        | node bin/team.mjs orca send <session-id> (--body <text> | --body-file <path>)',
  '        | node bin/team.mjs orca launch --agent <id> --prompt <text> [--worktree <dir>] [--model <id>] [--effort <lvl>] [--surface chat|terminal] [--json]',
].join('\n');

class UsageError extends Error {}

export async function formatOrcaStatusLine(opts = {}) {
  const env = opts.env ?? process.env;
  if (!orcaBin(env)) return '';
  const listFn = opts.listAgents ?? listAgents;
  const res = await listFn({
    env,
    exec: opts.exec,
    timeoutMs: opts.timeoutMs ?? 5000,
  });
  if (!res?.ok) return '';
  const agents = Array.isArray(res.agents)
    ? res.agents
    : (Array.isArray(res.result?.agents) ? res.result.agents : []);
  const summary = summarizeAgents(agents);
  if (summary.total <= 0) return '';
  return `Orca: ${summary.total} ajan, ${summary.blocked} seni bekliyor\n`;
}

async function runStatus(args, deps = {}) {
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

  const write = deps.write ?? ((text) => process.stdout.write(text));

  if (values.json) {
    write(`${JSON.stringify({ tasks, invalid, violations }, null, 2)}\n`);
  } else {
    let output = formatStatusText({ tasks, invalid, violations, windowStartMs, windowLabel });
    const statusLineFn = deps.formatOrcaStatusLine ?? formatOrcaStatusLine;
    output += await statusLineFn({
      env: deps.env ?? process.env,
      exec: deps.orcaExec,
      listAgents: deps.listAgents,
      timeoutMs: 5000,
    });
    const mbPath = resolveStatusMailboxPath(values.ledger);
    if (mbPath) {
      const { records } = await readMailbox(mbPath);
      if (records.length > 0) {
        const unreadLead = inbox(records, 'lead', { unreadOnly: true, groups: ['lead'] }).length;
        const pending = pendingReplies(records).length;
        output += `Mesajlar: ${unreadLead} okunmamış, ${pending} cevap bekliyor\n`;
      }
    }
    write(output);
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
        type: { type: 'string' },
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
    type: values.type,
    replyTo: values['reply-to'] ?? null,
    expectsReply: Boolean(values['expects-reply']) || values.type === 'ask',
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
        groups: { type: 'string' },
        all: { type: 'boolean' },
        format: { type: 'string' },
        'mark-read': { type: 'boolean' },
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

  const format = values.format ?? (values.json ? 'json' : 'table');
  if (!['table', 'json', 'agent'].includes(format)) {
    throw new UsageError(`Geçersiz --format: ${values.format}`);
  }
  const groups = values.groups
    ? values.groups.split(',').map((entry) => entry.trim()).filter(Boolean)
    : [];
  const maxAgeHours = values.all ? null : 24;

  const mbPath = mailboxPath(process.env);
  if (!mbPath) {
    return 0;
  }

  const { records } = await readMailbox(mbPath);
  const items = inbox(records, agent, {
    unreadOnly: Boolean(values.unread),
    groups,
    maxAgeHours,
    now: new Date(),
  });

  if (values['mark-read']) {
    for (const item of items) {
      await ackMessage({ msgId: item.id, by: agent, path: mbPath });
    }
  }

  if (format === 'json') {
    process.stdout.write(`${JSON.stringify(items, null, 2)}\n`);
  } else if (format === 'agent') {
    process.stdout.write(formatForAgent(items));
  } else {
    process.stdout.write(formatInboxTable(items));
  }
  return 0;
}

async function runSendFromResult(args) {
  let values;
  let positionals;
  try {
    ({ values, positionals } = parseArgs({
      args,
      allowPositionals: true,
      options: {
        from: { type: 'string' },
        file: { type: 'string' },
        task: { type: 'string' },
      },
    }));
  } catch (error) {
    throw new UsageError(error.message);
  }

  if (positionals.length > 0) {
    throw new UsageError(`Bilinmeyen argüman: ${positionals.join(' ')}`);
  }
  if (values.from === undefined) {
    throw new UsageError('send-from-result için --from gerekli.');
  }
  if (!isValidAgentId(values.from) || values.from === 'all') {
    throw new UsageError(`Geçersiz gönderici kimliği (--from): ${values.from}`);
  }
  if (values.file === undefined) {
    throw new UsageError('send-from-result için --file gerekli.');
  }

  const mbPath = mailboxPath(process.env);
  if (!mbPath) {
    console.error('team: Mesaj kutusu kapalı.');
    return 1;
  }

  let text;
  try {
    text = await readFile(resolve(values.file), 'utf8');
  } catch (error) {
    throw new UsageError(`Sonuç dosyası okunamadı (${values.file}): ${error.message}`);
  }

  const outgoing = parseOutgoing(text);
  const { records } = await readMailbox(mbPath);
  const messagesById = new Map(
    records.filter((r) => r.kind === 'msg').map((r) => [r.id, r]),
  );

  let sent = 0;
  for (const message of outgoing) {
    let to = message.to;
    if (message.type === 'answer') {
      const parent = message.replyTo ? messagesById.get(message.replyTo) : undefined;
      if (!parent) continue;
      to = parent.from;
    }

    const res = await sendMessage({
      from: values.from,
      to,
      body: message.body,
      type: message.type,
      replyTo: message.replyTo ?? null,
      expectsReply: message.type === 'ask',
      taskId: values.task ?? null,
      path: mbPath,
    });
    if (res.ok) sent += 1;
  }

  process.stdout.write(`${sent} mesaj gönderildi.\n`);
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

function formatOrcaPreview(text, maxLen = 60) {
  if (typeof text !== 'string') return '';
  const singleLine = text.replace(/\s+/g, ' ').trim();
  if (singleLine.length <= maxLen) return singleLine;
  return `${singleLine.slice(0, maxLen - 1)}…`;
}

export function formatOrcaAgentTable(agents) {
  const list = Array.isArray(agents) ? agents : [];
  if (list.length === 0) return '(ajan yok)\n';
  const headers = ['Oturum', 'Ajan', 'Durum', 'Başlık', 'Son mesaj'];
  const rows = list.map((item) => [
    String(item?.orcaSessionId ?? ''),
    String(item?.agent ?? ''),
    String(item?.state ?? ''),
    formatOrcaPreview(item?.title ?? '', 60),
    formatOrcaPreview(item?.lastAssistantMessage ?? '', 60),
  ]);
  const widths = headers.map((h, i) => Math.max(h.length, ...rows.map((r) => r[i].length)));
  const fmtRow = (cols) => cols.map((c, i) => (i === cols.length - 1 ? c : c.padEnd(widths[i]))).join(' | ');
  const sep = widths.map((w) => '-'.repeat(w)).join('-+-');
  return `${[fmtRow(headers), sep, ...rows.map(fmtRow)].join('\n')}\n`;
}

export function formatOrcaEntries(entries) {
  const list = Array.isArray(entries) ? entries : [];
  if (list.length === 0) return '';
  const lines = list.map((entry) => {
    const kind = entry?.kind;
    if (kind === 'message') {
      const label = entry.role === 'user' ? 'kullanıcı' : 'ajan';
      return `[${label}] ${entry.text ?? ''}`;
    }
    if (kind === 'tool') {
      const name = entry.name ?? '';
      const state = entry.state ?? '';
      return state ? `[araç] ${name} (${state})` : `[araç] ${name}`;
    }
    if (kind === 'approval') {
      const tag = entry.pending === true ? 'ONAY BEKLİYOR' : 'onay';
      return `[${tag}] ${entry.text ?? ''}`;
    }
    const unknownKind = typeof kind === 'string' && kind ? kind : 'bilinmiyor';
    return `[${unknownKind}]`;
  });
  return `${lines.join('\n')}\n`;
}

function handleOrcaError(res, writeErr) {
  if (res.code === 'VALIDATION') {
    throw new UsageError(res.error);
  }
  if (res.code === 'DISABLED') {
    writeErr('team: Orca köprüsü kapalı.\n');
    return 1;
  }
  if (res.code === 'UNAVAILABLE') {
    writeErr('team: Orca çalışmıyor veya ulaşılamıyor.\n');
    return 1;
  }
  if (res.code === 'ORCA_ERROR') {
    const code = res.orcaCode ?? 'unknown';
    const message = res.orcaMessage ?? res.error;
    writeErr(`team: Orca hatası (${code}): ${message}\n`);
    return 1;
  }
  writeErr(`team: ${res.error}\n`);
  return 1;
}

async function runOrcaCommand(args, deps = {}) {
  const [subcommand, ...rest] = args;
  const write = deps.write ?? ((text) => process.stdout.write(text));
  const writeErr = deps.writeErr ?? ((text) => process.stderr.write(text));
  const orcaOpts = {
    env: deps.env ?? process.env,
    exec: deps.orcaExec,
  };

  if (subcommand === 'list') {
    let values;
    let positionals;
    try {
      ({ values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          json: { type: 'boolean' },
        },
      }));
    } catch (error) {
      throw new UsageError(error.message);
    }
    if (positionals.length > 0) {
      throw new UsageError(`Bilinmeyen argüman: ${positionals.join(' ')}`);
    }
    const res = await listAgents(orcaOpts);
    if (!res.ok) return handleOrcaError(res, writeErr);
    if (values.json) {
      write(`${JSON.stringify(res.result, null, 2)}\n`);
    } else {
      write(formatOrcaAgentTable(res.agents));
    }
    return 0;
  }

  if (subcommand === 'read') {
    let values;
    let positionals;
    try {
      ({ values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          limit: { type: 'string' },
          json: { type: 'boolean' },
        },
      }));
    } catch (error) {
      throw new UsageError(error.message);
    }
    if (positionals.length !== 1) {
      throw new UsageError('orca read için tam olarak bir oturum kimliği gerekli.');
    }
    let limit;
    if (values.limit !== undefined) {
      if (!/^[1-9]\d*$/.test(values.limit)) {
        throw new UsageError(`Geçersiz --limit değeri: ${values.limit}`);
      }
      limit = Number(values.limit);
    }
    const res = await readAgent(positionals[0], { limit }, orcaOpts);
    if (!res.ok) return handleOrcaError(res, writeErr);
    if (values.json) {
      write(`${JSON.stringify(res.result, null, 2)}\n`);
    } else {
      write(formatOrcaEntries(res.result?.entries ?? []));
    }
    return 0;
  }

  if (subcommand === 'send') {
    let values;
    let positionals;
    try {
      ({ values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          body: { type: 'string' },
          'body-file': { type: 'string' },
        },
      }));
    } catch (error) {
      throw new UsageError(error.message);
    }
    if (positionals.length !== 1) {
      throw new UsageError('orca send için tam olarak bir oturum kimliği gerekli.');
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
    const res = await sendToAgent(positionals[0], bodyText, orcaOpts);
    if (!res.ok) return handleOrcaError(res, writeErr);
    write('gönderildi\n');
    return 0;
  }

  if (subcommand === 'launch') {
    let values;
    let positionals;
    try {
      ({ values, positionals } = parseArgs({
        args: rest,
        allowPositionals: true,
        options: {
          agent: { type: 'string' },
          prompt: { type: 'string' },
          worktree: { type: 'string' },
          model: { type: 'string' },
          effort: { type: 'string' },
          surface: { type: 'string' },
          json: { type: 'boolean' },
        },
      }));
    } catch (error) {
      throw new UsageError(error.message);
    }
    if (positionals.length > 0) {
      throw new UsageError(`Bilinmeyen argüman: ${positionals.join(' ')}`);
    }
    if (values.agent === undefined) {
      throw new UsageError('orca launch için --agent gerekli.');
    }
    if (values.prompt === undefined) {
      throw new UsageError('orca launch için --prompt gerekli.');
    }
    const res = await launchAgent({
      agent: values.agent,
      prompt: values.prompt,
      worktree: values.worktree,
      model: values.model,
      effort: values.effort,
      surface: values.surface,
    }, orcaOpts);
    if (!res.ok) return handleOrcaError(res, writeErr);
    if (values.json) {
      write(`${JSON.stringify(res.result, null, 2)}\n`);
    } else if (
      res.result
      && typeof res.result === 'object'
      && typeof res.result.orcaSessionId === 'string'
      && res.result.orcaSessionId
    ) {
      write(`${res.result.orcaSessionId}\n`);
    } else {
      write(`${JSON.stringify(res.result, null, 2)}\n`);
    }
    return 0;
  }

  throw new UsageError(subcommand ? `Bilinmeyen orca alt komutu: ${subcommand}` : 'orca için alt komut gerekli (list, read, send, launch).');
}

export async function main(args = process.argv.slice(2), deps = {}) {
  const [command, ...rest] = args;
  if (command === 'trace') return runTrace(rest);
  if (command === 'morning') return runMorningCommand(rest);
  if (command === 'send') return runSend(rest);
  if (command === 'send-from-result') return runSendFromResult(rest);
  if (command === 'inbox') return runInbox(rest);
  if (command === 'ack') return runAck(rest);
  if (command === 'orca') return runOrcaCommand(rest, deps);
  if (command !== 'status') {
    console.error(USAGE);
    return 2;
  }
  return runStatus(rest, deps);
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
