import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  launchAgent,
  listAgents,
  orcaBin,
  readAgent,
  runOrca,
  sendToAgent,
  summarizeAgents,
} from '../lib/orca.mjs';
import {
  formatOrcaAgentTable,
  formatOrcaEntries,
  formatOrcaStatusLine,
  main,
} from '../bin/team.mjs';

const teamBinPath = fileURLToPath(new URL('../bin/team.mjs', import.meta.url));
const VALID_SESSION_ID = '3217727c-e9b7-4aa0-a0ef-ce69ed0aaf16';

async function tempRoot(t) {
  const root = await mkdtemp(join(tmpdir(), 'zs-kit-orca-test-'));
  t.after(() => rm(root, { recursive: true, force: true, maxRetries: 3 }));
  return root;
}

function fakeOkExec(result, spy) {
  return async (file, args, options) => {
    if (spy) spy.push({ file, args, options });
    return {
      stdout: JSON.stringify({ id: '00000000-0000-0000-0000-000000000001', ok: true, result }),
      stderr: '',
      code: 0,
    };
  };
}

test('orcaBin resolves ORCA_BIN, off (case-insensitive), win32 LOCALAPPDATA default, and non-win32 fallback', () => {
  assert.equal(orcaBin({ ORCA_BIN: 'off' }, 'win32'), null);
  assert.equal(orcaBin({ ORCA_BIN: 'OFF' }, 'win32'), null);
  assert.equal(orcaBin({ ORCA_BIN: ' Off ' }, 'linux'), null);
  assert.equal(orcaBin({ orca_bin: 'off' }, 'win32'), null);
  assert.equal(orcaBin({ orca_bin: 'C:\\custom\\orca.exe' }, 'win32'), 'C:\\custom\\orca.exe');
  assert.equal(orcaBin({ ORCA_BIN: '/usr/local/bin/orca' }, 'linux'), '/usr/local/bin/orca');

  assert.equal(
    orcaBin({ LOCALAPPDATA: 'C:\\Users\\alice\\AppData\\Local' }, 'win32'),
    join('C:\\Users\\alice\\AppData\\Local', 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
  );
  assert.equal(
    orcaBin({ localappdata: 'C:\\Users\\alice\\AppData\\Local' }, 'win32'),
    join('C:\\Users\\alice\\AppData\\Local', 'Programs', 'orca', 'resources', 'bin', 'orca.exe'),
  );
  assert.equal(orcaBin({}, 'win32'), null);
  assert.equal(orcaBin({}, 'linux'), 'orca');
  assert.equal(orcaBin({}, 'darwin'), 'orca');
});

test('runOrca appends --json, disables shell, sets windowsHide, and handles success/error/non-JSON/spawn/timeout', async () => {
  const calls = [];
  const env = { ORCA_BIN: 'C:\\fake\\orca.exe' };

  const okRes = await runOrca(['status'], { env, exec: fakeOkExec({ ready: true }, calls) });
  assert.deepEqual(okRes, { ok: true, result: { ready: true } });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].file, 'C:\\fake\\orca.exe');
  assert.deepEqual(calls[0].args, ['status', '--json']);
  assert.equal(calls[0].options.shell, false);
  assert.equal(calls[0].options.windowsHide, true);

  // Disabled bridge never calls exec
  let calledWhenDisabled = false;
  const disabledRes = await runOrca(['status'], {
    env: { ORCA_BIN: 'OFF' },
    exec: async () => {
      calledWhenDisabled = true;
      return { stdout: '{}', stderr: '', code: 0 };
    },
  });
  assert.equal(calledWhenDisabled, false);
  assert.equal(disabledRes.ok, false);
  assert.equal(disabledRes.code, 'DISABLED');

  // Orca structured error (exit code 1 with ok:false JSON)
  const orcaErrRes = await runOrca(['agent', 'read', `orca_session_id:${VALID_SESSION_ID}`], {
    env,
    exec: async () => ({
      stdout: JSON.stringify({
        id: '1',
        ok: false,
        error: { code: 'agent_unknown', message: 'No agent on this Orca.' },
      }),
      stderr: '',
      code: 1,
    }),
  });
  assert.equal(orcaErrRes.ok, false);
  assert.equal(orcaErrRes.code, 'ORCA_ERROR');
  assert.equal(orcaErrRes.orcaCode, 'agent_unknown');
  assert.equal(orcaErrRes.orcaMessage, 'No agent on this Orca.');
  assert.match(orcaErrRes.error, /agent_unknown/);
  assert.match(orcaErrRes.error, /No agent on this Orca\./);

  // Non-JSON output
  const nonJsonRes = await runOrca(['status'], {
    env,
    exec: async () => ({ stdout: 'Orca daemon is not running', stderr: '', code: 1 }),
  });
  assert.equal(nonJsonRes.ok, false);
  assert.equal(nonJsonRes.code, 'UNAVAILABLE');

  // Spawn error (thrown exception)
  const spawnErrRes = await runOrca(['status'], {
    env,
    exec: async () => {
      const err = new Error('spawn ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
  });
  assert.equal(spawnErrRes.ok, false);
  assert.equal(spawnErrRes.code, 'UNAVAILABLE');

  // Timeout
  const timeoutRes = await runOrca(['status'], {
    env,
    timeoutMs: 50,
    exec: async () => ({ stdout: '', stderr: 'timed out', code: 'TIMEOUT' }),
  });
  assert.equal(timeoutRes.ok, false);
  assert.equal(timeoutRes.code, 'UNAVAILABLE');
});

test('validation rejects invalid session ids, agent ids, surfaces, effort without model, bad text, and forbidden bypass flags before spawning', async () => {
  let spawnCount = 0;
  const neverExec = async () => {
    spawnCount += 1;
    return { stdout: '{"ok":true,"result":{}}', stderr: '', code: 0 };
  };
  const opts = { env: { ORCA_BIN: 'C:\\fake\\orca.exe' }, exec: neverExec };

  // Bad session ids
  for (const badId of ['', 'not-a-uuid', '3217727c-e9b7-4aa0-a0ef-ce69ed0aaf1z', `${VALID_SESSION_ID} --yolo`]) {
    const r1 = await readAgent(badId, {}, opts);
    assert.equal(r1.ok, false);
    assert.equal(r1.code, 'VALIDATION');
    const r2 = await sendToAgent(badId, 'merhaba', opts);
    assert.equal(r2.ok, false);
    assert.equal(r2.code, 'VALIDATION');
  }

  // Bad limit
  assert.equal((await readAgent(VALID_SESSION_ID, { limit: 0 }, opts)).code, 'VALIDATION');
  assert.equal((await readAgent(VALID_SESSION_ID, { limit: -5 }, opts)).code, 'VALIDATION');
  assert.equal((await readAgent(VALID_SESSION_ID, { limit: 1.5 }, opts)).code, 'VALIDATION');

  // Bad text / prompt lengths
  assert.equal((await sendToAgent(VALID_SESSION_ID, '   ', opts)).code, 'VALIDATION');
  assert.equal((await sendToAgent(VALID_SESSION_ID, 'x'.repeat(8001), opts)).code, 'VALIDATION');
  assert.equal((await launchAgent({ agent: 'claude', prompt: '' }, opts)).code, 'VALIDATION');
  assert.equal((await launchAgent({ agent: 'claude', prompt: 'x'.repeat(8001) }, opts)).code, 'VALIDATION');

  // Bad agent ids
  for (const badAgent of ['', 'Claude', '-claude', '1agent', 'a'.repeat(65), 'claude --yolo']) {
    const r = await launchAgent({ agent: badAgent, prompt: 'test' }, opts);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'VALIDATION');
  }

  // Bad surface
  const badSurface = await launchAgent({ agent: 'claude', prompt: 'test', surface: 'window' }, opts);
  assert.equal(badSurface.code, 'VALIDATION');

  // Effort without model
  const effortNoModel = await launchAgent({ agent: 'claude', prompt: 'test', effort: 'high' }, opts);
  assert.equal(effortNoModel.code, 'VALIDATION');

  // Forbidden bypass flags in model, agent, worktree, effort, and raw runOrca args
  const forbiddenCases = [
    { agent: 'claude', prompt: 'test', model: '--yolo' },
    { agent: 'claude', prompt: 'test', model: 'sonnet --dangerously-skip-permissions' },
    { agent: 'claude', prompt: 'test', model: 'claude-sonnet', effort: 'BYPASS' },
    { agent: 'claude', prompt: 'test', worktree: 'C:\\repo\\--full-auto' },
    { agent: 'claude', prompt: 'test', worktree: 'C:\\repo\\approval_policy=never' },
    { agent: 'skip-permissions', prompt: 'test' },
  ];
  for (const params of forbiddenCases) {
    const r = await launchAgent(params, opts);
    assert.equal(r.ok, false);
    assert.equal(r.code, 'VALIDATION');
  }

  const rawForbidden = await runOrca(['agent', 'launch', '--agent', 'claude', '--YOLO'], opts);
  assert.equal(rawForbidden.code, 'VALIDATION');

  assert.equal(spawnCount, 0, 'exec must never be called on validation failures');

  // Free-text prompt and sendToAgent body MAY mention bypass words
  const calls = [];
  const okOpts = { env: { ORCA_BIN: 'C:\\fake\\orca.exe' }, exec: fakeOkExec({ orcaSessionId: VALID_SESSION_ID }, calls) };
  const promptOk = await launchAgent({
    agent: 'claude',
    prompt: 'Never pass --yolo or bypass or --full-auto flags.',
    worktree: './my-repo',
    model: 'claude-sonnet-4-5',
    effort: 'medium',
    surface: 'chat',
  }, okOpts);
  assert.equal(promptOk.ok, true);
  assert.deepEqual(calls[0].args, [
    'agent', 'launch',
    '--agent', 'claude',
    '--worktree', `path:${resolve('./my-repo')}`,
    '--prompt', 'Never pass --yolo or bypass or --full-auto flags.',
    '--model', 'claude-sonnet-4-5',
    '--effort', 'medium',
    '--surface', 'chat',
    '--json',
  ]);

  const sendOk = await sendToAgent(VALID_SESSION_ID, 'Please check approval_policy docs without --dangerously flags', okOpts);
  assert.equal(sendOk.ok, true);
});

test('summarizeAgents counts total, blocked, working, and byAgent accurately', () => {
  assert.deepEqual(summarizeAgents([]), { total: 0, blocked: 0, working: 0, byAgent: {} });
  assert.deepEqual(summarizeAgents([
    { agent: 'antigravity', state: 'blocked' },
    { agent: 'claude', state: 'working' },
    { agent: 'claude', state: 'done' },
    { agent: 'codex', state: 'blocked' },
  ]), {
    total: 4,
    blocked: 2,
    working: 1,
    byAgent: { antigravity: 1, claude: 2, codex: 1 },
  });
});

test('status appends Orca summary line with fake agents, omits when disabled/unavailable/empty, and keeps --json unchanged', async (t) => {
  const dir = await tempRoot(t);
  const ledgerFile = join(dir, 'events.jsonl');
  await writeFile(ledgerFile, '', 'utf8');

  const fakeAgents = [
    { orcaSessionId: VALID_SESSION_ID, agent: 'antigravity', state: 'blocked', title: 'Check Git' },
    { orcaSessionId: '11111111-1111-1111-1111-111111111111', agent: 'claude', state: 'working', title: 'Build' },
  ];

  // Helper directly
  const line = await formatOrcaStatusLine({
    env: { ORCA_BIN: 'C:\\fake\\orca.exe' },
    exec: fakeOkExec({ agents: fakeAgents }),
  });
  assert.equal(line, 'Orca: 2 ajan, 1 seni bekliyor\n');

  assert.equal(await formatOrcaStatusLine({
    env: { ORCA_BIN: 'off' },
    exec: fakeOkExec({ agents: fakeAgents }),
  }), '');

  assert.equal(await formatOrcaStatusLine({
    env: { ORCA_BIN: 'C:\\fake\\orca.exe' },
    exec: fakeOkExec({ agents: [] }),
  }), '');

  assert.equal(await formatOrcaStatusLine({
    env: { ORCA_BIN: 'C:\\fake\\orca.exe' },
    exec: async () => { throw new Error('ENOENT'); },
  }), '');

  // Full main(['status', ...]) with injected exec
  let outWithAgents = '';
  const codeWith = await main(['status', '--ledger', ledgerFile], {
    env: { ORCA_BIN: 'C:\\fake\\orca.exe' },
    orcaExec: fakeOkExec({ agents: fakeAgents }),
    write: (text) => { outWithAgents += text; },
  });
  assert.equal(codeWith, 0);
  assert.match(outWithAgents, /Orca: 2 ajan, 1 seni bekliyor\n$/);

  let outDisabled = '';
  const codeDisabled = await main(['status', '--ledger', ledgerFile], {
    env: { ORCA_BIN: 'off' },
    orcaExec: fakeOkExec({ agents: fakeAgents }),
    write: (text) => { outDisabled += text; },
  });
  assert.equal(codeDisabled, 0);
  assert.doesNotMatch(outDisabled, /Orca:/);
  assert.equal(outWithAgents, `${outDisabled}Orca: 2 ajan, 1 seni bekliyor\n`);

  // --json must not include Orca text line and must remain valid JSON
  let outJson = '';
  const codeJson = await main(['status', '--ledger', ledgerFile, '--json'], {
    env: { ORCA_BIN: 'C:\\fake\\orca.exe' },
    orcaExec: fakeOkExec({ agents: fakeAgents }),
    write: (text) => { outJson += text; },
  });
  assert.equal(codeJson, 0);
  const parsed = JSON.parse(outJson);
  assert.deepEqual(Object.keys(parsed).sort(), ['invalid', 'tasks', 'violations']);

  // Subprocess byte-identical check with ORCA_BIN=off
  const sub = spawnSync(process.execPath, [teamBinPath, 'status', '--ledger', ledgerFile], {
    encoding: 'utf8',
    env: { ...process.env, TEAM_LEDGER: ledgerFile, TEAM_MAILBOX: 'off', ORCA_BIN: 'off' },
  });
  assert.equal(sub.status, 0, sub.stderr);
  assert.equal(sub.stdout, outDisabled);
});

test('orca list, read, send, launch CLI formatting and error handling', async (t) => {
  const dir = await tempRoot(t);
  const env = { ORCA_BIN: 'C:\\fake\\orca.exe' };

  // Empty list -> (ajan yok)
  assert.equal(formatOrcaAgentTable([]), '(ajan yok)\n');

  // Populated list with >60 char message preview truncation
  const longMsg = 'A'.repeat(75);
  let listOut = '';
  const listCode = await main(['orca', 'list'], {
    env,
    orcaExec: fakeOkExec({
      agents: [{
        orcaSessionId: VALID_SESSION_ID,
        agent: 'antigravity',
        state: 'blocked',
        title: 'Check Git Version',
        lastAssistantMessage: longMsg,
      }],
    }),
    write: (text) => { listOut += text; },
  });
  assert.equal(listCode, 0);
  assert.match(listOut, /Oturum\s+\| Ajan\s+\| Durum\s+\| Başlık\s+\| Son mesaj/);
  assert.match(listOut, new RegExp(VALID_SESSION_ID));
  assert.match(listOut, /antigravity/);
  assert.match(listOut, /blocked/);
  assert.match(listOut, /Check Git Version/);
  assert.match(listOut, new RegExp(`${'A'.repeat(59)}…`));
  assert.doesNotMatch(listOut, new RegExp('A'.repeat(60)));

  // orca read formatting incl. [ONAY BEKLİYOR], [onay], [kullanıcı], [ajan], [araç], unknown kind
  const formattedEntries = formatOrcaEntries([
    { kind: 'message', role: 'user', text: 'git sürümüne bak' },
    { kind: 'message', role: 'assistant', text: 'Kontrol ediyorum' },
    { kind: 'tool', name: 'execute', state: 'running' },
    { kind: 'approval', text: 'git --version', pending: true },
    { kind: 'approval', text: 'ls -la', pending: false },
    { kind: 'system_note', text: 'ignored' },
  ]);
  assert.equal(formattedEntries, [
    '[kullanıcı] git sürümüne bak',
    '[ajan] Kontrol ediyorum',
    '[araç] execute (running)',
    '[ONAY BEKLİYOR] git --version',
    '[onay] ls -la',
    '[system_note]',
    '',
  ].join('\n'));

  const readCalls = [];
  let readOut = '';
  const readCode = await main(['orca', 'read', VALID_SESSION_ID, '--limit', '10'], {
    env,
    orcaExec: fakeOkExec({
      orcaSessionId: VALID_SESSION_ID,
      entries: [{ kind: 'approval', text: 'git status', pending: true }],
    }, readCalls),
    write: (text) => { readOut += text; },
  });
  assert.equal(readCode, 0);
  assert.equal(readOut, '[ONAY BEKLİYOR] git status\n');
  assert.deepEqual(readCalls[0].args, ['agent', 'read', `orca_session_id:${VALID_SESSION_ID}`, '--limit', '10', '--json']);

  // orca send with --body-file
  const bodyFile = join(dir, 'msg.txt');
  await writeFile(bodyFile, 'Devam edebilirsin', 'utf8');
  let sendOut = '';
  const sendCode = await main(['orca', 'send', VALID_SESSION_ID, '--body-file', bodyFile], {
    env,
    orcaExec: fakeOkExec({ delivered: true }),
    write: (text) => { sendOut += text; },
  });
  assert.equal(sendCode, 0);
  assert.equal(sendOut, 'gönderildi\n');

  // orca launch prints orcaSessionId if present at top level, else JSON
  let launchOut1 = '';
  const launchCode1 = await main(['orca', 'launch', '--agent', 'claude', '--prompt', 'Selam'], {
    env,
    orcaExec: fakeOkExec({ orcaSessionId: VALID_SESSION_ID, status: 'started' }),
    write: (text) => { launchOut1 += text; },
  });
  assert.equal(launchCode1, 0);
  assert.equal(launchOut1, `${VALID_SESSION_ID}\n`);

  let launchOut2 = '';
  const launchCode2 = await main(['orca', 'launch', '--agent', 'claude', '--prompt', 'Selam'], {
    env,
    orcaExec: fakeOkExec({ started: true }),
    write: (text) => { launchOut2 += text; },
  });
  assert.equal(launchCode2, 0);
  assert.deepEqual(JSON.parse(launchOut2), { started: true });

  // Error handling: DISABLED, UNAVAILABLE, ORCA_ERROR, VALIDATION (CLI exit 2)
  let errDisabled = '';
  assert.equal(await main(['orca', 'list'], {
    env: { ORCA_BIN: 'off' },
    writeErr: (t) => { errDisabled += t; },
  }), 1);
  assert.equal(errDisabled, 'team: Orca köprüsü kapalı.\n');

  let errUnavailable = '';
  assert.equal(await main(['orca', 'list'], {
    env,
    orcaExec: async () => { throw new Error('ENOENT'); },
    writeErr: (t) => { errUnavailable += t; },
  }), 1);
  assert.equal(errUnavailable, 'team: Orca çalışmıyor veya ulaşılamıyor.\n');

  let errOrca = '';
  assert.equal(await main(['orca', 'read', VALID_SESSION_ID], {
    env,
    orcaExec: async () => ({
      stdout: JSON.stringify({ ok: false, error: { code: 'agent_unknown', message: 'Bulunamadı' } }),
      stderr: '',
      code: 1,
    }),
    writeErr: (t) => { errOrca += t; },
  }), 1);
  assert.equal(errOrca, 'team: Orca hatası (agent_unknown): Bulunamadı\n');

  // Validation error via CLI subprocess exits 2 with USAGE
  const badSub = spawnSync(process.execPath, [teamBinPath, 'orca', 'read', 'bad-id'], {
    encoding: 'utf8',
    env: { ...process.env, ORCA_BIN: 'C:\\fake\\orca.exe' },
  });
  assert.equal(badSub.status, 2);
  assert.match(badSub.stderr, /Kullanım:/);
});
