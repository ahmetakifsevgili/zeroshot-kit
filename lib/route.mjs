import { laneStats } from './history.mjs';
import { fiveHourResetTime, freshQuota, weeklyResetTime } from './quota.mjs';

const DAY_MS = 86_400_000;
const targetTier = { small: 1, normal: 2, critical: 3 };

function tierRank(lane, risk) {
  const tier = lane.tier ?? (lane.strong ? 3 : 2);
  const target = targetTier[risk] ?? 2;
  if (tier === target) return 0;
  return tier > target ? tier - target : 100 + (target - tier);
}

export function classifyRisk({ risk = 'normal', targets = [] }) {
  if (!['small', 'normal', 'critical'].includes(risk)) throw new Error('risk small, normal veya critical olmalı');
  if (!Array.isArray(targets) || targets.some((target) => typeof target !== 'string' || !target.trim())) {
    throw new Error('targets dosya yollarından oluşan bir dizi olmalı');
  }
  return targets.length >= 4 ||
    targets.some((target) => /auth|payment|migrations?|schema|permissions|security|session|billing/i.test(target))
    ? 'critical' : risk;
}

function quotaEligibility(lane, row, thresholds, stat, collectedAt, observedAt, now) {
  if ((collectedAt !== undefined && !freshQuota(collectedAt, now)) ||
      (observedAt !== undefined && !freshQuota(observedAt, now))) {
    return { reason: 'stale-quota' };
  }
  if (!row || !['OK', 'SKIP'].includes(row.status) ||
      ![row.h5, row.weekly].every((value) => Number.isFinite(value) && value >= 0 && value <= 100)) {
    return { reason: `status=${row?.status ?? 'UNKNOWN'}` };
  }
  const observation = observedAt ?? collectedAt;
  const start = observation === undefined ? now : Date.parse(observation);
  const fiveReset = fiveHourResetTime(row.reset, start);
  const weekReset = weeklyResetTime(row.wreset);
  if (observation !== undefined && (!(weekReset > +now) || ((row.h5 > 0 || row.reset != null) && !(fiveReset > +now)))) {
    return { reason: 'expired-window' };
  }

  const h5Limit = lane.thresholds?.h5 ?? thresholds?.h5 ?? 80;
  const weekLimit = lane.thresholds?.weekly ?? thresholds?.weekly ?? 95;
  const fiveRemaining = h5Limit - row.h5;
  const weekRemaining = weekLimit - row.weekly;
  const fiveBlocked = fiveRemaining <= 0 || (row.status === 'SKIP' && row.h5 >= 80);
  const weekBlocked = weekRemaining <= 0 || (row.status === 'SKIP' && row.weekly >= 95);
  const fiveStrong = lane.strong && row.h5 > 50;
  const weekStrong = lane.strong && row.weekly > 70;
  const fiveReserve = stat.measured >= 3 && 1.5 * stat.five > fiveRemaining;
  const weekReserve = stat.measured >= 3 && 1.5 * stat.week > weekRemaining;
  const reason = row.status === 'SKIP' || fiveBlocked || weekBlocked ? 'quota-limit'
    : fiveStrong || weekStrong ? 'strong-reserve' : fiveReserve || weekReserve ? 'reserve' : null;
  if (reason) {
    const resets = [];
    if (fiveBlocked || fiveStrong || fiveReserve) resets.push(fiveReset);
    if (weekBlocked || weekStrong || weekReserve) resets.push(weekReset);
    const canFitAfterReset = h5Limit > 0 && weekLimit > 0 &&
      (stat.measured < 3 || (1.5 * stat.five <= h5Limit && 1.5 * stat.week <= weekLimit));
    // A SKIP below all base limits does not reveal which quota rule stopped the lane.
    const knownSkip = row.status !== 'SKIP' || fiveBlocked || weekBlocked;
    return {
      reason,
      next: knownSkip && canFitAfterReset && resets.length && resets.every((time) => time > +now)
        ? Math.max(...resets) : null,
    };
  }
  return {
    resetPriority: weekReset > +now && weekReset - +now <= DAY_MS && row.weekly <= 90,
    weekReset,
    load: Math.max(row.h5 / h5Limit, row.weekly / weekLimit),
    observed: stat.measured >= 3
      ? Math.max(stat.five / fiveRemaining, stat.week / weekRemaining) / Math.max(0.1, stat.success ?? 0)
      : null,
  };
}

function rankRole(options, role, risk) {
  const { lanes, quota, now, thresholds, readyPayg = new Set(), history = [], collectedAt, observedAt, harnesses } = options;
  const candidates = [];
  const waiting = [];
  const reasons = [];
  for (const lane of lanes.filter((lane) => lane.roles.includes(role))) {
    const payg = lane.billing === 'payg';
    const label = `${lane.id} (${role}, ${payg ? 'payg' : lane.quotaRow})`;
    const reject = (reason) => reasons.push(`${label}: ${reason}`);
    if (!lane.enabled) {
      reject('devre dışı');
      continue;
    }
    if (harnesses && !harnesses.has(lane.harness)) {
      reject('cli-yok');
      continue;
    }
    const stat = laneStats(history, lane, role, risk);
    const lowAcceptance = stat.n >= 5 && stat.success < 0.6 &&
      !(stat.lastRunAt !== null && +now - stat.lastRunAt > DAY_MS);
    const row = Object.hasOwn(quota, lane.quotaRow) ? quota[lane.quotaRow] : undefined;
    const eligibility = payg
      ? { reason: readyPayg.has(lane.id) ? null : 'anahtar yok', resetPriority: false, weekReset: Infinity, load: 0, observed: null }
      : quotaEligibility(lane, row, thresholds, stat, collectedAt, observedAt, now);
    if (lowAcceptance || eligibility.reason) {
      reject(lowAcceptance ? 'low-acceptance' : eligibility.reason);
      if (!lowAcceptance && eligibility.next) waiting.push({ lane, next: eligibility.next });
      continue;
    }
    candidates.push({ lane, payg, ...eligibility, quality: stat.n >= 5 ? Math.round(stat.success * 10) : null,
      order: candidates.length });
    reasons.push(`${label}: ${payg ? 'bağlantı hazır' : `5h=${row.h5}%, weekly=${row.weekly}%`}`);
  }
  return { available: candidates.map(({ lane }) => lane), candidates, waiting, reasons };
}

function compareCandidates(a, b, risk, { calibrated, metered, preferredPayg } = {}) {
  return (preferredPayg === undefined ? 0 : Number(b.payg === preferredPayg) - Number(a.payg === preferredPayg)) ||
    tierRank(a.lane, risk) - tierRank(b.lane, risk) ||
    (a.lane.priority ?? 0) - (b.lane.priority ?? 0) ||
    (calibrated ? b.quality - a.quality : 0) ||
    (metered ? a.observed - b.observed : 0) ||
    Number(b.resetPriority) - Number(a.resetPriority) ||
    (a.resetPriority && b.resetPriority ? a.weekReset - b.weekReset : 0) ||
    a.load - b.load || a.order - b.order;
}

function bestLane(candidates, risk, preferredPayg) {
  const groups = Map.groupBy(candidates, ({ payg }) => payg);
  const best = [];
  for (const group of groups.values()) {
    const minRank = Math.min(...group.map(({ lane }) => tierRank(lane, risk)));
    const topTier = group.filter(({ lane }) => tierRank(lane, risk) === minRank);
    const calibrated = topTier.every(({ quality }) => quality !== null);
    const metered = topTier.every(({ observed }) => observed !== null);
    best.push(topTier.sort((a, b) => compareCandidates(a, b, risk, { calibrated, metered }))[0]);
  }
  return best.sort((a, b) => compareCandidates(a, b, risk, { preferredPayg }))[0]?.lane;
}

export function rankLanes(options) {
  const risk = classifyRisk(options);
  return { risk, workers: rankRole(options, 'worker', risk), reviewers: rankRole(options, 'reviewer', risk) };
}

function nextPair(workers, reviewers) {
  let next = Infinity;
  for (const worker of workers) {
    for (const reviewer of reviewers) {
      if (worker.lane.family !== reviewer.lane.family) {
        next = Math.min(next, Math.max(worker.next, reviewer.next));
      }
    }
  }
  return Number.isFinite(next) ? new Date(next).toISOString() : null;
}

export function selectLanes({ workers, reviewers, risk }, {
  workerPolicy = 'subscription-first', reviewerPolicy = 'subscription-only', fullWorkerLanes = new Set(),
} = {}) {
  const reasons = [...workers.reasons, ...reviewers.reasons];
  const workerAllowed = (lane) => !fullWorkerLanes.has(lane.id);
  const reviewerAllowed = (lane) => reviewerPolicy !== 'subscription-only' || lane.billing !== 'payg';
  const writers = workers.candidates.filter(({ lane }) => workerAllowed(lane));
  const reviews = reviewers.candidates.filter(({ lane }) => reviewerAllowed(lane));
  const preferredPayg = workerPolicy === 'payg-first';
  const pairedWriters = writers.filter(({ lane }) => reviews.some((review) => review.lane.family !== lane.family));
  const worker = bestLane(pairedWriters.length ? pairedWriters : writers, risk, preferredPayg);
  for (const { lane } of reviews) {
    if (lane.family === worker?.family) reasons.push(`${lane.id}: yazarla aynı aile olduğu için incelemeden elendi`);
  }
  const reviewer = worker && bestLane(reviews.filter(({ lane }) => lane.family !== worker.family), risk);
  if (!reviewer) {
    const withWait = (available, waiting, allowed) => [
      ...available.map(({ lane }) => ({ lane, next: 0 })), ...waiting.filter(({ lane }) => allowed(lane)),
    ];
    const next = nextPair(withWait(writers, workers.waiting, workerAllowed),
      withWait(reviews, reviewers.waiting, reviewerAllowed));
    const reason = worker ? `${worker.id} için farklı aileden uygun inceleyici yok.` : 'Uygun yazar yok.';
    return { blocked: true, reason: [reason, ...reasons].join('\n'), ...(next ? { next } : {}) };
  }
  reasons.push(`Risk ${risk}. Yazar ${worker.id} (${workerPolicy}), kabul ve kod inceleyicisi ${reviewer.id}.`);
  return { blocked: false, worker, acceptance: reviewer, code: reviewer, reason: reasons.join('\n') };
}

export function chooseLanes(options) {
  return selectLanes(rankLanes(options), options);
}
