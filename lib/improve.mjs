import { appendFile, mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { defaultWorktreesDir } from './clean.mjs';
import { zeroshotEnv } from './config.mjs';
import { secretRedactor } from './connections.mjs';
import { defaultGoldenManifestPath, loadGoldenManifest, selectGoldenTasks } from './golden.mjs';
import { appendEvent, isValidTaskId, newTaskId, resolveLedgerEnv, truncate } from './ledger.mjs';
import { captureProgram, spawnProgram, terminateTree } from './process.mjs';
import { createRunDir, prepareRouting, runTask, selectTaskLanes, writeRunJson } from './run.mjs';
import { locateResultWorktree } from './worktree.mjs';
import { unlinkWorktreeLinks } from './link-guard.mjs';

export class ImproveUsageError extends Error {}

export const DEFAULT_GOLDEN_TIMEOUT_MS = 45 * 60 * 1000;
const PROTECTED_FIXTURE_PREFIXES = ['fixtures/golden/', 'fixtures/acceptance/'];

function parseGitStatusZPaths(stdout) {
  const raw = String(stdout ?? '');
  if (!raw) return [];
  const hasNul = raw.includes('\0');
  const records = hasNul ? raw.split('\0') : raw.split(/\r?\n/);
  const paths = [];
  for (let i = 0; i < records.length;) {
    const record = records[i++];
    if (!record || record.length < 4) continue;
    const status = record.slice(0, 2);
    const filePath = record.slice(3).replace(/\\/g, '/').replace(/^\.\//, '');
    if (filePath) paths.push(filePath);
    if (hasNul && (status.includes('R') || status.includes('C'))) {
      const original = records[i++];
      if (original) paths.push(original.replace(/\\/g, '/').replace(/^\.\//, ''));
    }
  }
  return paths;
}

async function listCandidateChangedFiles(runGit, worktreePath, baseSha, env) {
  const changed = new Set();
  const diffRes = await runGit(['diff', '--name-only', '-z', '--no-renames', baseSha], worktreePath, env);
  if ((diffRes?.exitCode ?? 0) !== 0) {
    throw new Error(String(diffRes?.stderr ?? '').trim() || `git diff çıkış kodu ${diffRes.exitCode}`);
  }
  for (const entry of String(diffRes?.stdout ?? '').split('\0')) {
    const normalized = entry.replace(/\\/g, '/').replace(/^\.\//, '');
    if (normalized) changed.add(normalized);
  }

  const statusRes = await runGit(['status', '--porcelain', '-z', '--untracked-files=all'], worktreePath, env);
  if ((statusRes?.exitCode ?? 0) !== 0) {
    throw new Error(String(statusRes?.stderr ?? '').trim() || `git status çıkış kodu ${statusRes.exitCode}`);
  }
  for (const filePath of parseGitStatusZPaths(statusRes?.stdout)) {
    changed.add(filePath);
  }
  return [...changed];
}

function isProtectedFixturePath(filePath) {
  const lower = filePath.replace(/\\/g, '/').toLowerCase();
  return PROTECTED_FIXTURE_PREFIXES.some((prefix) => lower.startsWith(prefix));
}

function normalizePathForCompare(p) {
  const resolved = resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function parseGoldenIds(raw) {
  if (raw === undefined || raw === null || raw === '') return undefined;
  const list = Array.isArray(raw)
    ? raw.flatMap((item) => String(item).split(','))
    : String(raw).split(',');
  const cleaned = list.map((s) => s.trim()).filter(Boolean);
  if (cleaned.length === 0) {
    throw new ImproveUsageError('--golden en az bir görev kimliği içermeli');
  }
  return cleaned;
}

function parseRepeat(raw) {
  if (raw === undefined || raw === null) return 1;
  const n = Number(raw);
  if (!Number.isSafeInteger(n) || n < 1) {
    throw new ImproveUsageError('--golden-repeat 1 veya daha büyük bir tam sayı olmalı');
  }
  return n;
}

export function improveOptions(values = {}) {
  const proposal = values.proposal ? String(values.proposal).trim() : '';
  const target = values.target ? String(values.target).trim() : '';
  if (!proposal) {
    throw new ImproveUsageError('--proposal <input.json> zorunludur');
  }
  if (!target) {
    throw new ImproveUsageError('--target <repo> zorunludur');
  }
  const goldenIds = parseGoldenIds(values.golden);
  const goldenRepeat = parseRepeat(values['golden-repeat']);
  const dryRun = Boolean(values['dry-run']);
  const keep = Boolean(values.keep);
  return { proposal, target, goldenIds, goldenRepeat, dryRun, keep };
}

export function parseTestCounts(stdout = '', stderr = '', exitCode = 0) {
  const combined = `${stdout}\n${stderr}`;
  // node --test summary at line start: "ℹ pass 12" / "pass 12" / "ℹ fail 0" / "fail 0"
  const nodePass = combined.match(/^\s*(?:ℹ\s+)?pass\s+(\d+)\s*$/im);
  const nodeFail = combined.match(/^\s*(?:ℹ\s+)?fail\s+(\d+)\s*$/im);
  if (nodePass || nodeFail) {
    return {
      pass: nodePass ? Number(nodePass[1]) : 0,
      fail: nodeFail ? Number(nodeFail[1]) : (exitCode === 0 ? 0 : 1),
      exitCode,
    };
  }
  // Pester / PowerShell summary: "Passed: 12, Failed: 0" or "Tests passed: 12"
  const psPass = combined.match(/(?:Passed|Tests passed)\s*:\s*(\d+)/i);
  const psFail = combined.match(/(?:Failed|Tests failed)\s*:\s*(\d+)/i);
  if (psPass || psFail) {
    return {
      pass: psPass ? Number(psPass[1]) : 0,
      fail: psFail ? Number(psFail[1]) : (exitCode === 0 ? 0 : 1),
      exitCode,
    };
  }
  // Per-test lines (e.g. agent-kit scripts/test-kit.ps1): "PASS <name>" / "FAIL <name> - <message>"
  let linePass = 0;
  let lineFail = 0;
  for (const line of combined.split(/\r?\n/)) {
    if (/^\s*PASS\s/.test(line)) linePass += 1;
    else if (/^\s*FAIL\s/.test(line)) lineFail += 1;
  }
  if (linePass > 0 || lineFail > 0) {
    return {
      pass: linePass,
      fail: lineFail === 0 && exitCode !== 0 ? 1 : lineFail,
      exitCode,
    };
  }
  return {
    pass: null,
    fail: null,
    exitCode,
  };
}

function isZeroshotKitTarget(targetPath) {
  return basename(resolve(targetPath)).toLowerCase() === 'zeroshot-kit';
}

function isAgentKitTarget(targetPath) {
  return basename(resolve(targetPath)).toLowerCase() === 'agent-kit';
}

export async function resolveTargetTestCommand(targetPath) {
  if (isAgentKitTarget(targetPath)) {
    return { program: 'pwsh', args: ['-NoProfile', '-File', 'scripts/test-kit.ps1'], display: 'pwsh -NoProfile -File scripts/test-kit.ps1' };
  }
  try {
    const zsKit = JSON.parse(await readFile(join(targetPath, 'zs-kit.json'), 'utf8'));
    if (typeof zsKit?.testCommand === 'string' && zsKit.testCommand.trim()) {
      return { shell: zsKit.testCommand.trim(), display: zsKit.testCommand.trim() };
    }
  } catch {
    // ignore missing zs-kit.json
  }
  try {
    const pkg = JSON.parse(await readFile(join(targetPath, 'package.json'), 'utf8'));
    if (typeof pkg?.scripts?.test === 'string' && pkg.scripts.test.trim()) {
      return { program: process.platform === 'win32' ? 'npm.cmd' : 'npm', args: ['test'], display: 'npm test' };
    }
  } catch {
    // ignore missing package.json
  }
  return { program: process.platform === 'win32' ? 'npm.cmd' : 'npm', args: ['test'], display: 'npm test' };
}

async function defaultRunGit(args, cwd, env) {
  const out = await captureProgram('git', args, { cwd, env });
  return { stdout: out, stderr: '', exitCode: 0 };
}

async function defaultRunTests(cmdSpec, cwd, env) {
  try {
    let stdout;
    if (cmdSpec.shell) {
      const shellProg = process.platform === 'win32' ? 'pwsh' : 'sh';
      const shellArgs = process.platform === 'win32' ? ['-NoProfile', '-Command', cmdSpec.shell] : ['-c', cmdSpec.shell];
      stdout = await captureProgram(shellProg, shellArgs, { cwd, env });
    } else {
      stdout = await captureProgram(cmdSpec.program, cmdSpec.args, { cwd, env });
    }
    return parseTestCounts(stdout, '', 0);
  } catch (error) {
    const stdout = error?.stdout ?? '';
    const stderr = error?.stderr ?? error?.message ?? '';
    const exitCode = typeof error?.exitCode === 'number' ? error.exitCode : 1;
    return parseTestCounts(stdout, stderr, exitCode);
  }
}

async function defaultRunZeroshot(config, task, options, routing, selection, deps) {
  return runTask(config, task, options, routing, selection, deps);
}

async function captureProcessOutput(program, args, { timeoutMs, ...options } = {}) {
  const child = spawnProgram(program, args, { ...options, stdio: ['ignore', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  const maxChars = 4 * 1024 * 1024;
  return new Promise((resolvePromise, rejectPromise) => {
    let settled = false;
    const timer = timeoutMs === undefined ? undefined : setTimeout(() => {
      if (settled) return;
      settled = true;
      terminateTree(child);
      child.stdout?.destroy();
      child.stderr?.destroy();
      rejectPromise(new Error(`Altın set zaman aşımına uğradı (${timeoutMs}ms)`));
    }, timeoutMs);
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      if (stdout.length + chunk.length <= maxChars) stdout += chunk;
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    child.once('error', (error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      rejectPromise(error);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolvePromise({ stdout, stderr, exitCode: typeof code === 'number' ? code : 1 });
    });
  });
}

async function defaultRunGoldenTests(worktreePath, _config, options = {}, deps = {}) {
  // Execute the candidate's own zs-golden CLI from worktreePath so the golden
  // set measures the candidate code rather than the trusted kit.
  const goldenBin = join(worktreePath, 'bin', 'zs-golden.mjs');
  const args = [goldenBin];
  if (Array.isArray(options.ids) && options.ids.length > 0) {
    args.push('--ids', options.ids.join(','));
  } else if (typeof options.ids === 'string' && options.ids.trim()) {
    args.push('--ids', options.ids.trim());
  }
  if (options.repeat !== undefined && options.repeat !== null) {
    args.push('--repeat', String(options.repeat));
  }
  if (options.risk) {
    args.push('--risk', String(options.risk));
  }
  if (options.dryRun) {
    args.push('--dry-run');
  }
  if (options.keep) {
    args.push('--keep');
  }

  const timeoutMs = options.goldenTimeoutMs ?? DEFAULT_GOLDEN_TIMEOUT_MS;
  const { stdout, stderr, exitCode } = await captureProcessOutput(process.execPath, args, {
    cwd: worktreePath,
    env: deps?.env,
    timeoutMs,
  });

  let report = null;
  const lines = stdout.split(/\r?\n/);
  let reportDirLine = null;
  for (let i = lines.length - 1; i >= 0; i -= 1) {
    const match = lines[i].match(/^\s*Rapor:\s*(.+?)\s*$/);
    if (match && match[1]) {
      reportDirLine = match[1];
      break;
    }
  }

  if (reportDirLine) {
    const reportDir = resolve(worktreePath, reportDirLine);
    const raw = await readFile(join(reportDir, 'report.json'), 'utf8');
    report = JSON.parse(raw);
  } else {
    const trimmed = stdout.trim();
    if (trimmed.startsWith('{')) {
      report = JSON.parse(trimmed);
    }
  }

  if (!report || typeof report !== 'object' || Array.isArray(report)) {
    const snippet = stderr.trim() || stdout.trim() || `çıkış kodu ${exitCode}`;
    throw new Error(`rapor çıktısı ayrıştırılamadı (${truncate(snippet, 160)})`);
  }

  return { exitCode, report };
}

async function readProposalAndMeta(proposalPath) {
  const resolved = resolve(proposalPath);
  let raw;
  try {
    const st = await stat(resolved);
    if (!st.isFile()) {
      throw new ImproveUsageError(`Öneri dosyası bulunamadı: ${resolved}`);
    }
    raw = await readFile(resolved, 'utf8');
  } catch (error) {
    if (error instanceof ImproveUsageError) throw error;
    throw new ImproveUsageError(`Öneri dosyası okunamadı: ${resolved}`, { cause: error });
  }
  if (!raw.trim()) {
    throw new ImproveUsageError(`Öneri dosyası boş: ${resolved}`);
  }
  let data;
  try {
    data = JSON.parse(raw);
  } catch (error) {
    throw new ImproveUsageError(`Öneri dosyası geçerli JSON değil: ${resolved}`, { cause: error });
  }
  if (!data || typeof data !== 'object' || typeof data.task !== 'string' || !data.task.trim()) {
    throw new ImproveUsageError(`Öneri dosyasında geçerli 'task' alanı yok: ${resolved}`);
  }

  let meta = {};
  const metaPath = `${resolved}.meta.json`;
  try {
    const metaRaw = await readFile(metaPath, 'utf8');
    const parsedMeta = JSON.parse(metaRaw);
    if (parsedMeta && typeof parsedMeta === 'object') {
      meta = parsedMeta;
    }
  } catch {
    // sidecar meta is optional
  }

  return {
    proposalPath: resolved,
    proposalData: data,
    proposalId: meta.proposal_id ?? data.proposal_id ?? basename(resolved, '.json'),
    scopeSha256: meta.scope_sha256 ?? null,
  };
}

function psQuote(value) {
  const clean = String(value ?? '').replace(/[\r\n]+/g, ' ');
  return `'${clean.replace(/'/g, "''")}'`;
}

function shQuote(value) {
  const clean = String(value ?? '').replace(/[\r\n]+/g, ' ');
  return `'${clean.replace(/'/g, "'\\''")}'`;
}

export function formatImproveReportMarkdown(report) {
  const lines = [
    '# Kontrollü Kendini Geliştirme Raporu',
    '',
    `- **Sonuç:** ${report.verdict === 'candidate' ? 'ADAY (candidate)' : 'REDDEDİLDİ (rejected)'}`,
    `- **Hedef:** \`${report.target}\``,
    `- **Öneri ID:** \`${report.proposal_id}\``,
    `- **Başlangıç SHA:** \`${report.base_sha}\``,
    `- **Dal (Branch):** \`${report.branch ?? '-'}\``,
    `- **Tarih:** ${report.ts}`,
    '',
  ];

  if (report.reasons?.length) {
    lines.push('## Red Nedenleri', '');
    for (const reason of report.reasons) {
      lines.push(`- ${reason}`);
    }
    lines.push('');
  }

  lines.push(
    '## Test Karşılaştırması',
    '',
    '| Aşama | Geçen | Kalan | Çıkış Kodu |',
    '|---|---:|---:|---:|',
    `| Başlangıç (baseline) | ${report.tests_before?.pass ?? 'unknown'} | ${report.tests_before?.fail ?? 'unknown'} | ${report.tests_before?.exitCode ?? 0} |`,
    `| Yeni (worktree) | ${report.tests_after?.pass ?? 'unknown'} | ${report.tests_after?.fail ?? 'unknown'} | ${report.tests_after?.exitCode ?? 0} |`,
    '',
  );

  if (report.diff_stat) {
    lines.push('## Değişiklik Özeti (`git diff --stat`)', '', '```', report.diff_stat.trim(), '```', '');
  }

  if (report.golden) {
    lines.push('## Altın Görev Seti (Golden)', '');
    lines.push(`- **Sonuç:** ${report.golden.verdict ?? '-'}`);
    if (report.golden.reason) {
      lines.push(`- **Neden:** ${report.golden.reason}`);
    }
    if (Array.isArray(report.golden.tasks) && report.golden.tasks.length > 0) {
      lines.push('', '| Görev | Kritik | pass^k | Sonuç |', '|---|---|---:|---|');
      for (const t of report.golden.tasks) {
        lines.push(`| ${t.id} | ${t.critical ? 'evet' : 'hayır'} | ${t.passK ?? '-'} | ${t.passed ? 'geçti' : 'kaldı'} |`);
      }
    }
    lines.push('');
  }

  if (report.verdict === 'candidate' && report.branch) {
    const commitTitle = String(report.title ?? report.proposal_id ?? 'improve');
    lines.push(
      '## Sahip Birleştirme Komutu',
      '',
      'Bu dal otomatik olarak birleştirilmedi. İnceledikten sonra birleştirmek için:',
      '',
      '```powershell',
      `git -C ${psQuote(report.worktree ?? '')} add -A`,
      `git -C ${psQuote(report.worktree ?? '')} commit -m ${psQuote(commitTitle)}`,
      `git -C ${psQuote(report.target)} merge --no-ff ${psQuote(report.branch)}`,
      '```',
      '',
      '```bash',
      `git -C ${shQuote(report.worktree ?? '')} add -A`,
      `git -C ${shQuote(report.worktree ?? '')} commit -m ${shQuote(commitTitle)}`,
      `git -C ${shQuote(report.target)} merge --no-ff ${shQuote(report.branch)}`,
      '```',
      '',
    );
  }

  return lines.join('\n');
}

export async function runImprove(config, options = {}, deps = {}) {
  const {
    proposal,
    target,
    goldenIds,
    goldenRepeat = 1,
    goldenTimeoutMs = DEFAULT_GOLDEN_TIMEOUT_MS,
    dryRun = false,
    keep = false,
  } = options;

  const {
    runGit = defaultRunGit,
    runTests = defaultRunTests,
    runZeroshot = defaultRunZeroshot,
    runGoldenTests = defaultRunGoldenTests,
    prepareRoute = prepareRouting,
    selectLanes = selectTaskLanes,
    appendLedgerEvent = appendEvent,
    clock = () => new Date(),
    runsRoot = resolve('runs'),
    archivePath = join(runsRoot, 'improve-archive.jsonl'),
    env = zeroshotEnv(config),
    worktreesDir = config?.zeroshotStateDir ? defaultWorktreesDir(config) : null,
  } = deps;

  const redact = deps.redact ?? secretRedactor(env, config?.lanes);

  // 1. Validate proposal & target
  const { proposalPath, proposalData, proposalId } = await readProposalAndMeta(proposal);

  const allowedTargets = Array.isArray(config?.improveTargets) ? config.improveTargets : [];
  const resolvedTarget = resolve(target);
  const isAllowed = allowedTargets.some((t) => normalizePathForCompare(t) === normalizePathForCompare(resolvedTarget));
  if (!isAllowed) {
    throw new ImproveUsageError(`İzin verilmeyen hedef depo: ${resolvedTarget}. İzin verilenler: ${allowedTargets.join(', ') || '(yok)'}`);
  }

  // Verify target is a git repo with clean working tree
  try {
    const inside = await runGit(['rev-parse', '--is-inside-work-tree'], resolvedTarget, env);
    if (String(inside?.stdout ?? '').trim() !== 'true') {
      throw new ImproveUsageError(`Hedef bir git deposu değil: ${resolvedTarget}`);
    }
  } catch (error) {
    if (error instanceof ImproveUsageError) throw error;
    throw new ImproveUsageError(`Hedef bir git deposu değil: ${resolvedTarget}`, { cause: error });
  }

  const statusRes = await runGit(['status', '--porcelain'], resolvedTarget, env);
  if (String(statusRes?.stdout ?? '').trim().length > 0) {
    throw new ImproveUsageError(`Hedef deponun çalışma ağacı temiz değil: ${resolvedTarget}`);
  }

  const testCmd = await resolveTargetTestCommand(resolvedTarget);
  const targetIsZeroshotKit = isZeroshotKitTarget(resolvedTarget);

  if (dryRun) {
    let resolvedGoldenIds = goldenIds;
    if (targetIsZeroshotKit && !resolvedGoldenIds) {
      try {
        const manifest = await loadGoldenManifest(defaultGoldenManifestPath);
        resolvedGoldenIds = selectGoldenTasks(manifest.tasks, undefined).map((t) => t.id);
      } catch {
        resolvedGoldenIds = [];
      }
    }
    const plan = {
      dryRun: true,
      proposal: proposalPath,
      proposal_id: proposalId,
      target: resolvedTarget,
      baselineCommand: testCmd.display,
      risk: 'critical',
      worktree: true,
      lanes: (config?.lanes ?? []).filter((l) => l.enabled !== false).map((l) => l.id),
      goldenIds: targetIsZeroshotKit ? (resolvedGoldenIds ?? []) : [],
      goldenRepeat: targetIsZeroshotKit ? goldenRepeat : 0,
    };
    return { exitCode: 0, plan };
  }

  const startedAt = clock();
  const ts = startedAt.toISOString();
  const reportDir = await createRunDir(startedAt, 'improve-', runsRoot);

  // Ledger setup
  const ledgerEnv = resolveLedgerEnv(env);
  const improveTaskId = isValidTaskId(env?.TEAM_TASK_ID) ? env.TEAM_TASK_ID : newTaskId(startedAt);
  const parentId = isValidTaskId(env?.TEAM_PARENT_ID) ? env.TEAM_PARENT_ID : undefined;
  const ledgerBase = {
    task_id: improveTaskId,
    ...(parentId ? { parent_id: parentId } : {}),
    source: 'improve',
    title: truncate(`improve: ${proposalId}`, 120),
    project: basename(resolvedTarget),
    cwd: resolvedTarget,
    risk: 'critical',
  };

  const emitLedger = async (fields, tsDate = clock()) => {
    try {
      await appendLedgerEvent({ ...ledgerBase, ...fields }, { env: ledgerEnv, now: tsDate });
    } catch {
      // ledger failures never fail the main operation
    }
  };

  await emitLedger({ state: 'submitted', phase: 'queued' }, startedAt);
  await emitLedger({ state: 'working' }, startedAt);

  let finalLedgerEmitted = false;
  let baseSha = '';

  try {
    // (a) Baseline in an isolated detached worktree at baseSha
    const headRes = await runGit(['rev-parse', 'HEAD'], resolvedTarget, env);
    baseSha = String(headRes?.stdout ?? '').trim();
    const baselineWorktreeDir = await mkdtemp(join(tmpdir(), 'zs-improve-baseline-'));
    let testsBefore;
    try {
      await runGit(['worktree', 'add', '--detach', baselineWorktreeDir, baseSha], resolvedTarget, env);
      testsBefore = await runTests(testCmd, baselineWorktreeDir, env);
    } finally {
      // Links to live folders go first; if they cannot be removed, the directory is left on disk.
      const linksGone = await unlinkWorktreeLinks(baselineWorktreeDir).then(() => true, () => false);
      if (linksGone) {
        try {
          await runGit(['worktree', 'remove', '--force', baselineWorktreeDir], resolvedTarget, env);
        } catch {
          // best-effort worktree remove
        }
        try {
          await rm(baselineWorktreeDir, { recursive: true, force: true });
        } catch {
          // best-effort temp dir cleanup
        }
      }
    }

    if ((testsBefore?.exitCode ?? 1) !== 0) {
      finalLedgerEmitted = true;
      await emitLedger({
        state: 'failed',
        base_sha: baseSha,
        summary: 'baseline kirmizi',
      });
      return {
        exitCode: 2,
        reason: 'baseline kirmizi',
        tests_before: testsBefore,
      };
    }

    // (b) Run through zeroshot path (worktree: true, risk: 'critical')
    const childEnv = { ...env, TEAM_PARENT_ID: improveTaskId };
    const zsTask = {
      title: proposalData.title ?? `improve: ${proposalId}`,
      input: proposalPath,
      cwd: resolvedTarget,
      risk: 'critical',
    };
    const routing = await prepareRoute(config, { risk: 'critical' }, { env: childEnv, redact, now: startedAt });
    const selection = selectLanes(config, zsTask, routing);
    const zsResult = await runZeroshot(
      config,
      zsTask,
      { delivery: 'none', worktree: true, detach: false, dryRun: false },
      { ...routing, env: childEnv },
      selection,
      {},
    );

    const captureForLocate = async (program, args, opts) => {
      if (program === 'git') {
        const cIdx = args.indexOf('-C');
        if (cIdx !== -1 && cIdx + 1 < args.length) {
          const dir = args[cIdx + 1];
          const rest = args.slice(cIdx + 2);
          const res = await runGit(rest, dir, opts?.env ?? env);
          return String(res?.stdout ?? '');
        }
      }
      return captureProgram(program, args, opts);
    };

    const explicitWorktree = zsResult?.worktreePath ?? zsResult?.worktree ?? null;
    let worktreePath = explicitWorktree;
    let branch = zsResult?.branch ?? null;
    if (!worktreePath) {
      const located = await locateResultWorktree({
        runResult: zsResult,
        worktreesDir,
        capture: captureForLocate,
        env,
      });
      worktreePath = located.targetDir;
      branch = located.branch ?? branch;
    }

    const reasons = [];
    if ((zsResult?.exitCode ?? 1) !== 0) {
      reasons.push(`Zeroshot koşusu başarısız oldu (çıkış kodu: ${zsResult?.exitCode ?? 'bilinmiyor'})`);
    }

    // (c) In the produced worktree: run tests + (zeroshot-kit only) golden set
    let testsAfter = { pass: 0, fail: 0, exitCode: 1 };
    let diffStat = '';
    let goldenSummary = targetIsZeroshotKit
      ? null
      : { verdict: 'skipped', reason: 'altın set yalnız zeroshot-kit hedefinde anlamlı' };

    if (worktreePath) {
      testsAfter = await runTests(testCmd, worktreePath, childEnv);
      const beforeKnown = typeof testsBefore?.pass === 'number' && typeof testsBefore?.fail === 'number';
      const afterKnown = typeof testsAfter?.pass === 'number' && typeof testsAfter?.fail === 'number';
      if (!beforeKnown || !afterKnown) {
        reasons.push('Test sonuçları ayrıştırılamadı (unknown)');
      } else if (testsAfter.exitCode !== 0 || testsAfter.fail > 0) {
        reasons.push(`Testler başarısız (geçen: ${testsAfter.pass}, kalan: ${testsAfter.fail})`);
      } else if (testsAfter.pass < testsBefore.pass) {
        reasons.push(`Test sayısında gerileme: başlangıç ${testsBefore.pass}, yeni ${testsAfter.pass}`);
      }

      try {
        const diffRes = await runGit(['diff', '--stat', baseSha], worktreePath, env);
        diffStat = String(diffRes?.stdout ?? '').trimEnd();
      } catch {
        diffStat = '';
      }
      try {
        const wtStatus = await runGit(['status', '--porcelain'], worktreePath, env);
        const untrackedCount = String(wtStatus?.stdout ?? '')
          .split(/\r?\n/)
          .filter((line) => line.startsWith('?? '))
          .length;
        if (untrackedCount > 0) {
          diffStat = diffStat ? `${diffStat}\nUntracked files: ${untrackedCount}` : `Untracked files: ${untrackedCount}`;
        }
      } catch {
        // ignore status error
      }

      if (targetIsZeroshotKit) {
        let changedFiles;
        let listingError = null;
        try {
          changedFiles = await listCandidateChangedFiles(runGit, worktreePath, baseSha, env);
        } catch (error) {
          listingError = error;
        }

        if (listingError) {
          const detail = listingError?.message ?? String(listingError);
          const reason = `Aday değişiklikleri listelenemedi: ${detail}`;
          goldenSummary = { verdict: 'error', reason };
          reasons.push(reason);
        } else {
          const touchedFixtures = changedFiles
            .filter(isProtectedFixturePath)
            .sort((a, b) => a.toLowerCase().localeCompare(b.toLowerCase()));
          if (touchedFixtures.length > 0) {
            const reason = `Aday altın set veya kabul fikstürlerini değiştirdi: ${touchedFixtures.slice(0, 5).join(', ')}`;
            goldenSummary = { verdict: 'error', reason };
            reasons.push(reason);
          } else {
            let criticalIds = [];
            let effectiveGoldenIds = goldenIds;
            try {
              const manifest = await loadGoldenManifest(defaultGoldenManifestPath);
              criticalIds = (manifest.tasks ?? []).filter((t) => t.critical).map((t) => t.id);
              if (Array.isArray(goldenIds) && goldenIds.length > 0) {
                effectiveGoldenIds = [...new Set([...goldenIds, ...criticalIds])];
              }
            } catch {
              // if manifest cannot be loaded, fall back to goldenIds
            }

            try {
              const goldenRes = await runGoldenTests(
                worktreePath,
                config,
                { ids: effectiveGoldenIds, repeat: goldenRepeat, dryRun: false, keep, goldenTimeoutMs },
                { env: childEnv, runsRoot: join(reportDir, 'golden') },
              );
              const gReport = goldenRes?.report ?? goldenRes;
              if (!gReport || typeof gReport !== 'object' || Array.isArray(gReport)) {
                throw new Error('geçersiz altın set raporu');
              }
              const gTasks = Array.isArray(gReport.tasks) ? gReport.tasks : [];
              const isPassK = (val) => val === true || val === 1;
              const missingCritical = criticalIds.some((id) => {
                const found = gTasks.find((t) => t.id === id);
                return !found || !isPassK(found.passK);
              });
              const criticalFailed = missingCritical || gTasks.some((t) => t.critical && !isPassK(t.passK));
              const goldenPassed = gReport.verdict === 'pass' && !criticalFailed && (goldenRes?.exitCode ?? 0) === 0;
              goldenSummary = {
                verdict: gReport.verdict ?? (goldenPassed ? 'pass' : 'fail'),
                tasks: gTasks,
              };
              if (!goldenPassed) {
                reasons.push('Altın görev setinde (golden) kritik görev başarısız oldu (pass^k < 1)');
              }
            } catch (error) {
              const detail = error?.message ?? String(error);
              goldenSummary = {
                verdict: 'error',
                reason: detail,
              };
              reasons.push(`Altın set aday kodla çalıştırılamadı: ${detail}`);
            }
          }
        }
      }
    } else {
      reasons.push('Zeroshot koşusu bir worktree üretmedi');
    }

    const verdict = reasons.length === 0 ? 'candidate' : 'rejected';

    // Cleanup rejected worktree and branch unless --keep
    if (verdict === 'rejected' && worktreePath && !keep) {
      try {
        await runGit(['worktree', 'remove', '--force', worktreePath], resolvedTarget, env);
      } catch {
        // best-effort cleanup
      }
      const trimmedBranch = typeof branch === 'string' ? branch.trim() : '';
      if (trimmedBranch && trimmedBranch !== 'main' && trimmedBranch !== 'master' && trimmedBranch !== 'HEAD') {
        try {
          let currentBranch = '';
          try {
            const curRes = await runGit(['rev-parse', '--abbrev-ref', 'HEAD'], resolvedTarget, env);
            currentBranch = String(curRes?.stdout ?? '').trim();
          } catch {
            // ignore if current branch cannot be determined
          }
          if (trimmedBranch !== currentBranch) {
            await runGit(['branch', '-D', trimmedBranch], resolvedTarget, env);
          }
        } catch {
          // best-effort branch cleanup
        }
      }
    }

    const report = {
      ts,
      proposal_id: proposalId,
      title: zsTask.title,
      target: resolvedTarget,
      base_sha: baseSha,
      branch,
      worktree: worktreePath,
      verdict,
      reasons,
      tests_before: testsBefore,
      tests_after: testsAfter,
      diff_stat: diffStat,
      golden: goldenSummary,
    };

    await writeRunJson(join(reportDir, 'report.json'), report, redact);
    await writeFile(join(reportDir, 'report.md'), redact(formatImproveReportMarkdown(report)), 'utf8');

    // Archive
    await mkdir(resolve(archivePath, '..'), { recursive: true });
    const archiveLine = JSON.stringify({
      ts,
      proposal_id: proposalId,
      target: resolvedTarget,
      base_sha: baseSha,
      branch,
      verdict,
      reasons,
      tests_before: testsBefore,
      tests_after: testsAfter,
      golden: goldenSummary,
    });
    await appendFile(archivePath, `${archiveLine}\n`, 'utf8');

    // Final ledger event
    finalLedgerEmitted = true;
    if (verdict === 'candidate') {
      await emitLedger({
        state: 'input_required',
        needs: 'sahip birlestirme onayi',
        base_sha: baseSha,
        result_ref: join(reportDir, 'report.md'),
        summary: truncate(`Aday dal hazır: ${branch ?? '-'}`, 300),
      });
    } else {
      await emitLedger({
        state: 'failed',
        base_sha: baseSha,
        result_ref: join(reportDir, 'report.md'),
        summary: truncate(reasons.join('; '), 300),
      });
    }

    return {
      exitCode: verdict === 'candidate' ? 0 : 1,
      report,
      reportDir,
    };
  } catch (error) {
    if (!finalLedgerEmitted) {
      finalLedgerEmitted = true;
      const detail = error?.message ?? String(error);
      await emitLedger({
        state: 'failed',
        ...(baseSha ? { base_sha: baseSha } : {}),
        summary: truncate(redact(`Beklenmeyen hata: ${detail}`), 200),
      });
    }
    throw error;
  }
}
