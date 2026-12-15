import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

// Keep in sync with the source guard reason in lib/run.mjs.
const sourceReason = 'kaynak depo kirlendi';

function failureText(decision) {
  const details = [decision.terminalResult?.context, decision.failures];
  return details.map((value) => typeof value === 'string' ? value : JSON.stringify(value ?? '')).join('\n').toLowerCase();
}

function isEnvironmentFailure(decision) {
  const { terminalResult } = decision;
  if (terminalResult?.reason === sourceReason || decision.reason === sourceReason) return true;
  if (terminalResult?.reason !== 'worker_failed') return false;
  const text = failureText(decision);
  return text.includes('provider failure') || text.includes('process teardown failed');
}

function inspectRunLog(text) {
  let workerRan = null;
  let reviewerVerdict = null;
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let event;
    try {
      event = JSON.parse(trimmed);
    } catch {
      continue;
    }
    if (!event || typeof event !== 'object') continue;
    for (const snapshot of [event, event.data, event.run, event.status, event.data?.status, event.run?.status]) {
      if (!snapshot || typeof snapshot !== 'object') continue;
      if (snapshot.node === 'worker') workerRan = true;
      if (Array.isArray(snapshot.activeExecutions)) {
        for (const execution of snapshot.activeExecutions) {
          if (execution?.node === 'worker') workerRan = true;
        }
      }
      if ((snapshot.node === 'acceptance' || snapshot.node === 'code') &&
          ['accepted', 'rejected'].includes(snapshot.verdict ?? snapshot.signal?.verdict ?? snapshot.signals?.verdict)) {
        reviewerVerdict = true;
      }
    }
  }
  return { workerRan, reviewerVerdict };
}

export async function readHistory(root) {
  const entries = await readdir(root, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const history = [];
  for (const entry of entries) {
    if (!entry.isDirectory() || entry.name.startsWith('.') || entry.name.startsWith('batch-')) continue;
    try {
      const decision = JSON.parse(await readFile(join(root, entry.name, 'decision.json'), 'utf8'));
      if (decision?.terminalResult && Number.isFinite(Date.parse(decision.collectedAt))) {
        if (decision.workerRan === undefined || decision.reviewerVerdict === undefined) {
          const rawLog = await readFile(join(root, entry.name, 'run.jsonl'), 'utf8').catch((error) => {
            if (error.code === 'ENOENT') return null;
            throw error;
          });
          if (rawLog !== null) {
            const observed = inspectRunLog(rawLog);
            decision.workerRan ??= observed.workerRan;
            decision.reviewerVerdict ??= observed.reviewerVerdict;
          }
        }
        history.push(decision);
      }
    } catch (error) {
      if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
    }
  }
  return history.sort((a, b) => Date.parse(a.collectedAt) - Date.parse(b.collectedAt));
}

function median(values) {
  const ordered = values.toSorted((a, b) => a - b);
  return (ordered[Math.floor(ordered.length / 2)] + ordered[Math.floor((ordered.length - 1) / 2)]) / 2;
}

function roleRan(decision, role) {
  if (isEnvironmentFailure(decision)) return false;
  const { terminalResult } = decision;
  if (terminalResult.status === 'succeeded') {
    if (role === 'worker') return decision.workerRan !== false;
    return decision.reviewerVerdict !== false;
  }
  if (role === 'worker') {
    return decision.workerRan === true ||
      (decision.workerRan !== false &&
        (decision.workerExecutions > 0 ||
          (Array.isArray(decision.executedNodes) && decision.executedNodes.includes('worker')) ||
          ['worker_failed', 'tests_failed', 'review_failed', 'change_attempts_exhausted'].includes(terminalResult.reason)));
  }
  return decision.reviewerVerdict === true ||
    (decision.reviewerVerdict !== false &&
      (['accepted', 'rejected'].includes(decision.verdict) ||
        (Array.isArray(decision.verdicts) && decision.verdicts.length > 0)));
}

function roleOutcome(decision, role) {
  if (!roleRan(decision, role)) return [];
  if (decision.terminalResult.status === 'succeeded') return [true];
  return [false];
}

export function laneStats(history, lane, role, risk) {
  const recent = history.filter((decision) => {
    const selected = role === 'worker' ? decision.selection?.worker : decision.selection?.acceptance;
    return (decision.risk ?? 'normal') === risk && selected?.id === lane.id &&
      decision.terminalResult?.status && !decision.detached;
  }).slice(-40);
  const outcomes = [];
  let firstPasses = 0;
  let lastRunAt = null;
  for (const decision of recent) {
    const outcome = roleOutcome(decision, role);
    if (!outcome.length) continue;
    outcomes.push(outcome[0]);
    if (outcome[0] && decision.firstPass === true) firstPasses++;
    const time = Date.parse(decision.collectedAt);
    if (Number.isFinite(time) && (lastRunAt === null || time > lastRunAt)) lastRunAt = time;
  }
  const samples = recent.flatMap((decision) => {
    if (!roleRan(decision, role)) return [];
    const { quotaDelta } = decision;
    const sample = quotaDelta?.[role];
    return quotaDelta?.scope === 'shared-provider-window' && sample &&
      [sample.five, sample.week].every((value) => Number.isFinite(value) && value >= 0 && value <= 100)
      ? [sample] : [];
  });
  return {
    n: outcomes.length,
    success: outcomes.length ? outcomes.filter(Boolean).length / outcomes.length : null,
    firstPassRate: outcomes.length ? firstPasses / outcomes.length : null,
    lastRunAt,
    measured: samples.length,
    five: samples.length >= 3 ? median(samples.map(({ five }) => five)) : null,
    week: samples.length >= 3 ? median(samples.map(({ week }) => week)) : null,
  };
}
