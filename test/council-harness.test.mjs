import assert from 'node:assert/strict';
import test from 'node:test';
import { buildMemberInvocation } from '../lib/council-runner.mjs';

const AGY_CLAUDE_SONNET = {
  id: 'agy-claude-sonnet',
  priority: 1,
  harness: 'antigravity',
  provider: 'google',
  model: 'claude-sonnet-5-5-low',
  family: 'anthropic',
  quotaRow: 'antigravity-claude',
  roles: ['reviewer', 'worker'],
  tier: 2,
  enabled: true,
};

const AGY_CLAUDE_OPUS = {
  id: 'agy-claude-opus',
  harness: 'antigravity',
  provider: 'google',
  model: 'claude-opus-5-5-high',
  family: 'anthropic',
  quotaRow: 'antigravity-claude',
  roles: ['reviewer', 'worker'],
  tier: 3,
  strong: true,
  enabled: true,
};

const CLAUDE_SONNET = {
  id: 'claude-sonnet',
  harness: 'claude',
  provider: 'anthropic',
  model: 'claude-sonnet-5-5',
  family: 'anthropic',
  quotaRow: 'claude',
  roles: ['reviewer'],
  tier: 2,
  priority: 90,
  enabled: true,
};

const CODEX_SOL = {
  id: 'codex-sol',
  harness: 'codex',
  provider: 'openai',
  model: 'gpt-6.2-sol',
  effort: 'medium',
  family: 'openai',
  quotaRow: 'codex',
  roles: ['worker', 'reviewer'],
  tier: 2,
  enabled: true,
};

function routeValue(args) {
  const idx = args.indexOf('-Route');
  return idx >= 0 ? args[idx + 1] : null;
}

test('buildMemberInvocation routes antigravity harness with anthropic family to agy dispatch', () => {
  for (const member of [AGY_CLAUDE_SONNET, AGY_CLAUDE_OPUS]) {
    const spec = buildMemberInvocation({ member, cwd: 'D:\\repo', runDir: 'D:\\run', taskId: `T-${member.id}` });
    assert.equal(spec.kind, 'dispatch');
    assert.equal(spec.program, 'pwsh');
    assert.equal(routeValue(spec.args), 'agy');
    assert.ok(spec.args.includes('-Model'));
    assert.equal(spec.args[spec.args.indexOf('-Model') + 1], member.model);
    assert.equal(spec.args[spec.args.indexOf('-Mode') + 1], 'read');
    assert.ok(spec.briefFile);
    assert.ok(spec.resultFile);
    assert.equal(spec.effectiveRunDir, 'D:\\run');
  }
});

test('buildMemberInvocation routes claude harness to claude CLI', () => {
  const spec = buildMemberInvocation({ member: CLAUDE_SONNET, cwd: 'D:\\repo' });
  assert.equal(spec.kind, 'claude');
  assert.equal(spec.program, 'claude');
  assert.deepEqual(spec.args, ['-p', '--model', 'claude-sonnet-5-5', '--permission-mode', 'plan']);
  assert.equal(spec.briefFile, null);
  assert.equal(spec.resultFile, null);
});

test('buildMemberInvocation routes codex harness to codex dispatch', () => {
  const spec = buildMemberInvocation({ member: CODEX_SOL, cwd: 'D:\\repo', runDir: 'D:\\run', taskId: 'T-codex' });
  assert.equal(spec.kind, 'dispatch');
  assert.equal(spec.program, 'pwsh');
  assert.equal(routeValue(spec.args), 'codex');
  assert.equal(spec.args[spec.args.indexOf('-Model') + 1], 'gpt-6.2-sol');
});

test('buildMemberInvocation falls back to family when harness is omitted', () => {
  const anthropicSpec = buildMemberInvocation({
    member: { id: 'legacy-claude', family: 'anthropic', model: 'claude-sonnet-5-5' },
    cwd: 'D:\\repo',
  });
  assert.equal(anthropicSpec.kind, 'claude');
  assert.equal(anthropicSpec.program, 'claude');

  const openaiSpec = buildMemberInvocation({
    member: { id: 'legacy-codex', family: 'openai', model: 'gpt-6.2-sol' },
    cwd: 'D:\\repo',
    runDir: 'D:\\run',
  });
  assert.equal(openaiSpec.kind, 'dispatch');
  assert.equal(routeValue(openaiSpec.args), 'codex');

  const googleSpec = buildMemberInvocation({
    member: { id: 'legacy-agy', family: 'google', model: 'gemini-4-neon-medium' },
    cwd: 'D:\\repo',
    runDir: 'D:\\run',
  });
  assert.equal(googleSpec.kind, 'dispatch');
  assert.equal(routeValue(googleSpec.args), 'agy');
});

test('buildMemberInvocation throws on unsupported harness or unknown family', () => {
  assert.throws(
    () => buildMemberInvocation({
      member: { id: 'or-deepseek-flash', harness: 'pi', family: 'deepseek', model: 'deepseek/deepseek-v4.1-flash' },
      cwd: 'D:\\repo',
    }),
    /pi/,
  );

  assert.throws(
    () => buildMemberInvocation({
      member: { id: 'unknown-member', family: 'unknown-fam', model: 'm1' },
      cwd: 'D:\\repo',
    }),
    /unknown-fam/,
  );
});
