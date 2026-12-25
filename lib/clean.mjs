import { mkdir, readdir, readFile, realpath, stat, writeFile } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { zeroshotEnv } from './config.mjs';
import { secretRedactor } from './connections.mjs';
import { captureProgram } from './process.mjs';
import { unlinkWorktreeLinks } from './link-guard.mjs';

const DAY_MS = 86_400_000;

export function defaultWorktreesDir(config) {
  const stateDir = resolve(config.zeroshotStateDir);
  return join(dirname(stateDir), `${basename(stateDir)}-worktrees`);
}

export function cleanOptions(values = {}) {
  const apply = Boolean(values.apply);
  const forceDirty = Boolean(values['force-dirty']);
  const json = Boolean(values.json);
  const log = Boolean(values.log);
  let olderThanDays = null;
  if (values['older-than'] !== undefined) {
    const raw = String(values['older-than']).trim();
    if (!/^\d+(?:\.\d+)?$/.test(raw)) {
      throw new Error('--older-than sıfır veya pozitif bir gün sayısı olmalı');
    }
    olderThanDays = Number(raw);
    if (!Number.isFinite(olderThanDays) || olderThanDays < 0) {
      throw new Error('--older-than sıfır veya pozitif bir gün sayısı olmalı');
    }
  }
  return { apply, forceDirty, olderThanDays, json, log };
}

function samePath(a, b) {
  const left = resolve(a);
  const right = resolve(b);
  return process.platform === 'win32'
    ? left.toLowerCase() === right.toLowerCase()
    : left === right;
}

function isPathUnder(childPath, rootPath) {
  if (!childPath || !rootPath) return false;
  const normChild = process.platform === 'win32' ? childPath.toLowerCase() : childPath;
  const normRoot = process.platform === 'win32' ? rootPath.toLowerCase() : rootPath;
  const rel = relative(normRoot, normChild);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel);
}

function observeEvent(event, acc) {
  if (!event || typeof event !== 'object') return;
  for (const snapshot of [event, event.data, event.run, event.status, event.data?.status, event.run?.status]) {
    if (!snapshot || typeof snapshot !== 'object') continue;
    if (typeof snapshot.runId === 'string' && snapshot.runId) acc.runId ??= snapshot.runId;
    if (snapshot.terminalResult != null) acc.terminalResult = snapshot.terminalResult;
    if (snapshot.metadata?.deliveryReceipt != null) acc.deliveryReceipt = snapshot.metadata.deliveryReceipt;
  }
  if ([event.event, event.type, event.kind].includes('terminalResult')) {
    acc.terminalResult = event.terminalResult ?? event.result ?? event.data ?? acc.terminalResult;
  }
}

function parseRunLog(text) {
  const acc = { runId: null, terminalResult: null, deliveryReceipt: null };
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    try {
      observeEvent(JSON.parse(trimmed), acc);
    } catch {
      // Ignore partial or multi-line JSON chunks here; full-text fallback runs below.
    }
  }
  if (!acc.runId || !acc.terminalResult) {
    try {
      observeEvent(JSON.parse(text), acc);
    } catch {
      // Not a single JSON document.
    }
  }
  const branch = acc.deliveryReceipt?.headBranch ?? acc.terminalResult?.output?.headBranch ?? null;
  const pullRequestUrl = acc.deliveryReceipt?.links?.url ?? acc.terminalResult?.output?.links?.url ?? null;
  return {
    runId: acc.runId,
    terminalResult: acc.terminalResult,
    branch: typeof branch === 'string' && branch ? branch : null,
    pullRequestUrl: typeof pullRequestUrl === 'string' && pullRequestUrl ? pullRequestUrl : null,
  };
}

function classifyStatus(decision, terminalResult, hasRunLog) {
  const terminalStatus = terminalResult?.status;
  if (terminalStatus === 'succeeded') return 'succeeded';
  if (typeof terminalStatus === 'string' && terminalStatus.trim()) {
    return ['running', 'pending', 'queued', 'in_progress'].includes(terminalStatus) ? 'running' : 'failed';
  }
  if (decision?.detached === true) return 'running';
  if (typeof decision?.exitCode === 'number') {
    return decision.exitCode === 0 || decision.exitCode === 5 ? 'bilinmiyor' : 'failed';
  }
  if (hasRunLog) return 'running';
  return 'bilinmiyor';
}

function recordsConflict(records) {
  if (records.length <= 1) return false;
  if (records.some((record) => record.status !== 'succeeded')) return true;
  const deliveries = new Set(records.map((record) => record.delivery));
  if (deliveries.size > 1) return true;
  const branches = new Set(records.map((record) => record.branch).filter(Boolean));
  if (branches.size > 1) return true;
  const prUrls = new Set(records.map((record) => record.pullRequestUrl).filter(Boolean));
  if (prUrls.size > 1) return true;
  return false;
}

export async function indexRuns(runsRoot, { readStatus } = {}) {
  const entries = await readdir(runsRoot, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  const recordsByRunId = new Map();
  const liveByRunId = new Map();
  const sorted = entries
    .filter((entry) => entry.isDirectory() && !entry.name.startsWith('.') &&
      !entry.name.startsWith('batch-') && !entry.name.startsWith('clean-'))
    .sort((a, b) => a.name.localeCompare(b.name));

  for (const entry of sorted) {
    const runDir = join(runsRoot, entry.name);
    let decision = null;
    try {
      const raw = await readFile(join(runDir, 'decision.json'), 'utf8');
      decision = JSON.parse(raw.replace(/^\uFEFF/, ''));
    } catch (error) {
      if (!(error instanceof SyntaxError) && error.code !== 'ENOENT') throw error;
    }

    let logData = { runId: null, terminalResult: null, branch: null, pullRequestUrl: null };
    let hasRunLog = false;
    try {
      const rawLog = await readFile(join(runDir, 'run.jsonl'), 'utf8');
      hasRunLog = true;
      logData = parseRunLog(rawLog);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }

    const runId = (typeof decision?.runId === 'string' && decision.runId) ? decision.runId : logData.runId;
    if (!runId) continue;

    let live;
    if (readStatus && decision?.detached && !decision.terminalResult && !logData.terminalResult) {
      if (!liveByRunId.has(runId)) liveByRunId.set(runId, await readStatus(runId));
      live = liveByRunId.get(runId);
    }
    const terminalResult = decision?.terminalResult ?? logData.terminalResult ?? live?.terminalResult ?? null;
    const delivery = typeof decision?.delivery === 'string' && decision.delivery.trim()
      ? decision.delivery.trim()
      : 'bilinmiyor';
    const branch = (typeof decision?.branch === 'string' && decision.branch) ? decision.branch : logData.branch ?? live?.branch;
    const pullRequestUrl = (typeof decision?.pullRequestUrl === 'string' && decision.pullRequestUrl)
      ? decision.pullRequestUrl : logData.pullRequestUrl ?? live?.pullRequestUrl;
    const collectedAt = typeof decision?.collectedAt === 'string' ? decision.collectedAt : null;
    const status = classifyStatus(decision, terminalResult, hasRunLog);
    const collectedMs = collectedAt ? Date.parse(collectedAt) : NaN;
    let dirMtimeMs = 0;
    try {
      dirMtimeMs = (await stat(runDir)).mtimeMs;
    } catch {
      dirMtimeMs = 0;
    }
    const sortMs = Number.isFinite(collectedMs) ? collectedMs : dirMtimeMs;

    const record = {
      runId,
      runDir,
      dirName: entry.name,
      status,
      delivery,
      branch,
      pullRequestUrl,
      collectedAt,
      detached: Boolean(decision?.detached),
      sortMs,
    };

    const list = recordsByRunId.get(runId);
    if (list) list.push(record);
    else recordsByRunId.set(runId, [record]);
  }

  const byRunId = new Map();
  for (const [runId, records] of recordsByRunId) {
    records.sort((a, b) => (a.sortMs - b.sortMs) || a.dirName.localeCompare(b.dirName));
    const { sortMs: _ignored, ...newest } = records[records.length - 1];
    byRunId.set(runId, {
      ...newest,
      conflicting: recordsConflict(records),
      recordCount: records.length,
    });
  }
  return byRunId;
}

async function inspectWorktree(runId, worktreePath, runRecord, { now, env, capture, realWorktreesDir }) {
  const wtStat = await stat(worktreePath);
  const realWorktreePath = await realpath(worktreePath);
  const withinRoot = isPathUnder(realWorktreePath, realWorktreesDir);
  const matched = Boolean(runRecord);
  const conflicting = Boolean(runRecord?.conflicting);
  const recordCount = runRecord?.recordCount ?? 0;
  const status = runRecord?.status ?? 'bilinmiyor';
  const delivery = runRecord?.delivery ?? 'bilinmiyor';
  const collectedMs = runRecord?.collectedAt ? Date.parse(runRecord.collectedAt) : NaN;
  const refMs = Number.isFinite(collectedMs) ? collectedMs : wtStat.mtimeMs;
  const ageDays = Math.max(0, (now.getTime() - refMs) / DAY_MS);

  let sourceRepo = null;
  let isLinkedWorktree = false;
  let dirty = null;
  let branch = runRecord?.branch ?? null;
  let detachedHead = false;
  let pushed = false;
  let pushCheckReason = null;
  let remoteCheckError = null;
  let gitError = null;

  if (withinRoot) {
    try {
      const rawCommon = (await capture('git', ['--no-optional-locks', '-C', worktreePath, 'rev-parse', '--git-common-dir'], { env, timeout: 15_000 })).trim();
      const rawGitDir = (await capture('git', ['--no-optional-locks', '-C', worktreePath, 'rev-parse', '--git-dir'], { env, timeout: 15_000 })).trim();
      if (rawCommon && rawGitDir) {
        const commonDir = resolve(worktreePath, rawCommon);
        const gitDir = resolve(worktreePath, rawGitDir);
        isLinkedWorktree = !samePath(gitDir, commonDir);
        sourceRepo = basename(commonDir).toLowerCase() === '.git' ? dirname(commonDir) : commonDir;
      }
    } catch (error) {
      gitError = error.message;
    }

    if (sourceRepo) {
      try {
        const porcelain = await capture('git', ['--no-optional-locks', '-C', worktreePath, 'status', '--porcelain'], { env, timeout: 15_000 });
        dirty = porcelain.trim().length > 0;
      } catch (error) {
        dirty = null;
        gitError ??= error.message;
      }

      try {
        const headBranch = (await capture('git', ['--no-optional-locks', '-C', worktreePath, 'rev-parse', '--abbrev-ref', 'HEAD'], { env, timeout: 15_000 })).trim();
        if (headBranch === 'HEAD') {
          detachedHead = true;
        } else if (headBranch && !branch) {
          branch = headBranch;
        }
      } catch (error) {
        gitError ??= error.message;
      }

      if (!detachedHead && (delivery === 'push' || delivery === 'pull_request')) {
        if (!branch) {
          pushCheckReason = 'dal bilgisi yok';
        } else {
          let remote = null;
          try {
            const configured = (await capture('git', ['--no-optional-locks', '-C', worktreePath, 'config', '--get', `branch.${branch}.remote`], { env, timeout: 10_000 })).trim();
            if (configured && configured !== '.' && !configured.startsWith('-')) {
              remote = configured;
            }
          } catch {
            remote = null;
          }

          if (!remote) {
            pushCheckReason = 'uzak depo ayarı yok veya yerel';
          } else {
            const targetRef = `refs/heads/${branch}`;
            let remoteSha = null;
            try {
              const lsOut = await capture('git', ['--no-optional-locks', '-C', worktreePath, 'ls-remote', '--', remote, targetRef], { env, timeout: 15_000 });
              for (const line of lsOut.split(/\r?\n/)) {
                const [sha, ref] = line.split('\t');
                if (ref?.trim() === targetRef && /^[0-9a-f]{40,64}$/i.test(sha?.trim() ?? '')) {
                  remoteSha = sha.trim();
                  break;
                }
              }
              if (!remoteSha) {
                pushCheckReason = 'dal uzakta yok';
              }
            } catch (error) {
              remoteCheckError = error.message;
              pushCheckReason = 'uzak dal doğrulanamadı';
            }

            if (remoteSha) {
              let hasRemoteCommitLocally = false;
              try {
                await capture('git', ['--no-optional-locks', '-C', worktreePath, 'cat-file', '-e', `${remoteSha}^{commit}`], { env, timeout: 10_000 });
                hasRemoteCommitLocally = true;
              } catch {
                pushCheckReason = 'uzak commit yerelde yok';
              }

              if (hasRemoteCommitLocally) {
                try {
                  await capture('git', ['--no-optional-locks', '-C', worktreePath, 'merge-base', '--is-ancestor', 'HEAD', remoteSha], { env, timeout: 10_000 });
                  pushed = true;
                } catch {
                  pushCheckReason = 'HEAD uzak dalda değil';
                }
              }
            }
          }
        }
      }
    }
  }

  return {
    runId,
    worktreePath,
    realWorktreePath,
    withinRoot,
    matched,
    conflicting,
    recordCount,
    runDir: runRecord?.runDir ?? null,
    status,
    delivery,
    branch,
    detachedHead,
    pullRequestUrl: runRecord?.pullRequestUrl ?? null,
    pushed,
    ageDays,
    sourceRepo,
    isLinkedWorktree,
    dirty,
    ...(pushCheckReason ? { pushCheckReason } : {}),
    ...(remoteCheckError ? { remoteCheckError } : {}),
    ...(gitError ? { gitError } : {}),
  };
}

export function evaluateWorktree(entry, { olderThanDays = null, forceDirty = false } = {}) {
  if (entry.withinRoot === false) {
    return { eligible: false, reason: 'gerçek yol kök klasör dışında' };
  }
  if (!entry.matched) {
    return { eligible: false, reason: 'eşleşen koşu yok' };
  }
  if (entry.conflicting) {
    return { eligible: false, reason: 'çelişkili koşu kaydı' };
  }
  if (entry.status === 'running') {
    return { eligible: false, reason: 'koşu hâlâ çalışıyor' };
  }
  if (entry.status === 'failed') {
    return { eligible: false, reason: 'koşu başarısız' };
  }
  if (entry.status !== 'succeeded') {
    return { eligible: false, reason: 'koşu durumu bilinmiyor' };
  }
  if (!entry.sourceRepo || !entry.isLinkedWorktree) {
    return { eligible: false, reason: 'geçerli git worktree değil' };
  }
  if (entry.detachedHead) {
    return { eligible: false, reason: 'detached HEAD' };
  }

  if (entry.delivery === 'push' || entry.delivery === 'pull_request') {
    if (!entry.pushed) {
      return {
        eligible: false,
        reason: entry.pushCheckReason ?? (entry.remoteCheckError ? 'uzak dal doğrulanamadı' : 'dal uzakta yok'),
      };
    }
  } else if (entry.delivery === 'none') {
    if (olderThanDays == null) {
      return { eligible: false, reason: 'teslim none (--older-than verilmedi)' };
    }
    if (entry.ageDays < olderThanDays) {
      const shownAge = Math.floor(entry.ageDays * 100) / 100;
      return { eligible: false, reason: `yaş yetersiz (${shownAge} < ${olderThanDays} gün)` };
    }
  } else if (entry.delivery === 'bilinmiyor') {
    return { eligible: false, reason: 'teslim bilgisi bilinmiyor' };
  } else {
    return { eligible: false, reason: `bilinmeyen teslim modu: ${entry.delivery}` };
  }

  if (entry.dirty === null) {
    return { eligible: false, reason: 'çalışma ağacı durumu okunamadı' };
  }
  if (entry.dirty === true && !forceDirty) {
    return { eligible: false, reason: 'commitlenmemiş değişiklik var' };
  }

  const dirtySuffix = entry.dirty ? ' (--force-dirty)' : '';
  const reason = entry.delivery === 'none'
    ? `başarılı, teslim none, yaş ≥ ${olderThanDays} gün${dirtySuffix}`
    : `başarılı, ${entry.delivery} HEAD uzak dalda doğrulandı${dirtySuffix}`;
  return { eligible: true, reason };
}

async function writeCleanLog(runsRoot, now, report, redact) {
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  await mkdir(runsRoot, { recursive: true });
  const payload = `${redact(JSON.stringify(report, null, 2))}\n`;
  for (let index = 0; ; index++) {
    const filePath = join(runsRoot, `clean-${stamp}${index ? `-${index}` : ''}.json`);
    try {
      await writeFile(filePath, payload, { flag: 'wx' });
      return filePath;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

export async function cleanWorktrees(config, options = {}, deps = {}) {
  const {
    apply = false,
    olderThanDays = null,
    forceDirty = false,
    log = false,
    worktreesDir = defaultWorktreesDir(config),
    runsRoot = resolve('runs'),
  } = options;
  const env = deps.env ?? zeroshotEnv(config);
  const capture = deps.capture ?? captureProgram;
  const clock = deps.clock ?? (() => new Date());
  const redact = deps.redact ?? secretRedactor(env, config?.lanes);
  const unlinkLinks = deps.unlinkLinks ?? unlinkWorktreeLinks;
  const now = clock();

  const resolvedWorktreesDir = resolve(worktreesDir);
  const resolvedRunsRoot = resolve(runsRoot);
  let realWorktreesDir = null;
  try {
    realWorktreesDir = await realpath(resolvedWorktreesDir);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }

  const dirEntries = realWorktreesDir
    ? await readdir(resolvedWorktreesDir, { withFileTypes: true }).catch((error) => {
      if (error.code === 'ENOENT') return [];
      throw error;
    })
    : [];

  const worktreeDirs = [];
  for (const entry of dirEntries) {
    if (entry.name.startsWith('.')) continue;
    if (entry.isDirectory()) {
      worktreeDirs.push(entry);
    } else if (entry.isSymbolicLink()) {
      try {
        const targetStat = await stat(join(resolvedWorktreesDir, entry.name));
        if (targetStat.isDirectory()) worktreeDirs.push(entry);
      } catch {
        // Broken symlink; ignore.
      }
    }
  }
  worktreeDirs.sort((a, b) => a.name.localeCompare(b.name));
  const worktreeIds = new Set(worktreeDirs.map(({ name }) => name));
  const runsIndex = await indexRuns(resolvedRunsRoot, { readStatus: async (runId) => {
    if (!worktreeIds.has(runId) || runId.startsWith('-')) return null;
    try {
      // This CLI emits JSON by default and has no --json option for status.
      const output = await capture(config.zeroshotCmd, ['status', runId], { env, timeout: 15_000 });
      const status = parseRunLog(output);
      return !status.runId || status.runId === runId ? status : null;
    } catch {
      return null;
    }
  } });

  const items = [];
  for (const entry of worktreeDirs) {
    const wtPath = join(resolvedWorktreesDir, entry.name);
    const inspected = await inspectWorktree(entry.name, wtPath, runsIndex.get(entry.name) ?? null, {
      now, env, capture, realWorktreesDir,
    });
    const decision = evaluateWorktree(inspected, { olderThanDays, forceDirty });
    items.push({
      ...inspected,
      eligible: decision.eligible,
      reason: decision.reason,
      action: decision.eligible ? (apply ? 'pending' : 'would-remove') : 'keep',
    });
  }

  let failedCount = 0;

  if (apply) {
    for (const item of items) {
      if (!item.eligible) continue;
      const args = ['-C', item.sourceRepo, 'worktree', 'remove'];
      if (item.dirty && forceDirty) args.push('--force');
      args.push(item.worktreePath);
      try {
        // Junctions to live folders are removed first; otherwise the delete could follow them.
        await unlinkLinks(item.worktreePath);
        await capture('git', args, { env, timeout: 60_000 });
        item.action = 'removed';
      } catch (error) {
        item.action = 'failed';
        item.error = redact(error.message);
        failedCount++;
      }
    }
  }

  const summary = {
    total: items.length,
    eligible: items.filter((item) => item.eligible).length,
    removed: items.filter((item) => item.action === 'removed').length,
    kept: items.filter((item) => item.action === 'keep').length,
    failed: failedCount,
  };

  const report = {
    timestamp: now.toISOString(),
    mode: apply ? 'apply' : 'dry-run',
    worktreesDir: resolvedWorktreesDir,
    runsRoot: resolvedRunsRoot,
    options: { apply, olderThanDays, forceDirty, log },
    summary,
    entries: items,
  };

  const logPath = (apply || log)
    ? await writeCleanLog(resolvedRunsRoot, now, report, redact)
    : null;
  return { report, logPath, exitCode: failedCount > 0 ? 1 : 0 };
}

export function formatCleanReport(report, logPath) {
  const lines = [
    `Mod: ${report.mode} | Klasör: ${report.worktreesDir}`,
  ];
  if (report.entries.length === 0) {
    lines.push('Worktree bulunamadı.');
  } else {
    for (const entry of report.entries) {
      const deliveryLabel = (entry.delivery === 'push' || entry.delivery === 'pull_request')
        ? `${entry.delivery}(${entry.pushed ? 'itildi' : 'yok'})`
        : entry.delivery;
      const dirtyLabel = entry.dirty === null ? '?' : entry.dirty ? 'dirty' : 'temiz';
      const shownAge = Number(entry.ageDays.toFixed(2));
      const actionLabel = {
        'would-remove': 'SİLİNECEK',
        removed: 'SİLİNDİ',
        keep: 'KORUNDU',
        failed: 'HATA',
      }[entry.action] ?? entry.action;
      lines.push(
        `${actionLabel.padEnd(9)} | ${entry.runId} | durum=${entry.status} | teslim=${deliveryLabel} | yaş=${shownAge}g | ${dirtyLabel} | ${entry.reason}${entry.error ? ` (${entry.error})` : ''}`,
      );
    }
  }
  const { total, eligible, removed, kept, failed } = report.summary;
  const tail = report.mode === 'apply'
    ? `Toplam: ${total}, Silinen: ${removed}, Korunan: ${kept}, Hata: ${failed}`
    : `Toplam: ${total}, Silinebilir: ${eligible}, Korunan: ${kept}`;
  lines.push(tail);
  if (logPath) lines.push(`Kayıt: ${logPath}`);
  return lines.join('\n');
}
