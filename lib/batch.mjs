import { join } from 'node:path';
import { createRunDir, replaceRunJson, runOptions, runTask, selectTaskLanes, writeRunJson } from './run.mjs';

export async function runBatch(config, tasks, routing, { submit = runTask, runsRoot } = {}) {
  const { now, quota, policy, redact } = routing;
  const options = runOptions({ detach: true, worktree: true });
  const batchDir = await createRunDir(now, 'batch-', runsRoot);
  const path = join(batchDir, 'batch.json');
  const entries = tasks.map((task) => ({ ...task, status: 'bekliyor' }));
  const summary = { collectedAt: routing.collectedAt ?? now.toISOString(), quota, workerPolicy: policy, tasks: entries };
  await writeRunJson(path, summary, redact);
  const laneSlots = new Map();
  const fullWorkerLanes = new Set();
  let reserved = 0;
  let failed = false;
  for (const entry of entries) {
    if (reserved >= config.maxParallelRuns) {
      entry.reason = 'maxParallelRuns sınırı doldu';
    } else {
      const selection = selectTaskLanes(config, entry, routing, fullWorkerLanes);
      if (selection.blocked) {
        entry.reason = fullWorkerLanes.size
          ? `maxParallelPerLane sınırında alternatif yazar bulunamadı. ${selection.reason}`
          : selection.reason;
        if (selection.next) entry.next = selection.next;
      } else {
        const laneId = selection.worker.id;
        const used = (laneSlots.get(laneId) ?? 0) + 1;
        laneSlots.set(laneId, used);
        if (used >= config.maxParallelPerLane) fullWorkerLanes.add(laneId);
        reserved++;
        entry.workerLane = laneId;
        entry.status = 'gönderiliyor';
        await replaceRunJson(path, summary, redact);
        try {
          const result = await submit(config, entry, options, routing, selection);
          entry.status = result.blocked ? 'bekliyor' : result.submissionUnknown ? 'belirsiz'
            : result.exitCode === 0 ? 'başlatıldı' : 'başarısız';
          entry.runDir = result.runDir;
          entry.runId = result.runId;
          entry.exitCode = result.exitCode;
          if (result.blocked) {
            entry.reason = result.reason;
            laneSlots.set(laneId, used - 1);
            fullWorkerLanes.delete(laneId);
            reserved--;
          }
          if (result.next) entry.next = result.next;
        } catch (error) {
          entry.status = 'hata';
          entry.reason = redact(error.message);
        }
        failed ||= !['başlatıldı', 'bekliyor'].includes(entry.status);
      }
    }
    await replaceRunJson(path, summary, redact);
    console.error(redact(`${entry.title}: ${entry.status}${entry.runId ? ` (${entry.runId})` : ''}`));
    if (entry.next) console.error(`Tahmini en erken açılış: ${entry.next}`);
  }
  console.error(redact(path));
  return { path, exitCode: failed ? 1 : 0 };
}
