import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { foldTasks, ledgerPath, parseSince, readEvents } from './ledger.mjs';
import { laneStats, readHistory } from './history.mjs';

const repoRoot = fileURLToPath(new URL('..', import.meta.url));

function stripBom(value) { return value.replace(/^\uFEFF/, ''); }

export function parseFrontmatter(text) {
  const source = stripBom(text);
  const match = /^---\s*\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/.exec(source);
  if (!match) return null;
  const fields = {};
  for (const line of match[1].split(/\r?\n/)) {
    const field = /^([\w-]+):\s*(.*?)\s*$/.exec(line);
    if (!field) continue;
    let value = field[2];
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    fields[field[1]] = value;
  }
  return fields;
}

async function markdownFiles(folder) {
  const files = await readdir(folder, { withFileTypes: true }).catch((error) => {
    if (error.code === 'ENOENT') return [];
    throw error;
  });
  return files.filter((file) => file.isFile() && file.name.endsWith('.md')).map((file) => file.name).sort();
}

export async function readVaultSections(vault) {
  const readMatching = async (folder, status) => {
    const root = join(vault, folder);
    const names = await markdownFiles(root);
    const rows = [];
    for (const name of names) {
      const text = stripBom(await readFile(join(root, name), 'utf8'));
      if (parseFrontmatter(text)?.status !== status) continue;
      const stem = name.slice(0, -3);
      if (folder === 'Proposals') {
        const split = stem.indexOf(' - ');
        rows.push(`${split < 0 ? stem : stem.slice(0, split)}: ${split < 0 ? stem : stem.slice(split + 3)}`);
      } else {
        rows.push(stem.replace(/^\d{4}-\d{2}-\d{2}\s+-\s*/, ''));
      }
    }
    return rows;
  };
  const [proposals, papercuts] = await Promise.all([
    readMatching('Proposals', 'oneri'), readMatching('Papercuts', 'açık'),
  ]);
  return { proposals, papercuts };
}

function summarizeLanes(history, sinceDate) {
  const recent = history.filter((decision) => !decision.detached &&
    decision.terminalResult?.status && Date.parse(decision.collectedAt) >= sinceDate.getTime());
  const lanes = new Map();
  for (const decision of recent) {
    const lane = decision.selection?.worker;
    if (lane?.id) lanes.set(lane.id, lane);
  }
  return [...lanes.values()].map((lane) => {
    const stats = ['small', 'normal', 'critical'].map((risk) => laneStats(recent, lane, 'worker', risk));
    const n = stats.reduce((sum, stat) => sum + stat.n, 0);
    const successes = stats.reduce((sum, stat) => sum + (stat.success ?? 0) * stat.n, 0);
    return { id: lane.id, n, passed: Math.round(successes), percent: n ? Math.round(successes / n * 100) : null };
  }).filter(({ n }) => n > 0).sort((a, b) => b.n - a.n || a.id.localeCompare(b.id));
}

function quotaLine(quota) {
  return Object.entries(quota).map(([name, item]) => {
    const percent = (value) => Number.isFinite(value) ? String(value) : 'N/A';
    return `${name}: 5 saat %${percent(item.h5)}, hafta %${percent(item.weekly)}, ${item.status}`;
  });
}

export function buildMorningReport(data) {
  const { now, sinceLabel, tasks, proposals, papercuts, lanes, quotaRequested, quota, quotaFailed } = data;
  const completed = tasks.filter(({ state }) => state === 'completed').length;
  const failed = tasks.filter(({ state }) => state === 'failed');
  const working = tasks.filter(({ state }) => ['working', 'submitted', 'input_required'].includes(state)).length;
  const lines = [
    `# Sabah özeti - ${now.toLocaleDateString('sv-SE')}`,
    `Son ${sinceLabel} içinde: ${completed} bitti, ${failed.length} başarısız, ${working} sürüyor.`,
  ];
  if (failed.length) {
    lines.push('', '## Başarısız işler');
    for (const task of failed) lines.push(`- ${task.title}: ${(task.failureSummary || 'Ayrıntı yok.').slice(0, 120)}`);
  }
  lines.push('', '## Onay bekleyenler', ...(proposals.length ? proposals.map((row) => `- ${row}`) : ['Onay bekleyen öneri yok.']));
  lines.push('', '## Açık sorunlar', ...(papercuts.length ? papercuts.map((row) => `- ${row}`) : ['Açık sorun yok.']));
  lines.push('', '## Model karnesi (son 7 gün)', ...(lanes.length
    ? lanes.map(({ id, n, passed, percent }) => `- ${id}: ${n} iş, ${passed} ilk denemede geçti (%${percent})`)
    : ['Son 7 günde koşu yok.']));
  if (quotaRequested) lines.push('', '## Kota', ...(quotaFailed ? ['Kota okunamadı.'] : quotaLine(quota)));
  return `${lines.join('\n')}\n`;
}

export async function runMorning({
  ledger = ledgerPath(process.env), vault = 'D:\\devhome\\AgentHub', runs = resolve(repoRoot, 'runs'),
  out = null, since = '24h', quota = false, now = new Date(), quotaReader = async () => ({}),
  eventsReader = readEvents, historyReader = readHistory, vaultReader = readVaultSections,
} = {}) {
  let sinceDate;
  try { sinceDate = parseSince(since, now); }
  catch (error) { error.code = 'MORNING_USAGE'; throw error; }
  let events = [];
  if (ledger) ({ events } = await eventsReader(ledger));
  const tasks = foldTasks(events).filter((task) => Date.parse(task.last_ts) >= sinceDate.getTime());
  const latest = new Map();
  for (const event of events) {
    if (event.state === 'failed' && (!latest.has(event.task_id) || Date.parse(event.ts) > Date.parse(latest.get(event.task_id).ts))) {
      latest.set(event.task_id, event);
    }
  }
  for (const task of tasks) task.failureSummary = latest.get(task.task_id)?.summary;
  const sevenDaysAgo = new Date(now.getTime() - 7 * 86_400_000);
  const [vaultSections, history] = await Promise.all([vaultReader(vault), historyReader(runs)]);
  let quotaData = {};
  let quotaFailed = false;
  if (quota) {
    try { quotaData = await quotaReader(); } catch { quotaFailed = true; }
  }
  const report = buildMorningReport({
    now, sinceLabel: since, tasks, proposals: vaultSections.proposals, papercuts: vaultSections.papercuts,
    lanes: summarizeLanes(history, sevenDaysAgo), quotaRequested: quota, quota: quotaData, quotaFailed,
  });
  const date = now.toLocaleDateString('sv-SE');
  const target = out ? resolve(out) : resolve('D:\\devhome\\team-reports', `sabah-${date}.md`);
  try {
    await mkdir(dirname(target), { recursive: true });
    await writeFile(target, report, 'utf8');
  } catch (error) { throw error; }
  return { out: target, report };
}
