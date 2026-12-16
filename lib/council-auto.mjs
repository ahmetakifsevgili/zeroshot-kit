import { join } from 'node:path';
import { resolveCouncilChair, runCouncil, selectCouncilMembers, shouldConvene } from './council.mjs';
import { runMember } from './council-runner.mjs';
import { readQuota } from './quota.mjs';

const MAX_EVIDENCE_CHARS = 4000;
const MAX_DECISION_CHARS = 300;

function truncateText(text, maxChars) {
  const value = String(text ?? '');
  return value.length > maxChars ? value.slice(0, maxChars) : value;
}

function extractDecision(synthesis) {
  if (typeof synthesis !== 'string') return '';
  const lines = synthesis
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
  if (!lines.length) return '';
  const chosen = lines.find((line) => line.includes('Karar'))
    ?? lines.find((line) => /karar/i.test(line))
    ?? lines[0];
  return truncateText(chosen, MAX_DECISION_CHARS);
}

export function detectReviewDisagreement(terminalResult) {
  if (!terminalResult || terminalResult.status !== 'failed') return false;
  const verifiers = terminalResult.context?.verifiers;
  if (!Array.isArray(verifiers) || verifiers.length === 0) return false;

  let testsAccepted = false;
  let reviewRejected = false;

  for (const entry of verifiers) {
    const node = entry?.execution?.node;
    if (node !== 'tests' && node !== 'acceptance' && node !== 'code') continue;
    if (typeof entry?.message !== 'string') continue;
    let parsed;
    try {
      parsed = JSON.parse(entry.message);
    } catch {
      continue;
    }
    const verdict = parsed?.signals?.verdict;
    if (node === 'tests' && verdict === 'accepted') testsAccepted = true;
    if ((node === 'acceptance' || node === 'code') && verdict === 'rejected') reviewRejected = true;
  }

  return testsAccepted && reviewRejected;
}

export function autoConveneTrigger({ config, options, task, attempts, result } = {}) {
  if (config?.councilAuto === false) return null;
  if (options?.dryRun || options?.detach) return null;
  if (result?.blocked) return null;
  if (!Array.isArray(attempts) || attempts.length === 0) return null;

  const failedAttempts = attempts.filter((attempt) => attempt?.exitCode === 1).length;
  if (result?.exitCode === 1 && shouldConvene({ repeatedFailures: failedAttempts })) {
    return {
      reason: 'repeated_failures',
      detail: `${failedAttempts} başarısız deneme`,
    };
  }

  if (result?.exitCode === 1 && detectReviewDisagreement(result?.terminalResult)) {
    return {
      reason: 'review_disagreement',
      detail: 'testler geçti ancak inceleme reddetti',
    };
  }

  const lastRisk = attempts.at(-1)?.risk;
  if (task?.council === true && lastRisk === 'critical' && (result?.exitCode === 0 || result?.exitCode === 1)) {
    return {
      reason: 'critical_opt_in',
      detail: 'critical risk ve --council seçimi',
    };
  }

  return null;
}

export async function conveneCouncil(
  { config, task, trigger, attempts, result, councilDir },
  deps = {},
) {
  const {
    readQuota: readQuotaFn = readQuota,
    runCouncil: runCouncilFn = runCouncil,
    runMember: runMemberFn = runMember,
    log = console.error,
  } = deps;
  const triggerReason = trigger?.reason ?? 'bilinmiyor';

  try {
    let quota;
    try {
      quota = await readQuotaFn({
        quotaCmd: config?.quotaCmd,
        timeoutMs: config?.quotaTimeoutMs,
        cacheSec: config?.quotaCacheSec,
      });
    } catch (error) {
      return {
        status: 'skipped',
        trigger: triggerReason,
        reason: `kota okunamadı: ${error?.message || 'bilinmeyen hata'}`,
      };
    }

    if (!quota || typeof quota !== 'object' || Object.keys(quota).length === 0) {
      return {
        status: 'skipped',
        trigger: triggerReason,
        reason: 'kota okunamadı: boş kota yanıtı',
      };
    }

    const members = selectCouncilMembers(config?.lanes ?? [], quota, 'critical');
    const chair = resolveCouncilChair(config, members);

    const eligibleMembers = members.filter(
      (member) => Boolean(member?.quotaRow) && quota[member.quotaRow]?.status === 'OK',
    );
    const eligibleFamilies = new Set(eligibleMembers.map((member) => member.family).filter(Boolean));
    if (eligibleFamilies.size < 2) {
      return {
        status: 'skipped',
        trigger: triggerReason,
        reason: `yetersiz yeter sayı (${eligibleFamilies.size} uygun aile; en az 2 farklı aile gerekli)`,
      };
    }

    const title = String(task?.title ?? 'başlıksız görev').replace(/\s+/g, ' ').trim() || 'başlıksız görev';
    const attemptCount = Array.isArray(attempts) ? attempts.length : 0;
    const question = `"${title}" görevi için otomatik konsey (tetik: ${triggerReason}, ${attemptCount} deneme): nasıl ilerlenmeli?`;

    const attemptsSummary = truncateText(JSON.stringify(attempts ?? [], null, 2), MAX_EVIDENCE_CHARS);
    const terminalReasonRaw = result?.terminalResult?.reason
      ?? result?.terminalResult?.error
      ?? result?.terminalResult?.message
      ?? result?.reason
      ?? (result?.terminalResult?.status ? `status=${result.terminalResult.status}` : `exitCode=${result?.exitCode ?? 'bilinmiyor'}`);
    const terminalReason = truncateText(String(terminalReasonRaw), MAX_EVIDENCE_CHARS);

    const evidence = [
      { label: 'Denemeler özeti', content: attemptsSummary },
      { label: 'Son terminal sonucu', content: terminalReason },
    ];

    const council = await runCouncilFn(
      {
        question,
        evidence,
        members,
        chair,
        cwd: task?.cwd,
        runDir: councilDir,
        quotaRows: quota,
        explicit: false,
        chairExplicit: false,
      },
      { runMember: runMemberFn },
    );

    const status = council?.status ?? 'error';
    const decision = extractDecision(council?.synthesis);
    return {
      status,
      trigger: triggerReason,
      councilDir,
      ...(status === 'completed' && councilDir ? { synthesisPath: join(councilDir, 'synthesis.md') } : {}),
      ...(decision ? { decision } : {}),
      ...(status !== 'completed' && council?.failedPhase
        ? { reason: `konsey tamamlanamadı: ${status} (${council.failedPhase})` }
        : {}),
    };
  } catch (error) {
    const reason = error?.message || String(error);
    try {
      log(`Otomatik konsey hatası: ${reason}`);
    } catch {
      // ignore logger errors
    }
    return {
      status: 'error',
      trigger: triggerReason,
      councilDir,
      reason,
    };
  }
}

export const defaultCouncilRunner = process.execArgv.includes('--test')
  ? async () => ({ status: 'skipped', reason: 'test çalıştırıcısı' })
  : (params) => conveneCouncil(params, { readQuota, runCouncil, runMember });
