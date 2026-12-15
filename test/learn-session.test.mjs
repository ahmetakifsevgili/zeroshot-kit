import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { escalationLearningSession, runWithEscalation } from '../lib/escalate.mjs';
import { listLearningCandidates } from '../lib/learn.mjs';
import { buildMorningReport } from '../lib/morning.mjs';

const now = new Date('2026-12-15T08:00:00Z');

test('learning candidate listing preserves session and scope', async () => {
  assert.deepEqual(await listLearningCandidates({ env: {}, exec: async () =>
    '{"candidates":[{"candidate":"lesson","session":"esc-one","scope":"kit"}]}' }),
  [{ text: 'lesson', session: 'esc-one', scope: 'kit' }]);
});

test('escalations use a unique fallback session and explicit council command', async (t) => {
  assert.equal(escalationLearningSession({}, {}, 'D:/runs/20261215-003843'), 'esc-20261215-003843');
  assert.equal(escalationLearningSession({ task_id: 'task-session' }, {}, 'D:/runs/record'), 'task-session');
  assert.equal(escalationLearningSession({}, { teamTaskId: 'result-session' }, 'D:/runs/record'), 'result-session');
  const root = await mkdtemp(join(tmpdir(), 'zs-learn-session-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  async function run(task = {}, exitCodes = [1, 0]) {
    let index = 0;
    let candidate;
    await runWithEscalation({ config: {}, task: { cwd: root, title: 'task', risk: 'normal', ...task }, options: {}, routing: {}, escalation: true,
      selectFn: (_config, _task, _routing, excluded) => ({ worker: { id: `w${excluded.size}` } }), refreshFn: async () => {}, log: () => {},
      learningRecorder: async (value) => { candidate = value; return { recorded: true }; },
      runTaskFn: async () => ({ exitCode: exitCodes[index] ?? 0, runDir: join(root, `20261215-00384${index++}`) }),
    });
    const record = JSON.parse(await readFile(join(root, '20261215-003840', 'escalation.json'), 'utf8'));
    return { candidate, record };
  }
  const withoutTask = await run();
  const withTask = await run({ task_id: 'task-session' });
  assert.equal(withTask.record.attempts.length, 2);
  const failed = await run({ task_id: 'task-session' }, [1, 1]);
  assert.match(failed.record.councilCommand, /--explicit/);
});

test('morning report gives per-candidate approve and reject commands and warns on shared pairs', () => {
  const report = buildMorningReport({ now, sinceLabel: '24h', tasks: [], proposals: [], papercuts: [], lanes: [], quotaRequested: false,
    learningCandidates: [
      { text: 'First lesson', session: 'session-a', scope: 'scope-a' },
      { text: 'Second lesson', session: 'session-a', scope: 'scope-a' },
    ] });
  assert.match(report, /-Session "session-a" -Scope "scope-a"/);
  assert.match(report, /-Command Promote/);
  assert.match(report, /-Command Reject/);
  assert.match(report, /yalnızca birlikte çözülebilir/);
});
