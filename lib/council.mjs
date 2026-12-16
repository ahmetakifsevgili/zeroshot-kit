import { mkdir, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { appendEvent, newTaskId, truncate } from './ledger.mjs';
import { rankLanes } from './route.mjs';

const TARGET_FAMILIES = ['anthropic', 'google', 'openai'];

export function selectCouncilMembers(lanes, quota, risk) {
  const ranked = rankLanes({
    lanes,
    quota: quota ?? {},
    now: new Date(),
    risk,
  });
  const candidates = ranked.reviewers.available.length > 0
    ? ranked.reviewers.available
    : lanes.filter((l) => l.enabled);

  const chosen = [];
  for (const family of TARGET_FAMILIES) {
    const match = candidates.find((l) => l.family === family)
      ?? lanes.find((l) => l.enabled && l.family === family);
    if (match) chosen.push(match);
  }
  return chosen;
}

export function resolveCouncilChair(config, members = [], chairId) {
  const lanes = config?.lanes ?? [];
  if (chairId) {
    const found = lanes.find((l) => l.id === chairId);
    if (!found) {
      throw new Error(`Bilinmeyen chair lane: ${chairId}`);
    }
    return found;
  }
  return lanes.find((l) => l.id === config?.councilChair && l.enabled !== false) ?? members[0];
}

export function shouldConvene({ risk = 'normal', explicit = false, disagreement = false, repeatedFailures = 0 } = {}) {
  return explicit === true || risk === 'critical' || disagreement === true || repeatedFailures >= 2;
}

function sanitizeLabel(value) {
  return String(value || 'member').replace(/[^a-zA-Z0-9._-]+/g, '_');
}

function escapeRegExp(value) {
  return String(value).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function anonymizeText(text, members = []) {
  let out = String(text ?? '');
  const tokens = new Set();
  for (const m of members) {
    for (const field of [m.id, m.model, m.provider, m.family]) {
      if (typeof field === 'string' && field.trim().length > 0) {
        tokens.add(field.trim());
      }
    }
  }
  const sorted = [...tokens].sort((a, b) => b.length - a.length);
  for (const token of sorted) {
    const re = new RegExp(escapeRegExp(token), 'gi');
    out = out.replace(re, '[GIZLI]');
  }
  return out;
}

function shuffleArray(items) {
  const arr = [...items];
  for (let i = arr.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [arr[i], arr[j]] = [arr[j], arr[i]];
  }
  return arr;
}

function formatEvidence(evidence = []) {
  if (!Array.isArray(evidence) || evidence.length === 0) return 'Ek kanıt yok.';
  return evidence.map((item, idx) => {
    if (typeof item === 'string') return `### Kanıt ${idx + 1}\n${item}`;
    const label = item.label || item.path || `Kanıt ${idx + 1}`;
    return `### ${label}\n${item.content ?? ''}`;
  }).join('\n\n');
}

function buildRound1Prompt(question, evidence) {
  return [
    'Sen yüksek riskli bir karar için toplanan bağımsız konsey üyesisin.',
    'Aşağıdaki soruyu ve kanıtları inceleyerek kendi bağımsız görüşünü Türkçe olarak yapılandırılmış şekilde ver:',
    '- **Pozisyon**: Net karar/öneri',
    '- **Gerekçeler**: Temel dayanaklar',
    '- **Riskler**: Olası riskler ve yan etkiler',
    '- **Güven (0-1)**: 0 ile 1 arasında sayısal güven skoru',
    '',
    '## Soru',
    question,
    '',
    '## Kanıtlar',
    formatEvidence(evidence),
  ].join('\n');
}

function buildRound2Prompt(question, otherEntries, evidenceText = '') {
  const letters = 'ABCDEFGHIJKLMNOPQRSTUVWXYZ';
  const blocks = otherEntries.map((entry, idx) => {
    const label = `Gorus ${letters[idx] ?? idx + 1}`;
    return `### ${label}\n${entry.anonymizedText}`;
  });
  const lines = [
    'Aşağıda diğer konsey üyelerinin anonimleştirilmiş görüşleri yer almaktadır.',
    'Bu görüşleri eleştir, güçlü ve zayıf yönlerini belirt ve kendi güncellenmiş pozisyonunu Türkçe olarak yaz:',
    '- **Eleştiri**: Diğer görüşlerdeki eksikler, hatalar veya katıldığın noktalar',
    '- **Güncellenmiş Pozisyon**: Son kararın ve güven skorun (0-1)',
    '',
    '## Soru',
    question,
  ];
  if (evidenceText) {
    lines.push('', '## Kanıtlar', evidenceText);
  }
  lines.push('', '## Diğer Görüşler', ...blocks);
  return lines.join('\n');
}

function buildChairPrompt(question, evidence, round1Results, round2Results) {
  const r1Block = round1Results.map((r) => (
    `### Üye: ${r.member.id} (${r.member.family})\n${r.text}`
  )).join('\n\n');

  const r2Block = round2Results.map((r) => (
    `### Üye: ${r.member.id} (${r.member.family})\n${r.text}`
  )).join('\n\n');

  return [
    'Sen konsey başkanısın. Tüm bağımsız görüşleri ve anonim eleştirileri sentezleyerek nihai kararı Türkçe olarak yaz.',
    'ÖNEMLİ: Çoğunluk görüşüne katılmayan her azınlık/muhalif görüşü ortalama alarak yok etme; her birini ayrı ayrı "Muhalefet serhi" bölümünde açıkça koru.',
    '',
    'Çıktı formatı:',
    '- **Karar (Decision)**: Nihai karar',
    '- **Gerekçe (Rationale)**: Kararın dayanakları',
    '- **Muhalefet serhi**: Azınlıkta kalan veya farklılaşan her üyenin görüşü ve gerekçesi',
    '- **Güven (Confidence 0-1)**: 0-1 arası güven skoru',
    '- **Kill criteria**: Bu kararı tersine çevirecek somut kanıtlar veya koşullar',
    '',
    '## Soru',
    question,
    '',
    '## Kanıtlar',
    formatEvidence(evidence),
    '',
    '## Tur 1: Bağımsız Görüşler',
    r1Block || 'Yok',
    '',
    '## Tur 2: Anonim Eleştiriler',
    r2Block || 'Yok',
  ].join('\n');
}

async function safeLedger(partial, { now } = {}) {
  try {
    return await appendEvent(partial, { now });
  } catch {
    return { ok: false };
  }
}

function hasQuorum(members) {
  return new Set(members.map((m) => m.family)).size >= 2;
}

function isLaneEligible(lane, quotaRows, hasQuotaData, explicit) {
  if (!hasQuotaData) return Boolean(explicit);
  if (!lane.quotaRow) return Boolean(explicit);
  return quotaRows[lane.quotaRow]?.status === 'OK';
}

export async function runCouncil(
  { question, evidence = [], members = [], chair, cwd = process.cwd(), runDir, quotaRows, explicit = false, chairExplicit = false },
  { runMember, now = () => new Date() } = {},
) {
  const getNow = typeof now === 'function' ? now : () => new Date(now);
  const startedAt = +getNow();
  const parentTaskId = newTaskId(getNow());
  const project = basename(cwd);

  if (runDir) {
    await mkdir(join(runDir, 'round1'), { recursive: true });
    await mkdir(join(runDir, 'round2'), { recursive: true });
    await writeFile(
      join(runDir, 'question.md'),
      `# Konsey Sorusu\n\n${question}\n\n## Kanıtlar\n\n${formatEvidence(evidence)}\n`,
      'utf8',
    );
  }

  await safeLedger({
    task_id: parentTaskId,
    source: 'council',
    state: 'submitted',
    title: truncate(`Konsey: ${question}`, 120),
    project,
    cwd,
    risk: 'critical',
  }, { now: getNow() });

  const hasQuotaData = Boolean(quotaRows && typeof quotaRows === 'object' && Object.keys(quotaRows).length > 0);
  if (!hasQuotaData && !explicit) {
    const totalMs = Math.max(0, +getNow() - startedAt);
    const result = {
      status: 'quota_unknown',
      parentTaskId,
      question,
      members: [],
      chair: chair ? { id: chair.id, family: chair.family } : null,
      timings: { totalMs, round1Ms: 0, round2Ms: 0, synthesisMs: 0 },
      failedPhase: 'quota',
      rounds: { round1: [], round2: [] },
      synthesis: null,
    };
    if (runDir) {
      await writeFile(join(runDir, 'council.json'), JSON.stringify(result, null, 2), 'utf8');
    }
    await safeLedger({
      task_id: parentTaskId,
      source: 'council',
      state: 'failed',
      title: truncate(`Konsey: ${question}`, 120),
      project,
      cwd,
      summary: 'Kota verisi eksik (quota_unknown)',
      duration_s: Number((totalMs / 1000).toFixed(3)),
    }, { now: getNow() });
    return result;
  }

  const eligibleMembers = members.filter((m) => isLaneEligible(m, quotaRows, hasQuotaData, explicit));

  const chairEligible = !chair || isLaneEligible(chair, quotaRows, hasQuotaData, explicit);
  const chairQuotaStatus = chair
    ? (chair.quotaRow && quotaRows?.[chair.quotaRow]?.status) || 'MISSING'
    : null;

  if (chair && !chairEligible && chairExplicit) {
    const totalMs = Math.max(0, +getNow() - startedAt);
    const result = {
      status: 'chair_unavailable',
      parentTaskId,
      question,
      members: eligibleMembers.map((m) => ({ id: m.id, family: m.family, model: m.model, provider: m.provider })),
      chair: {
        id: chair.id,
        family: chair.family,
        quotaRow: chair.quotaRow ?? null,
        status: chairQuotaStatus,
      },
      timings: { totalMs, round1Ms: 0, round2Ms: 0, synthesisMs: 0 },
      failedPhase: 'quota',
      rounds: { round1: [], round2: [] },
      synthesis: null,
    };
    if (runDir) {
      await writeFile(join(runDir, 'council.json'), JSON.stringify(result, null, 2), 'utf8');
    }
    await safeLedger({
      task_id: parentTaskId,
      source: 'council',
      state: 'rejected',
      title: truncate(`Konsey: ${question}`, 120),
      project,
      cwd,
      summary: `Seçilen başkan uygun değil: ${chair.id} (${chairQuotaStatus})`,
    }, { now: getNow() });
    return result;
  }

  if (!hasQuorum(eligibleMembers)) {
    const totalMs = Math.max(0, +getNow() - startedAt);
    const result = {
      status: 'insufficient_quorum',
      parentTaskId,
      question,
      members: eligibleMembers.map((m) => ({ id: m.id, family: m.family, model: m.model, provider: m.provider })),
      chair: chair ? { id: chair.id, family: chair.family } : null,
      timings: { totalMs, round1Ms: 0, round2Ms: 0, synthesisMs: 0 },
      failedPhase: 'quorum',
      rounds: { round1: [], round2: [] },
      synthesis: null,
    };
    if (runDir) {
      await writeFile(join(runDir, 'council.json'), JSON.stringify(result, null, 2), 'utf8');
    }
    await safeLedger({
      task_id: parentTaskId,
      source: 'council',
      state: 'rejected',
      title: truncate(`Konsey: ${question}`, 120),
      project,
      cwd,
      summary: 'Yetersiz yeter sayı (en az 2 farklı aile gerekli)',
    }, { now: getNow() });
    return result;
  }

  await safeLedger({
    task_id: parentTaskId,
    source: 'council',
    state: 'working',
    title: truncate(`Konsey: ${question}`, 120),
    project,
    cwd,
  }, { now: getNow() });

  const invokeWithLedger = async (member, phaseLabel, prompt) => {
    const childId = newTaskId(getNow());
    await safeLedger({
      task_id: childId,
      parent_id: parentTaskId,
      source: 'council',
      state: 'submitted',
      title: truncate(`Konsey ${phaseLabel}: ${member.id}`, 120),
      project,
      cwd,
      lane: member.id,
    }, { now: getNow() });
    await safeLedger({
      task_id: childId,
      parent_id: parentTaskId,
      source: 'council',
      state: 'working',
      title: truncate(`Konsey ${phaseLabel}: ${member.id}`, 120),
      project,
      cwd,
      lane: member.id,
    }, { now: getNow() });

    const callStart = +getNow();
    try {
      const text = await runMember({ member, prompt, phase: phaseLabel, cwd, runDir, taskId: childId });
      const duration_s = Math.max(0, (+getNow() - callStart) / 1000);
      await safeLedger({
        task_id: childId,
        parent_id: parentTaskId,
        source: 'council',
        state: 'completed',
        title: truncate(`Konsey ${phaseLabel}: ${member.id}`, 120),
        project,
        cwd,
        lane: member.id,
        duration_s,
      }, { now: getNow() });
      return { ok: true, member, text: String(text ?? ''), durationMs: +getNow() - callStart };
    } catch (error) {
      const duration_s = Math.max(0, (+getNow() - callStart) / 1000);
      await safeLedger({
        task_id: childId,
        parent_id: parentTaskId,
        source: 'council',
        state: 'failed',
        title: truncate(`Konsey ${phaseLabel}: ${member.id}`, 120),
        project,
        cwd,
        lane: member.id,
        duration_s,
        summary: truncate(error?.message ?? 'Member failed', 300),
      }, { now: getNow() });
      return { ok: false, member, error: error?.message ?? String(error), durationMs: +getNow() - callStart };
    }
  };

  // Phase 1: Independent
  const r1Start = +getNow();
  const r1Prompt = buildRound1Prompt(question, evidence);
  const round1All = await Promise.all(
    eligibleMembers.map((m) => invokeWithLedger(m, 'round1', r1Prompt)),
  );
  const round1Ms = Math.max(0, +getNow() - r1Start);

  if (runDir) {
    for (const r of round1All) {
      const content = r.ok ? r.text : `FAILED: ${r.error}`;
      await writeFile(join(runDir, 'round1', `${sanitizeLabel(r.member.id)}.md`), content, 'utf8');
    }
  }

  const round1Ok = round1All.filter((r) => r.ok);
  if (!hasQuorum(round1Ok.map((r) => r.member))) {
    const totalMs = Math.max(0, +getNow() - startedAt);
    const result = {
      status: 'insufficient_quorum',
      parentTaskId,
      question,
      members: eligibleMembers.map((m) => {
        const r = round1All.find((x) => x.member.id === m.id);
        return { id: m.id, family: m.family, model: m.model, provider: m.provider, round1Ok: r?.ok ?? false, error: r?.error ?? null };
      }),
      chair: chair ? { id: chair.id, family: chair.family } : null,
      timings: { totalMs, round1Ms, round2Ms: 0, synthesisMs: 0 },
      failedPhase: 'round1',
      rounds: { round1: round1All, round2: [] },
      synthesis: null,
    };
    if (runDir) {
      await writeFile(join(runDir, 'council.json'), JSON.stringify(result, null, 2), 'utf8');
    }
    await safeLedger({
      task_id: parentTaskId,
      source: 'council',
      state: 'failed',
      title: truncate(`Konsey: ${question}`, 120),
      project,
      cwd,
      summary: 'Tur 1 sonrası yetersiz yeter sayı',
    }, { now: getNow() });
    return result;
  }

  // Phase 2: Anonymous critique
  const r2Start = +getNow();
  const anonymizedQuestion = anonymizeText(question, eligibleMembers);
  const anonymizedEvidence = evidence.length > 0 ? anonymizeText(formatEvidence(evidence), eligibleMembers) : '';
  const round2All = await Promise.all(
    round1Ok.map((target) => {
      const others = shuffleArray(
        round1Ok
          .filter((other) => other.member.id !== target.member.id)
          .map((other) => ({
            anonymizedText: anonymizeText(other.text, eligibleMembers),
          })),
      );
      const r2Prompt = buildRound2Prompt(anonymizedQuestion, others, anonymizedEvidence);
      return invokeWithLedger(target.member, 'round2', r2Prompt);
    }),
  );
  const round2Ms = Math.max(0, +getNow() - r2Start);

  if (runDir) {
    for (const r of round2All) {
      const content = r.ok ? r.text : `FAILED: ${r.error}`;
      await writeFile(join(runDir, 'round2', `${sanitizeLabel(r.member.id)}.md`), content, 'utf8');
    }
  }

  const round2Ok = round2All.filter((r) => r.ok);
  if (!hasQuorum(round2Ok.map((r) => r.member))) {
    const totalMs = Math.max(0, +getNow() - startedAt);
    const result = {
      status: 'insufficient_quorum',
      parentTaskId,
      question,
      members: eligibleMembers.map((m) => ({ id: m.id, family: m.family, model: m.model, provider: m.provider })),
      chair: chair ? { id: chair.id, family: chair.family } : null,
      timings: { totalMs, round1Ms, round2Ms, synthesisMs: 0 },
      failedPhase: 'round2',
      rounds: { round1: round1All, round2: round2All },
      synthesis: null,
    };
    if (runDir) {
      await writeFile(join(runDir, 'council.json'), JSON.stringify(result, null, 2), 'utf8');
    }
    await safeLedger({
      task_id: parentTaskId,
      source: 'council',
      state: 'failed',
      title: truncate(`Konsey: ${question}`, 120),
      project,
      cwd,
      summary: 'Tur 2 sonrası yetersiz aile çoğunluğu (< 2)',
      duration_s: Number((totalMs / 1000).toFixed(3)),
    }, { now: getNow() });
    return result;
  }

  // Phase 3: Synthesis by chair
  const synStart = +getNow();
  let selectedChair;
  let chairFallbackFrom = null;
  let chairFallbackReason = null;

  if (chair && !chairEligible) {
    const preferred = round1Ok.find((r) => r.member.quotaRow && quotaRows?.[r.member.quotaRow]?.status === 'OK');
    selectedChair = (preferred ?? round1Ok[0]).member;
    chairFallbackFrom = chair.id;
    chairFallbackReason = `Başkan kotası uygun değil: ${chair.id} (${chairQuotaStatus})`;
  } else {
    selectedChair = chair ?? round1Ok[0].member;
  }

  const chairPrompt = buildChairPrompt(question, evidence, round1Ok, round2Ok);
  const chairResult = await invokeWithLedger(selectedChair, 'synthesis', chairPrompt);
  const synthesisMs = Math.max(0, +getNow() - synStart);
  const totalMs = Math.max(0, +getNow() - startedAt);

  if (!chairResult.ok) {
    const chairInfo = { id: selectedChair.id, family: selectedChair.family, ok: false, error: chairResult.error };
    if (chairFallbackFrom) {
      chairInfo.fallbackFrom = chairFallbackFrom;
    }
    const result = {
      status: 'failed',
      parentTaskId,
      question,
      members: eligibleMembers.map((m) => ({ id: m.id, family: m.family, model: m.model, provider: m.provider })),
      chair: chairInfo,
      ...(chairFallbackReason ? { chairFallbackReason } : {}),
      timings: { totalMs, round1Ms, round2Ms, synthesisMs },
      failedPhase: 'synthesis',
      rounds: { round1: round1All, round2: round2All },
      synthesis: null,
    };
    if (runDir) {
      await writeFile(join(runDir, 'council.json'), JSON.stringify(result, null, 2), 'utf8');
    }
    await safeLedger({
      task_id: parentTaskId,
      source: 'council',
      state: 'failed',
      title: truncate(`Konsey: ${question}`, 120),
      project,
      cwd,
      summary: truncate(`Başkan sentezi başarısız: ${chairResult.error}`, 300),
    }, { now: getNow() });
    return result;
  }

  if (runDir) {
    await writeFile(join(runDir, 'synthesis.md'), chairResult.text, 'utf8');
  }

  const chairInfo = { id: selectedChair.id, family: selectedChair.family, ok: true };
  if (chairFallbackFrom) {
    chairInfo.fallbackFrom = chairFallbackFrom;
  }
  const result = {
    status: 'completed',
    parentTaskId,
    question,
    members: eligibleMembers.map((m) => ({ id: m.id, family: m.family, model: m.model, provider: m.provider })),
    chair: chairInfo,
    ...(chairFallbackReason ? { chairFallbackReason } : {}),
    timings: { totalMs, round1Ms, round2Ms, synthesisMs },
    failedPhase: null,
    rounds: { round1: round1All, round2: round2All },
    synthesis: chairResult.text,
  };

  if (runDir) {
    await writeFile(join(runDir, 'council.json'), JSON.stringify(result, null, 2), 'utf8');
  }

  await safeLedger({
    task_id: parentTaskId,
    source: 'council',
    state: 'completed',
    title: truncate(`Konsey: ${question}`, 120),
    project,
    cwd,
    duration_s: totalMs / 1000,
    result_ref: runDir ? join(runDir, 'synthesis.md') : undefined,
  }, { now: getNow() });

  return result;
}
