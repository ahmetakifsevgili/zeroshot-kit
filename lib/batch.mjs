import { join, resolve } from 'node:path';
import { appendEvent, isValidTaskId, newTaskId, resolveLedgerEnv, truncate } from './ledger.mjs';
import {
  controllerArgs, createRunDir, refreshLaunchQuota, replaceRunJson, runOptions, runTask, selectTaskLanes, writeRunJson,
} from './run.mjs';

async function runContainedBatch(config, entries, summary, path, routing, { submit, runsRoot }) {
  const { redact } = routing;
  const options = runOptions({ detach: false, worktree: true });
  const laneSlots = new Map();
  const fullWorkerLanes = new Set();
  const inFlight = new Set();
  const pending = entries.map((entry) => ({ entry, quotaBlocked: false }));
  let writeChain = Promise.resolve();
  const save = () => (writeChain = writeChain.then(() => replaceRunJson(path, summary, redact)));

  const releaseLane = (laneId) => {
    const remaining = (laneSlots.get(laneId) ?? 1) - 1;
    if (remaining <= 0) laneSlots.delete(laneId);
    else laneSlots.set(laneId, remaining);
    if (remaining < config.maxParallelPerLane) fullWorkerLanes.delete(laneId);
  };

  while (true) {
    for (const item of pending) {
      if (inFlight.size >= config.maxParallelRuns) break;
      if (item.entry.status !== 'bekliyor' || item.quotaBlocked) continue;
      await refreshLaunchQuota(config, routing);
      if (inFlight.size >= config.maxParallelRuns) break;
      const blockedLanes = new Set(fullWorkerLanes);
      const selection = selectTaskLanes(config, item.entry, routing, fullWorkerLanes);
      if (selection.blocked) {
        item.entry.reason = fullWorkerLanes.size
          ? `maxParallelPerLane sınırında alternatif yazar bulunamadı. ${selection.reason}`
          : selection.reason;
        if (selection.next) item.entry.next = selection.next;
        if (!fullWorkerLanes.size) {
          item.quotaBlocked = true;
          await save();
          console.error(redact(`${item.entry.title}: ${item.entry.status}`));
          if (item.entry.next) console.error(`Tahmini en erken açılış: ${item.entry.next}`);
        }
        continue;
      }
      const reservedLane = selection.worker.id;
      const used = (laneSlots.get(reservedLane) ?? 0) + 1;
      laneSlots.set(reservedLane, used);
      if (used >= config.maxParallelPerLane) fullWorkerLanes.add(reservedLane);
      item.entry.workerLane = reservedLane;
      item.entry.status = 'çalışıyor';
      delete item.entry.reason;
      delete item.entry.next;
      await save();
      const job = (async () => {
        try {
          const result = await submit(config, item.entry, options, routing, selection, {
            runsRoot, fullWorkerLanes: blockedLanes, batch: true,
          });
          if (result.blocked) {
            item.entry.status = 'bekliyor';
            delete item.entry.workerLane;
            item.quotaBlocked = true;
          } else if (result.exitCode === 0) {
            item.entry.status = 'tamamlandı';
            item.entry.workerLane = result.workerLane ?? item.entry.workerLane;
          } else if (result.exitCode === 5 || result.submissionUnknown) {
            item.entry.status = 'belirsiz';
            item.entry.workerLane = result.workerLane ?? item.entry.workerLane;
          } else {
            item.entry.status = 'başarısız';
            item.entry.workerLane = result.workerLane ?? item.entry.workerLane;
          }
          if (result.runDir !== undefined) item.entry.runDir = result.runDir;
          if (result.runId !== undefined) item.entry.runId = result.runId;
          if (result.exitCode !== undefined) item.entry.exitCode = result.exitCode;
          if (result.reason) item.entry.reason = result.reason;
          if (result.next) item.entry.next = result.next;
        } catch (error) {
          item.entry.status = 'hata';
          item.entry.reason = redact(error.message);
        } finally {
          releaseLane(reservedLane);
          inFlight.delete(job);
          await save();
          console.error(redact(`${item.entry.title}: ${item.entry.status}${item.entry.runId ? ` (${item.entry.runId})` : ''}`));
          if (item.entry.next) console.error(`Tahmini en erken açılış: ${item.entry.next}`);
        }
      })();
      inFlight.add(job);
    }
    if (inFlight.size === 0) break;
    await Promise.race(inFlight);
  }
  await writeChain;
  const completed = entries.filter(({ status }) => status === 'tamamlandı').length;
  const waiting = entries.filter(({ status }) => status === 'bekliyor').length;
  const uncertain = entries.filter(({ status }) => status === 'belirsiz').length;
  const failed = entries.length - completed - waiting - uncertain;
  const exitCode = failed ? 1 : uncertain ? 5 : completed ? 0 : waiting ? 3 : 1;
  Object.assign(summary, {
    mode: 'contained', completed, started: completed, waiting, failed: failed + uncertain, uncertain,
  });
  await replaceRunJson(path, summary, redact);
  console.error(`Tamamlanan ${completed}, bekleyen ${waiting}, hatalı ${failed}${uncertain ? `, belirsiz ${uncertain}` : ''}`);
  console.error(redact(path));
  return { path, mode: 'contained', completed, started: completed, waiting, failed: failed + uncertain, uncertain, exitCode };
}

export async function runBatch(config, tasks, routing, { submit = runTask, runsRoot, platform = process.platform } = {}) {
  const { now, quota, policy, redact } = routing;
  const clockNow = () => (routing.clock ? routing.clock() : now ?? new Date());
  const startedAtMs = clockNow().getTime();
  const [, controller] = controllerArgs(config, false, platform);
  const batchDir = await createRunDir(now, 'batch-', runsRoot);
  const path = join(batchDir, 'batch.json');
  const entries = tasks.map((task) => ({ ...task, allowTestEdits: task.allowTestEdits ?? false, status: 'bekliyor' }));
  const summary = { collectedAt: routing.collectedAt ?? now.toISOString(), quota, workerPolicy: policy, tasks: entries };
  await writeRunJson(path, summary, redact);

  const ledgerEnv = resolveLedgerEnv(routing.env);
  const parentTaskId = isValidTaskId(routing.env?.TEAM_TASK_ID) ? routing.env.TEAM_TASK_ID : newTaskId(clockNow());
  const grandParentId = isValidTaskId(routing.env?.TEAM_PARENT_ID) ? routing.env.TEAM_PARENT_ID : undefined;
  const batchBase = {
    task_id: parentTaskId,
    ...(grandParentId ? { parent_id: grandParentId } : {}),
    source: 'batch',
    title: truncate(redact(`batch (${tasks.length} tasks)`), 120),
    result_ref: resolve(path),
  };
  const emitBatch = async (fields) => {
    const res = await appendEvent({ ...batchBase, ...fields }, { env: ledgerEnv, now: clockNow() });
    if (!res.ok && res.warning) console.error(redact(`Takım defteri uyarısı: ${res.warning}`));
  };

  await emitBatch({ state: 'submitted', phase: 'queued' });
  await emitBatch({ state: 'working' });

  const hadEnv = Object.prototype.hasOwnProperty.call(routing, 'env');
  const prevEnv = routing.env;
  const childEnv = { ...(prevEnv ?? {}), TEAM_PARENT_ID: parentTaskId };
  delete childEnv.TEAM_TASK_ID;
  const canMutateRouting = !Object.isFrozen(routing);
  const childRouting = canMutateRouting ? routing : { ...routing, env: childEnv };
  if (canMutateRouting) routing.env = childEnv;

  let result;
  try {
    if (platform === 'win32' && controller === 'contained') {
      result = await runContainedBatch(config, entries, summary, path, childRouting, { submit, runsRoot });
    } else {
      const options = runOptions({ detach: true, worktree: true });
      const laneSlots = new Map();
      const fullWorkerLanes = new Set();
      let reserved = 0;
      for (const entry of entries) {
        if (reserved >= config.maxParallelRuns) {
          entry.reason = 'maxParallelRuns sınırı doldu';
        } else {
          await refreshLaunchQuota(config, childRouting);
          const selection = selectTaskLanes(config, entry, childRouting, fullWorkerLanes);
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
              const childResult = await submit(config, entry, options, childRouting, selection, { runsRoot, fullWorkerLanes });
              entry.status = childResult.blocked ? 'bekliyor' : childResult.submissionUnknown ? 'belirsiz'
                : childResult.runId && childResult.exitCode === 0 ? 'başlatıldı' : 'başarısız';
              if (childResult.blocked) delete entry.workerLane;
              else entry.workerLane = childResult.workerLane ?? entry.workerLane;
              entry.runDir = childResult.runDir;
              entry.runId = childResult.runId;
              entry.exitCode = childResult.exitCode;
              if (childResult.reason) entry.reason = childResult.reason;
              if (!childResult.blocked && (childResult.runId || childResult.submissionUnknown)) {
                const used = (laneSlots.get(entry.workerLane) ?? 0) + 1;
                laneSlots.set(entry.workerLane, used);
                if (used >= config.maxParallelPerLane) fullWorkerLanes.add(entry.workerLane);
                reserved++;
              }
              if (childResult.next) entry.next = childResult.next;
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
      result = { path, started, waiting, failed, exitCode: failed ? 1 : started ? 0 : waiting ? 3 : 1 };
    }
  } catch (error) {
    const duration_s = Number(Math.max(0, (clockNow().getTime() - startedAtMs) / 1000).toFixed(3));
    await emitBatch({
      state: 'failed',
      duration_s,
      summary: truncate(redact(error?.message ?? String(error)), 300),
    });
    throw error;
  } finally {
    if (canMutateRouting) {
      if (hadEnv) routing.env = prevEnv;
      else delete routing.env;
    }
  }

  const duration_s = Number(Math.max(0, (clockNow().getTime() - startedAtMs) / 1000).toFixed(3));
  const summaryText = result.mode === 'contained'
    ? `Tamamlanan ${result.completed}, bekleyen ${result.waiting}, hatalı ${result.failed}`
    : `Başlatılan ${result.started}, bekleyen ${result.waiting}, hatalı ${result.failed}`;
  await emitBatch({
    state: result.exitCode === 0 ? 'completed' : 'failed',
    duration_s,
    summary: truncate(redact(summaryText), 300),
  });
  return result;
}
