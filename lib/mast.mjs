const rules = [
  { category: 'inter_agent', reason: 'source guard changed', matches: (d) => d.sourceGuard?.changed === true },
  { category: 'inter_agent', reason: 'scope or test-gate rejection', matches: (d) => /scope|test.?gate|allowed.?path|test.?edit|outside.*allow/i.test(reasonText(d)) },
  { category: 'spec_design', reason: 'setup failed', matches: (d) => reasonText(d).includes('setup_failed') },
  { category: 'inter_agent', reason: 'reviewer rejected', matches: (d) => /review.*(reject|fail)|acceptance.*reject|verdict.*reject/i.test(reasonText(d)) },
  { category: 'verification', reason: 'verification failed or iteration cap reached', matches: (d) => /tests_failed|change_attempts_exhausted|test.*fail|acceptance.*fail/i.test(reasonText(d)) },
];

function reasonText(decision) {
  const terminal = decision?.terminalResult;
  return [terminal?.reason, terminal?.error, terminal?.message, decision?.reason, decision?.error]
    .filter((value) => typeof value === 'string').join(' ').toLowerCase();
}

export function classifyFailure(decision) {
  if (!decision || typeof decision !== 'object' || Array.isArray(decision)) return { category: 'unknown', reason: 'unrecognized decision shape' };
  if (decision.terminalResult?.status === 'succeeded') return null;
  if (decision.terminalResult?.status !== 'failed' && decision.exitCode === 0) return { category: 'unknown', reason: 'unrecognized decision shape' };
  for (const rule of rules) if (rule.matches(decision)) return { category: rule.category, reason: rule.reason };
  return { category: 'unknown', reason: 'unrecognized decision shape' };
}
