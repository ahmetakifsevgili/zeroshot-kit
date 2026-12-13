import { weeklyResetTime } from './quota.mjs';

export function chooseLanes({ lanes, quota, now, thresholds = {} }) {
  const { h5: h5Limit = 80, weekly: weeklyLimit = 95 } = thresholds;
  const reasons = [];
  const candidates = [];
  for (const lane of lanes) {
    const row = Object.hasOwn(quota, lane.quotaRow) ? quota[lane.quotaRow] : undefined;
    const label = `${lane.id} (${lane.quotaRow})`;
    if (!lane.enabled) {
      reasons.push(`${label}: devre dışı`);
    } else if (row?.status !== 'OK') {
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

  // Stable sort preserves config order when both rank fields tie.
  candidates.sort((a, b) => Number(b.resetPriority) - Number(a.resetPriority) || a.load - b.load);
  const worker = candidates.find(({ lane }) => lane.roles.includes('worker'))?.lane;
  if (!worker) return { blocked: true, reason: ['Uygun yazar yok.', ...reasons].join('\n') };

  const reviewers = candidates.filter(({ lane }) => lane.roles.includes('reviewer'));
  for (const { lane } of reviewers) {
    if (lane.family === worker.family) reasons.push(`${lane.id}: yazarla aynı aile olduğu için incelemeden elendi`);
  }
  const reviewer = reviewers.find(({ lane }) => lane.family !== worker.family)?.lane;
  if (!reviewer) {
    return { blocked: true, reason: [`${worker.id} için farklı aileden uygun inceleyici yok.`, ...reasons].join('\n') };
  }
  reasons.push(`Yazar ${worker.id}, kabul ve kod inceleyicisi ${reviewer.id}. Uygun roller sıfırlama önceliği, en yüksek kota kullanımı ve config sırasıyla sıralandı.`);
  return { blocked: false, worker, acceptance: reviewer, code: reviewer, reason: reasons.join('\n') };
}
