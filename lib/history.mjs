import { readdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';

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
      if (decision?.terminalResult && Number.isFinite(Date.parse(decision.collectedAt))) history.push(decision);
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

export function laneStats(history, lane, role, risk) {
  const recent = history.filter((decision) => {
    const selected = role === 'worker' ? decision.selection?.worker : decision.selection?.acceptance;
    return (decision.risk ?? 'normal') === risk && selected?.id === lane.id &&
      decision.terminalResult?.status && !decision.detached;
  }).slice(-40);
  const outcomes = recent.flatMap(({ terminalResult, firstPass }) => {
    if (terminalResult.status !== 'succeeded') return [false];
    return typeof firstPass === 'boolean' ? [firstPass] : [];
  });
  const samples = recent.flatMap(({ quotaDelta }) => {
    const sample = quotaDelta?.[role];
    return quotaDelta?.scope === 'shared-provider-window' && sample &&
      [sample.five, sample.week].every((value) => Number.isFinite(value) && value >= 0 && value <= 100)
      ? [sample] : [];
  });
  return {
    n: outcomes.length,
    success: outcomes.length ? outcomes.filter(Boolean).length / outcomes.length : null,
    measured: samples.length,
    five: samples.length >= 3 ? median(samples.map(({ five }) => five)) : null,
    week: samples.length >= 3 ? median(samples.map(({ week }) => week)) : null,
  };
}
