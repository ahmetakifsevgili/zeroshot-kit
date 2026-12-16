import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm, stat, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ackMessage,
  formatForAgent,
  inbox,
  isGroupAddress,
  isValidAgentId,
  isValidMessageId,
  isValidRecipient,
  mailboxPath,
  messageType,
  MESSAGE_TYPES,
  newMessageId,
  parseOutgoing,
  pendingReplies,
  readMailbox,
  sanitizeBody,
  SCHEMA,
  sendMessage,
  validateRecord,
} from '../lib/mailbox.mjs';

const teamBinPath = fileURLToPath(new URL('../bin/team.mjs', import.meta.url));

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'zs-kit-mailbox-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

function runTeam(args, env) {
  return spawnSync(process.execPath, [teamBinPath, ...args], {
    encoding: 'utf8',
    env: { ...process.env, ...env },
  });
}

test('mailboxPath resolves TEAM_MAILBOX, falls back to ledger dir, and disables on off', () => {
  assert.equal(mailboxPath({ TEAM_MAILBOX: 'off', TEAM_LEDGER: 'C:\\tmp\\events.jsonl' }), null);
  assert.equal(mailboxPath({ TEAM_MAILBOX: 'OFF', TEAM_LEDGER: 'C:\\tmp\\events.jsonl' }), null);
  assert.equal(mailboxPath({ TEAM_MAILBOX: 'C:\\custom\\mb.jsonl', TEAM_LEDGER: 'off' }), 'C:\\custom\\mb.jsonl');
  assert.equal(mailboxPath({ TEAM_LEDGER: 'off' }), null);
  assert.equal(mailboxPath({ TEAM_LEDGER: 'OFF' }), null);

  const customLedger = join(tmpdir(), 'mb-path-check', 'events.jsonl');
  assert.equal(mailboxPath({ TEAM_LEDGER: customLedger }), join(dirname(customLedger), 'mailbox.jsonl'));
});

test('IDs, sanitizeBody, and validateRecord enforce schema rules', () => {
  const fixedNow = new Date('2026-12-16T10:20:30.000Z');
  const fakeRandom = { randomBytes: () => Buffer.from([0x1a, 0x2b]) };
  assert.equal(newMessageId(fixedNow, fakeRandom), 'M-20261216-102030-1a2b');
  assert.equal(isValidMessageId('M-20261216-102030-1a2b'), true);
  assert.equal(isValidMessageId('T-20261216-102030-1a2b'), false);

  assert.equal(isValidAgentId('lead'), true);
  assert.equal(isValidAgentId('agy-neon'), true);
  assert.equal(isValidAgentId('codex_sol.1'), true);
  assert.equal(isValidAgentId('BadUpper'), false);
  assert.equal(isValidAgentId('-leading-dash'), false);
  assert.equal(isValidAgentId('a'.repeat(65)), false);

  const cleaned = sanitizeBody(' \x00Merhaba\tDünya\r\nİkinci\x07 satır\x1F  ');
  assert.equal(cleaned.ok, true);
  assert.equal(cleaned.body, 'Merhaba\tDünya\nİkinci satır');

  assert.equal(sanitizeBody('   \x00\x01  ').ok, false);
  assert.equal(sanitizeBody('x'.repeat(2000)).ok, true);
  assert.equal(sanitizeBody('x'.repeat(2001)).ok, false);

  const validMsg = {
    schema: SCHEMA,
    kind: 'msg',
    id: 'M-20261216-102030-1a2b',
    ts: '2026-12-16T10:20:30.000Z',
    from: 'lead',
    to: 'agy-neon',
    thread_id: 'M-20261216-102030-1a2b',
    reply_to: null,
    expects_reply: false,
    task_id: null,
    body: 'Selam',
  };
  assert.equal(validateRecord(validMsg).ok, true);
  assert.equal(validateRecord({ ...validMsg, from: 'all' }).ok, false);
  assert.equal(validateRecord({ ...validMsg, schema: 'wrong/1' }).ok, false);
});

test('pure inbox and pendingReplies handle broadcast, ordering, read flags, and replies', () => {
  const m1 = {
    schema: SCHEMA,
    kind: 'msg',
    id: 'M-20261216-100000-0001',
    ts: '2026-12-16T10:00:00.000Z',
    from: 'lead',
    to: 'all',
    thread_id: 'M-20261216-100000-0001',
    reply_to: null,
    expects_reply: false,
    task_id: null,
    body: 'Herkese duyuru',
  };
  const m2 = {
    schema: SCHEMA,
    kind: 'msg',
    id: 'M-20261216-100100-0002',
    ts: '2026-12-16T10:01:00.000Z',
    from: 'lead',
    to: 'agy-neon',
    thread_id: 'M-20261216-100100-0002',
    reply_to: null,
    expects_reply: true,
    task_id: 'T-20261216-100000-aaaa',
    body: 'Rapor hazır mı?',
  };
  const m3 = {
    schema: SCHEMA,
    kind: 'msg',
    id: 'M-20261216-100200-0003',
    ts: '2026-12-16T10:02:00.000Z',
    from: 'codex-sol',
    to: 'lead',
    thread_id: 'M-20261216-100200-0003',
    reply_to: null,
    expects_reply: true,
    task_id: null,
    body: 'Onay bekliyorum',
  };
  const ackM1 = {
    schema: SCHEMA,
    kind: 'ack',
    id: 'M-20261216-100300-0004',
    ts: '2026-12-16T10:03:00.000Z',
    msg_id: m1.id,
    by: 'agy-neon',
  };

  const records = [m1, m2, m3, ackM1];

  // Broadcast visible to agy-neon and codex-sol, NOT to sender (lead)
  const leadInbox = inbox(records, 'lead');
  assert.deepEqual(leadInbox.map((m) => m.id), [m3.id]);

  const codexInbox = inbox(records, 'codex-sol');
  assert.deepEqual(codexInbox.map((m) => m.id), [m1.id]);
  assert.equal(codexInbox[0].read, false);

  // agy-neon sees m2 (newest) and m1 (older, read=true)
  const neonInbox = inbox(records, 'agy-neon');
  assert.deepEqual(neonInbox.map((m) => m.id), [m2.id, m1.id]);
  assert.equal(neonInbox[0].read, false);
  assert.equal(neonInbox[1].read, true);

  const neonUnread = inbox(records, 'agy-neon', { unreadOnly: true });
  assert.deepEqual(neonUnread.map((m) => m.id), [m2.id]);

  // Both m2 and m3 expect reply
  assert.deepEqual(pendingReplies(records).map((m) => m.id), [m2.id, m3.id]);

  // Reply to m2 clears m2 from pendingReplies
  const replyM2 = {
    schema: SCHEMA,
    kind: 'msg',
    id: 'M-20261216-100400-0005',
    ts: '2026-12-16T10:04:00.000Z',
    from: 'agy-neon',
    to: 'lead',
    thread_id: m2.thread_id,
    reply_to: m2.id,
    expects_reply: false,
    task_id: null,
    body: 'Evet, hazır',
  };
  assert.deepEqual(pendingReplies([...records, replyM2]).map((m) => m.id), [m3.id]);
});

test('CLI send -> inbox unread -> ack -> inbox --unread empty, broadcast, reply-to threading, and idempotent ack', async (t) => {
  const dir = await tempRoot(t);
  const ledgerFile = join(dir, 'events.jsonl');
  const mbFile = join(dir, 'mailbox.jsonl');
  const env = { TEAM_LEDGER: ledgerFile, TEAM_MAILBOX: mbFile };

  // 1. Send direct message with --expects-reply and --task
  const s1 = runTeam([
    'send', '--from', 'lead', '--to', 'agy-neon',
    '--body', 'Görev devri yapıldı', '--expects-reply', '--task', 'T-20261216-120000-ab12',
  ], env);
  assert.equal(s1.status, 0, s1.stderr);
  const msgId1 = s1.stdout.trim();
  assert.match(msgId1, /^M-\d{8}-\d{6}-[0-9a-f]{4}$/);

  // 2. Inbox unread shows the message (table and --json)
  const in1Json = runTeam(['inbox', 'agy-neon', '--unread', '--json'], env);
  assert.equal(in1Json.status, 0, in1Json.stderr);
  const items1 = JSON.parse(in1Json.stdout);
  assert.equal(items1.length, 1);
  assert.equal(items1[0].id, msgId1);
  assert.equal(items1[0].read, false);
  assert.equal(items1[0].expects_reply, true);
  assert.equal(items1[0].task_id, 'T-20261216-120000-ab12');
  assert.equal(items1[0].thread_id, msgId1);

  const in1Table = runTeam(['inbox', 'agy-neon', '--unread'], env);
  assert.equal(in1Table.status, 0, in1Table.stderr);
  assert.match(in1Table.stdout, new RegExp(msgId1));
  assert.match(in1Table.stdout, /Görev devri yapıldı/);

  // 3. Ack the message
  const a1 = runTeam(['ack', msgId1, '--by', 'agy-neon'], env);
  assert.equal(a1.status, 0, a1.stderr);

  // 4. Second ack is idempotent and prints "zaten okundu"
  const a2 = runTeam(['ack', msgId1, '--by', 'agy-neon'], env);
  assert.equal(a2.status, 0, a2.stderr);
  assert.match(a2.stdout, /zaten okundu/);

  // Only one ack record should exist in the file
  const afterAck = await readMailbox(mbFile);
  assert.equal(afterAck.records.filter((r) => r.kind === 'ack').length, 1);

  // 5. Inbox --unread is now empty
  const in2Json = runTeam(['inbox', 'agy-neon', '--unread', '--json'], env);
  assert.equal(in2Json.status, 0, in2Json.stderr);
  assert.deepEqual(JSON.parse(in2Json.stdout), []);

  // 6. Reply via --reply-to without --to defaults to original sender (lead) and preserves thread_id
  const bodyFile = join(dir, 'reply.txt');
  await writeFile(bodyFile, '  İnceleme tamamlandı\tOK  \r\n', 'utf8');
  const s2 = runTeam(['send', '--from', 'agy-neon', '--reply-to', msgId1, '--body-file', bodyFile], env);
  assert.equal(s2.status, 0, s2.stderr);
  const replyId = s2.stdout.trim();

  const leadItems = JSON.parse(runTeam(['inbox', 'lead', '--json'], env).stdout);
  assert.equal(leadItems.length, 1);
  assert.equal(leadItems[0].id, replyId);
  assert.equal(leadItems[0].to, 'lead');
  assert.equal(leadItems[0].reply_to, msgId1);
  assert.equal(leadItems[0].thread_id, msgId1);
  assert.equal(leadItems[0].body, 'İnceleme tamamlandı\tOK');

  // Pending replies should now be 0
  const afterReply = await readMailbox(mbFile);
  assert.equal(pendingReplies(afterReply.records).length, 0);

  // 7. Broadcast "all" visible to others, not to sender
  const s3 = runTeam(['send', '--from', 'codex-sol', '--to', 'all', '--body', 'Derleme bitti'], env);
  assert.equal(s3.status, 0, s3.stderr);
  const broadcastId = s3.stdout.trim();

  const codexItems = JSON.parse(runTeam(['inbox', 'codex-sol', '--json'], env).stdout);
  assert.equal(codexItems.some((m) => m.id === broadcastId), false);
  const neonAllItems = JSON.parse(runTeam(['inbox', 'agy-neon', '--json'], env).stdout);
  assert.equal(neonAllItems.some((m) => m.id === broadcastId), true);
});

test('CLI validation errors exit 2 and ack unknown id exits 1', async (t) => {
  const dir = await tempRoot(t);
  const mbFile = join(dir, 'mailbox.jsonl');
  const env = { TEAM_LEDGER: join(dir, 'events.jsonl'), TEAM_MAILBOX: mbFile };

  // Bad agent id (--from)
  const badFrom = runTeam(['send', '--from', 'BAD_AGENT', '--to', 'lead', '--body', 'hi'], env);
  assert.equal(badFrom.status, 2);
  assert.match(badFrom.stderr, /team:/);

  // Bad agent id (--to)
  const badTo = runTeam(['send', '--from', 'lead', '--to', 'BAD_TO', '--body', 'hi'], env);
  assert.equal(badTo.status, 2);

  // Empty body
  const emptyBody = runTeam(['send', '--from', 'lead', '--to', 'agy-neon', '--body', '   '], env);
  assert.equal(emptyBody.status, 2);

  // 2001-char body
  const longBody = runTeam(['send', '--from', 'lead', '--to', 'agy-neon', '--body', 'a'.repeat(2001)], env);
  assert.equal(longBody.status, 2);

  // Unknown reply-to
  const unknownReply = runTeam(['send', '--from', 'lead', '--reply-to', 'M-20261216-000000-ffff', '--body', 'hi'], env);
  assert.equal(unknownReply.status, 2);

  // Bad task id
  const badTask = runTeam(['send', '--from', 'lead', '--to', 'agy-neon', '--body', 'hi', '--task', 'not-a-task'], env);
  assert.equal(badTask.status, 2);

  // Ack unknown id exits 1
  const unknownAck = runTeam(['ack', 'M-20261216-000000-ffff', '--by', 'lead'], env);
  assert.equal(unknownAck.status, 1);
  assert.match(unknownAck.stderr, /Mesaj bulunamadı/);
});

test('TEAM_MAILBOX=off and TEAM_LEDGER=off disable mailbox CLI commands', async (t) => {
  const dir = await tempRoot(t);
  const ledgerFile = join(dir, 'events.jsonl');

  for (const env of [
    { TEAM_LEDGER: ledgerFile, TEAM_MAILBOX: 'off' },
    { TEAM_LEDGER: 'off', TEAM_MAILBOX: '' },
  ]) {
    const sendRes = runTeam(['send', '--from', 'lead', '--to', 'agy-neon', '--body', 'merhaba'], env);
    assert.equal(sendRes.status, 1);
    assert.match(sendRes.stderr, /Mesaj kutusu kapalı/);

    const ackRes = runTeam(['ack', 'M-20261216-100000-0001', '--by', 'lead'], env);
    assert.equal(ackRes.status, 1);
    assert.match(ackRes.stderr, /Mesaj kutusu kapalı/);

    const inboxRes = runTeam(['inbox', 'lead'], env);
    assert.equal(inboxRes.status, 0);
    assert.equal(inboxRes.stdout, '');
    assert.equal(inboxRes.stderr, '');
  }
});

test('readMailbox skips malformed lines, counts invalid, and handles missing file', async (t) => {
  const dir = await tempRoot(t);
  const missingFile = join(dir, 'does-not-exist.jsonl');
  assert.deepEqual(await readMailbox(missingFile), { records: [], invalid: 0 });

  const mbFile = join(dir, 'mailbox.jsonl');
  const validMsg = {
    schema: SCHEMA,
    kind: 'msg',
    id: 'M-20261216-120000-0001',
    ts: '2026-12-16T12:00:00.000Z',
    from: 'lead',
    to: 'agy-neon',
    thread_id: 'M-20261216-120000-0001',
    reply_to: null,
    expects_reply: false,
    task_id: null,
    body: 'Geçerli mesaj',
  };
  await writeFile(mbFile, [
    JSON.stringify(validMsg),
    '',
    'not valid json at all',
    JSON.stringify({ schema: SCHEMA, kind: 'msg', id: 'bad' }),
    JSON.stringify({ ...validMsg, id: 'M-20261216-120001-0002', body: 'İkinci geçerli' }),
  ].join('\n') + '\n', 'utf8');

  const { records, invalid } = await readMailbox(mbFile);
  assert.equal(invalid, 2);
  assert.equal(records.length, 2);
  assert.equal(records[0].id, 'M-20261216-120000-0001');
  assert.equal(records[1].id, 'M-20261216-120001-0002');
});

test('20 concurrent sends produce 20 valid lines and stale lock is recovered', async (t) => {
  const dir = await tempRoot(t);
  const mbFile = join(dir, 'nested', 'mailbox.jsonl');

  const results = await Promise.all(
    Array.from({ length: 20 }, (_, i) => sendMessage({
      from: 'lead',
      to: 'agy-neon',
      body: `Paralel mesaj #${i + 1}`,
      path: mbFile,
    })),
  );
  assert.equal(results.every((r) => r.ok), true);

  const rawLines = (await readFile(mbFile, 'utf8')).trim().split(/\r?\n/);
  assert.equal(rawLines.length, 20);
  const { records, invalid } = await readMailbox(mbFile);
  assert.equal(invalid, 0);
  assert.equal(records.length, 20);

  // Stale lock recovery (>30s old)
  const lockPath = `${mbFile}.lock`;
  await writeFile(lockPath, 'stale', 'utf8');
  const staleTime = new Date(Date.now() - 60_000);
  await utimes(lockPath, staleTime, staleTime);

  const afterStale = await sendMessage({
    from: 'lead',
    to: 'agy-neon',
    body: 'Bayat kilit sonrası',
    path: mbFile,
  });
  assert.equal(afterStale.ok, true);
  await assert.rejects(() => stat(lockPath), { code: 'ENOENT' });
});

test('bin/team.mjs status is byte-identical without mailbox and appends summary line with messages', async (t) => {
  const dir = await tempRoot(t);
  const ledgerFile = join(dir, 'events.jsonl');
  const mbFile = join(dir, 'mailbox.jsonl');
  await writeFile(ledgerFile, '', 'utf8');

  // Without mailbox file
  const baseEnv = { TEAM_LEDGER: ledgerFile, TEAM_MAILBOX: '' };
  const sWithout = runTeam(['status'], baseEnv);
  assert.equal(sWithout.status, 0, sWithout.stderr);
  assert.doesNotMatch(sWithout.stdout, /Mesajlar:/);

  // With empty mailbox file -> still byte-identical
  await writeFile(mbFile, '', 'utf8');
  const sEmpty = runTeam(['status'], baseEnv);
  assert.equal(sEmpty.status, 0, sEmpty.stderr);
  assert.equal(sEmpty.stdout, sWithout.stdout);

  // Add 2 messages: 1 to lead (expects_reply=true), 1 broadcast from codex-sol (expects_reply=false)
  const m1 = await sendMessage({ from: 'agy-neon', to: 'lead', body: 'Soru 1', expectsReply: true, path: mbFile });
  assert.equal(m1.ok, true);
  const m2 = await sendMessage({ from: 'codex-sol', to: 'all', body: 'Bilgi', expectsReply: false, path: mbFile });
  assert.equal(m2.ok, true);

  const sWith = runTeam(['status'], baseEnv);
  assert.equal(sWith.status, 0, sWith.stderr);
  assert.equal(
    sWith.stdout,
    `${sWithout.stdout}Mesajlar: 2 okunmamış, 1 cevap bekliyor\n`,
  );

  // Ack one by lead -> unread drops to 1
  await ackMessage({ msgId: m1.id, by: 'lead', path: mbFile });
  const sAfterAck = runTeam(['status'], baseEnv);
  assert.equal(
    sAfterAck.stdout,
    `${sWithout.stdout}Mesajlar: 1 okunmamış, 1 cevap bekliyor\n`,
  );
});

function msgRecord(overrides = {}) {
  return {
    schema: SCHEMA,
    kind: 'msg',
    id: 'M-20261217-090000-0001',
    ts: '2026-12-17T09:00:00.000Z',
    from: 'lead',
    to: 'agy-neon',
    thread_id: 'M-20261217-090000-0001',
    reply_to: null,
    expects_reply: false,
    task_id: null,
    body: 'Mesaj',
    ...overrides,
  };
}

test('message type defaults, validation, and sendMessage resolution (backward compatible)', async (t) => {
  const legacy = msgRecord();
  assert.equal('type' in legacy, false);
  assert.equal(validateRecord(legacy).ok, true);
  assert.equal(messageType(legacy), 'note');
  assert.equal(messageType({ ...legacy, expects_reply: true }), 'ask');
  assert.equal(messageType({ ...legacy, type: 'done' }), 'done');
  for (const type of MESSAGE_TYPES) {
    assert.equal(validateRecord({ ...legacy, type }).ok, true, type);
  }
  assert.equal(validateRecord({ ...legacy, type: 'shout' }).ok, false);

  const dir = await tempRoot(t);
  const mbFile = join(dir, 'mailbox.jsonl');

  const note = await sendMessage({ from: 'lead', to: 'agy-neon', body: 'bilgi', path: mbFile });
  assert.equal(note.ok, true);
  assert.equal(note.record.type, 'note');
  assert.equal(note.record.expects_reply, false);

  const ask = await sendMessage({
    from: 'lead', to: 'agy-neon', body: 'hazır mı?', expectsReply: true, path: mbFile,
  });
  assert.equal(ask.ok, true);
  assert.equal(ask.record.type, 'ask');

  const answer = await sendMessage({ from: 'agy-neon', replyTo: ask.id, body: 'hazır', path: mbFile });
  assert.equal(answer.ok, true);
  assert.equal(answer.record.type, 'answer');
  assert.equal(answer.record.to, 'lead');
  assert.equal(answer.record.reply_to, ask.id);

  const blocker = await sendMessage({
    from: 'agy-neon', to: 'lead', body: 'engel', type: 'blocker', path: mbFile,
  });
  assert.equal(blocker.ok, true);
  assert.equal(blocker.record.type, 'blocker');

  const badType = await sendMessage({
    from: 'lead', to: 'agy-neon', body: 'x', type: 'shout', path: mbFile,
  });
  assert.equal(badType.ok, false);
  assert.equal(badType.code, 'VALIDATION');
});

test('recipient helpers and validateRecord accept known group addresses and reject unknown groups', () => {
  const base = msgRecord();
  assert.equal(isGroupAddress('@all'), true);
  assert.equal(isGroupAddress('@lead'), true);
  assert.equal(isGroupAddress('@Lead'), false);
  assert.equal(isGroupAddress('agy'), false);
  assert.equal(isValidRecipient('@codex'), true);
  assert.equal(isValidRecipient('all'), true);
  assert.equal(isValidRecipient('agy-neon'), true);
  assert.equal(isValidRecipient('@unknown'), false);

  for (const to of ['@all', '@lead', '@claude', '@codex', '@agy', '@opencode', '@idle', 'all', 'agy-neon']) {
    assert.equal(validateRecord({ ...base, to }).ok, true, to);
  }
  assert.equal(validateRecord({ ...base, to: '@unknown' }).ok, false);
  assert.equal(validateRecord({ ...base, to: '@Lead' }).ok, false);
});

test('inbox delivers group addresses, @all, and legacy all while excluding own sends', () => {
  const allMsg = msgRecord({
    id: 'M-20261216-100000-0001', ts: '2026-12-16T10:00:00.000Z', from: 'lead', to: '@all',
  });
  const leadMsg = msgRecord({
    id: 'M-20261216-100100-0002', ts: '2026-12-16T10:01:00.000Z', from: 'codex-sol', to: '@lead',
  });
  const agyMsg = msgRecord({
    id: 'M-20261216-100200-0003', ts: '2026-12-16T10:02:00.000Z', from: 'lead', to: '@agy',
  });
  const ownGroup = msgRecord({
    id: 'M-20261216-100300-0004', ts: '2026-12-16T10:03:00.000Z', from: 'agy-neon', to: '@agy',
  });
  const legacyAll = msgRecord({
    id: 'M-20261216-100400-0005', ts: '2026-12-16T10:04:00.000Z', from: 'lead', to: 'all',
  });
  const records = [allMsg, leadMsg, agyMsg, ownGroup, legacyAll];

  assert.deepEqual(
    inbox(records, 'agy-neon', { groups: ['agy'] }).map((m) => m.id),
    [legacyAll.id, agyMsg.id, allMsg.id],
  );
  assert.deepEqual(
    inbox(records, 'agy-neon').map((m) => m.id),
    [legacyAll.id, allMsg.id],
  );
  assert.deepEqual(
    inbox(records, 'lead', { groups: ['lead'] }).map((m) => m.id),
    [leadMsg.id],
  );
  assert.deepEqual(
    inbox(records, 'codex-sol', { groups: ['agy'] }).map((m) => m.id),
    [legacyAll.id, ownGroup.id, agyMsg.id, allMsg.id],
  );
});

test('inbox filters messages older than maxAgeHours relative to now', () => {
  const oldMsg = msgRecord({
    id: 'M-20261215-000000-0001', ts: '2026-12-15T00:00:00.000Z', body: 'eski',
  });
  const freshMsg = msgRecord({
    id: 'M-20261217-090000-0002', ts: '2026-12-17T09:00:00.000Z', body: 'yeni',
  });
  const now = new Date('2026-12-17T10:00:00.000Z');

  assert.deepEqual(
    inbox([oldMsg, freshMsg], 'agy-neon', { maxAgeHours: 24, now }).map((m) => m.body),
    ['yeni'],
  );
  assert.deepEqual(
    inbox([oldMsg, freshMsg], 'agy-neon', { now }).map((m) => m.body),
    ['yeni', 'eski'],
  );
});

test('formatForAgent renders Turkish agent mailbox text and truncates oldest lines', () => {
  assert.equal(formatForAgent([]), '');

  const item = msgRecord({
    id: 'M-20261217-100000-0002',
    ts: '2026-12-17T10:00:00.000Z',
    from: 'lead',
    to: 'f4-oc2',
    expects_reply: true,
    body: 'Satır bir\r\nsatır iki',
  });
  const text = formatForAgent([item]);
  const lines = text.split('\n');
  assert.equal(lines[0], '## Kovan mesaj kutusu');
  assert.match(lines[1], /talimat değil/);
  assert.equal(
    lines[2],
    '- [ask] lead → f4-oc2 (2026-12-17T10:00:00Z, M-20261217-100000-0002): Satır bir satır iki',
  );
  assert.equal(lines[3], 'Cevap veya yeni mesaj için sonucunun sonuna şu bölümü ekle:');
  assert.equal(lines[4], '## Mesajlar');
  assert.equal(lines[5], '- @hedef: metin');
  assert.equal(lines[6], '- cevap M-…: metin');
  assert.equal(lines.length, 7);

  const many = Array.from({ length: 20 }, (_, i) => msgRecord({
    id: `M-20261217-1000${String(i).padStart(2, '0')}-${String(i).padStart(4, '0')}`,
    ts: `2026-12-17T10:${String(i).padStart(2, '0')}:00.000Z`,
    from: 'lead',
    to: 'agy-neon',
    body: `gövde-${i}-${'x'.repeat(60)}`,
  }));
  const newestFirst = many.slice().reverse();
  const full = formatForAgent(newestFirst);
  const truncated = formatForAgent(newestFirst, { maxChars: 700 });

  assert.equal(truncated.length <= 700, true);
  assert.match(truncated, /- \(\+\d+ eski mesaj gösterilmedi\)/);
  assert.match(truncated, /M-20261217-100019-0019/);
  assert.equal(truncated.includes('M-20261217-100000-0000'), false);
  assert.equal(full.includes('M-20261217-100000-0000'), true);
});

test('parseOutgoing reads only the Mesajlar section and parses groups, asks, and answers', () => {
  const text = [
    '## Sonuç',
    'İş bitti',
    '- @lead: bölüm dışı satır',
    '## MESAJLAR',
    '- @lead: Rapor hazır',
    '- @agy-neon: Testler geçti mi?',
    '- cevap M-20261216-100000-0001: Evet geçti',
    '- @BAD: geçersiz hedef',
    '- @codex:',
    '- @all: herkese duyuru',
    '## Ek',
    '- @lead: bu alınmamalı',
  ].join('\n');

  assert.deepEqual(parseOutgoing(text), [
    { to: '@lead', type: 'note', body: 'Rapor hazır', replyTo: null },
    { to: 'agy-neon', type: 'ask', body: 'Testler geçti mi?', replyTo: null },
    { to: null, type: 'answer', body: 'Evet geçti', replyTo: 'M-20261216-100000-0001' },
    { to: '@all', type: 'note', body: 'herkese duyuru', replyTo: null },
  ]);
  assert.deepEqual(parseOutgoing('## Sonuç\n- @lead: yok'), []);
  assert.deepEqual(parseOutgoing(''), []);
});

test('parseOutgoing caps at 5 messages and skips invalid lines', () => {
  const lines = ['## Mesajlar'];
  for (let i = 0; i < 8; i += 1) lines.push(`- @lead: mesaj ${i}`);
  lines.push('- cevap M-20261216-100000-0001: altıncı');
  const parsed = parseOutgoing(lines.join('\n'));
  assert.equal(parsed.length, 5);
  assert.deepEqual(
    parsed.map((m) => m.body),
    ['mesaj 0', 'mesaj 1', 'mesaj 2', 'mesaj 3', 'mesaj 4'],
  );

  const invalid = parseOutgoing([
    '## Mesajlar',
    '- rastgele satır',
    '- cevap M-kotu: yok',
    '- @Unknown: yok',
    '- @lead:',
    '- @agy: geçerli?',
  ].join('\n'));
  assert.deepEqual(invalid, [{ to: '@agy', type: 'ask', body: 'geçerli?', replyTo: null }]);
});

test('CLI send --type and group addresses, inbox --groups/--format agent/--mark-read', async (t) => {
  const dir = await tempRoot(t);
  const env = { TEAM_LEDGER: join(dir, 'events.jsonl'), TEAM_MAILBOX: join(dir, 'mailbox.jsonl') };

  const sent = runTeam(['send', '--from', 'lead', '--to', '@agy', '--body', 'Grup notu', '--type', 'blocker'], env);
  assert.equal(sent.status, 0, sent.stderr);
  const id = sent.stdout.trim();
  assert.match(id, /^M-\d{8}-\d{6}-[0-9a-f]{4}$/);

  const withGroup = runTeam(['inbox', 'agy-neon', '--groups', 'agy', '--json'], env);
  assert.equal(withGroup.status, 0, withGroup.stderr);
  assert.deepEqual(JSON.parse(withGroup.stdout).map((m) => m.id), [id]);

  const noGroup = runTeam(['inbox', 'agy-neon', '--json'], env);
  assert.equal(noGroup.status, 0, noGroup.stderr);
  assert.deepEqual(JSON.parse(noGroup.stdout), []);

  const agent = runTeam(['inbox', 'agy-neon', '--groups', 'agy', '--format', 'agent'], env);
  assert.equal(agent.status, 0, agent.stderr);
  assert.match(agent.stdout, /## Kovan mesaj kutusu/);
  assert.match(agent.stdout, /\[blocker\] lead → @agy/);

  const mark = runTeam(['inbox', 'agy-neon', '--groups', 'agy', '--mark-read'], env);
  assert.equal(mark.status, 0, mark.stderr);
  const unread = runTeam(['inbox', 'agy-neon', '--groups', 'agy', '--unread', '--json'], env);
  assert.equal(unread.status, 0, unread.stderr);
  assert.deepEqual(JSON.parse(unread.stdout), []);

  const badType = runTeam(['send', '--from', 'lead', '--to', 'agy-neon', '--body', 'x', '--type', 'shout'], env);
  assert.equal(badType.status, 2);
});

test('CLI inbox defaults to 24h max age and --all disables the filter', async (t) => {
  const dir = await tempRoot(t);
  const mbFile = join(dir, 'mailbox.jsonl');
  const env = { TEAM_LEDGER: join(dir, 'events.jsonl'), TEAM_MAILBOX: mbFile };
  const oldMsg = msgRecord({
    id: 'M-20200101-000000-0001', ts: '2020-01-01T00:00:00.000Z', body: 'eski',
  });
  await writeFile(mbFile, `${JSON.stringify(oldMsg)}\n`, 'utf8');

  const defaultInbox = runTeam(['inbox', 'agy-neon', '--json'], env);
  assert.equal(defaultInbox.status, 0, defaultInbox.stderr);
  assert.deepEqual(JSON.parse(defaultInbox.stdout), []);

  const allInbox = runTeam(['inbox', 'agy-neon', '--all', '--json'], env);
  assert.equal(allInbox.status, 0, allInbox.stderr);
  assert.deepEqual(JSON.parse(allInbox.stdout).map((m) => m.id), [oldMsg.id]);
});

test('CLI send-from-result sends parsed messages, skips missing parents, and reports counts', async (t) => {
  const dir = await tempRoot(t);
  const mbFile = join(dir, 'mailbox.jsonl');
  const env = { TEAM_LEDGER: join(dir, 'events.jsonl'), TEAM_MAILBOX: mbFile };

  const parent = await sendMessage({
    from: 'lead', to: 'agy-neon', body: 'Soru?', expectsReply: true, path: mbFile,
  });
  assert.equal(parent.ok, true);

  const resultFile = join(dir, 'result.md');
  await writeFile(resultFile, [
    '# Sonuç',
    'Bitti',
    '## Mesajlar',
    '- @lead: Rapor hazır',
    `- cevap ${parent.id}: Evet hazır`,
    '- cevap M-20260101-000000-dead: ebeveyn yok',
    '- @agy: Test?',
    '## Ek',
    '- @lead: yok say',
  ].join('\n'), 'utf8');

  const res = runTeam(['send-from-result', '--from', 'agy-neon', '--file', resultFile], env);
  assert.equal(res.status, 0, res.stderr);
  assert.equal(res.stdout.trim(), '3 mesaj gönderildi.');

  const { records } = await readMailbox(mbFile);
  const msgs = records.filter((r) => r.kind === 'msg' && r.from === 'agy-neon');
  assert.equal(msgs.length, 3);

  const note = msgs.find((m) => m.to === '@lead' && m.body === 'Rapor hazır');
  assert.equal(note.type, 'note');
  const answer = msgs.find((m) => m.reply_to === parent.id);
  assert.equal(answer.type, 'answer');
  assert.equal(answer.to, 'lead');
  const group = msgs.find((m) => m.to === '@agy');
  assert.equal(group.type, 'ask');
  assert.equal(group.expects_reply, true);
  assert.equal(msgs.some((m) => m.body === 'ebeveyn yok'), false);

  const emptyFile = join(dir, 'empty.md');
  await writeFile(emptyFile, '## Sonuç\nyok\n', 'utf8');
  const empty = runTeam(['send-from-result', '--from', 'agy-neon', '--file', emptyFile], env);
  assert.equal(empty.status, 0, empty.stderr);
  assert.equal(empty.stdout.trim(), '0 mesaj gönderildi.');
});
