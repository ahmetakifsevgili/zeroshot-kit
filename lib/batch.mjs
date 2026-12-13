import { join } from 'node:path';
import { createRunDir, refreshLaunchQuota, replaceRunJson, runOptions, runTask, selectTaskLanes, writeRunJson } from './run.mjs';

export async function runBatch(config, tasks, routing, { submit = runTask, runsRoot } = {}) {
  const { now, quota, policy, redact } = routing;
  const options = runOptions({ detach: true, worktree: true });
  const batchDir = await createRunDir(now, 'batch-', runsRoot);
  const path = join(batchDir, 'batch.json');
  const entries = tasks.map((task) => ({ ...task, allowTestEdits: task.allowTestEdits ?? false, status: 'bekliyor' }));
  const summary = { collectedAt: routing.collectedAt ?? now.toISOString(), quota, workerPolicy: policy, tasks: entries };
  await writeRunJson(path, summary, redact);
  const laneSlots = new Map();
  const fullWorkerLanes = new Set();
  let reserved = 0;
  for (const entry of entries) {
    if (reserved >= config.maxParallelRuns) {
      entry.reason = 'maxParallelRuns sınırı doldu';
    } else {
      await refreshLaunchQuota(config, routing);
      const selection = selectTaskLanes(config, entry, routing, fullWorkerLanes);
      if (selection.blocked) {
        entry.reason = fullWorkerLanes.size
          ? `maxParallelPerLane sınırında alternatif yazar bulunamadı. ${selection.reason}`
          : selection.reason;
        if (selection.next) entry.next = selection.next;
      } else {
        entry.workerLane = selection.worker.id;
        entry.status = 'gönderiliyor';
        await replaceRunJson(path, summary, redact);
        try {
          const result = await submit(config, entry, options, routing, selection, { runsRoot, fullWorkerLanes });
          entry.status = result.blocked ? 'bekliyor' : result.submissionUnknown ? 'belirsiz'
            : result.runId && result.exitCode === 0 ? 'başlatıldı' : 'başarısız';
          if (result.blocked) delete entry.workerLane;
          else entry.workerLane = result.workerLane ?? entry.workerLane;
          entry.runDir = result.runDir;
          entry.runId = result.runId;
          entry.exitCode = result.exitCode;
          if (result.reason) entry.reason = result.reason;
          if (!result.blocked && (result.runId || result.submissionUnknown)) {
            const used = (laneSlots.get(entry.workerLane) ?? 0) + 1;
            laneSlots.set(entry.workerLane, used);
            if (used >= config.maxParallelPerLane) fullWorkerLanes.add(entry.workerLane);
            reserved++;
          }
          if (result.next) entry.next = result.next;
        } catch (error) {
          entry.status = 'hata';
          entry.reason = redact(error.message);
        }
      }
    }
    await replaceRunJson(path, summary, redact);
    console.error(redact(`${entry.title}: ${entry.status}${entry.runId ? ` (${entry.runId})` : ''}`));
    if (entry.next) console.error(`Tahmini en erken açılış: ${entry.next}`);
  }
  const started = entries.filter(({ status }) => status === 'başlatıldı').length;
  const waiting = entries.filter(({ status }) => status === 'bekliyor').length;
  const failed = entries.length - started - waiting;
  Object.assign(summary, { started, waiting, failed });
  await replaceRunJson(path, summary, redact);
  console.error(`Başlatılan ${started}, bekleyen ${waiting}, hatalı ${failed}`);
  console.error(redact(path));
  return { path, started, waiting, failed, exitCode: failed ? 1 : started ? 0 : waiting ? 3 : 1 };
}
