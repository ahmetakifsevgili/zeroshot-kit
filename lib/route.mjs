import { weeklyResetTime } from './quota.mjs';

export function rankLanes({ lanes, quota, now, thresholds, readyPayg = new Set() }) {
  const reasons = [];
  const candidates = [];
  for (const lane of lanes) {
    const payg = lane.billing === 'payg';
    const row = Object.hasOwn(quota, lane.quotaRow) ? quota[lane.quotaRow] : undefined;
    const label = `${lane.id} (${payg ? 'payg' : lane.quotaRow})`;
    if (!lane.enabled) {
      reasons.push(`${label}: devre dışı`);
      continue;
    }
    if (payg) {
      if (readyPayg.has(lane.id)) {
        candidates.push({ lane, resetPriority: false, load: 0 });
        reasons.push(`${label}: bağlantı hazır`);
      } else {
        reasons.push(`${label}: anahtar yok`);
      }
      continue;
    }
    const h5Limit = lane.thresholds?.h5 ?? thresholds?.h5 ?? 80;
    const weeklyLimit = lane.thresholds?.weekly ?? thresholds?.weekly ?? 95;
    if (row?.status !== 'OK') {
      reasons.push(`${label}: status=${row?.status ?? 'UNKNOWN'}`);
    } else if (!Number.isFinite(row.h5) || !Number.isFinite(row.weekly) ||
        row.h5 < 0 || row.weekly < 0 || row.h5 >= h5Limit || row.weekly >= weeklyLimit) {
      reasons.push(`${label}: kota eşiği veya geçersiz ölçüm (5h=${row.h5}%, weekly=${row.weekly}%)`);
    } else {
      const hoursToReset = (weeklyResetTime(row.wreset) - Number(now)) / 3_600_000;
      const resetPriority = hoursToReset > 0 && hoursToReset <= 24 && row.weekly <= 90;
      candidates.push({ lane, resetPriority, load: Math.max(row.h5, row.weekly) });
      reasons.push(`${label}: 5h=${row.h5}%, weekly=${row.weekly}%, yakın sıfırlama önceliği=${resetPriority ? 'var' : 'yok'}`);
    }
  }

  candidates.sort((a, b) => (a.lane.priority ?? 0) - (b.lane.priority ?? 0) ||
    Number(b.resetPriority) - Number(a.resetPriority) || a.load - b.load);
  return { candidates: candidates.map(({ lane }) => lane), reasons };
}

export function selectLanes({ candidates, reasons: eligibilityReasons }, {
  workerPolicy = 'subscription-first', reviewerPolicy = 'subscription-only', fullWorkerLanes = new Set(),
} = {}) {
  const reasons = [...eligibilityReasons];
  const workers = candidates.filter((lane) => lane.roles.includes('worker') && !fullWorkerLanes.has(lane.id));
  const preferredPayg = workerPolicy === 'payg-first';
  const worker = workers.find((lane) => (lane.billing === 'payg') === preferredPayg) ?? workers[0];
  if (!worker) return { blocked: true, reason: ['Uygun yazar yok.', ...reasons].join('\n') };

  const reviewers = candidates.filter((lane) => lane.roles.includes('reviewer') &&
    (reviewerPolicy !== 'subscription-only' || lane.billing !== 'payg'));
  for (const lane of reviewers) {
    if (lane.family === worker.family) reasons.push(`${lane.id}: yazarla aynı aile olduğu için incelemeden elendi`);
  }
  const reviewer = reviewers.find((lane) => lane.family !== worker.family);
  if (!reviewer) {
    return { blocked: true, reason: [`${worker.id} için farklı aileden uygun inceleyici yok.`, ...reasons].join('\n') };
  }
  reasons.push(`Yazar ${worker.id} (${workerPolicy}), kabul ve kod inceleyicisi ${reviewer.id}. Şerit sırası: priority, yakın sıfırlama, en yüksek kota kullanımı, config sırası.`);
  return { blocked: false, worker, acceptance: reviewer, code: reviewer, reason: reasons.join('\n') };
}

export function chooseLanes(options) {
  return selectLanes(rankLanes(options), options);
}
