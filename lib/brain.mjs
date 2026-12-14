import { captureProgram } from './process.mjs';

export const defaultBeyinPath = 'D:\\devhome\\AgentHub\\beyin.py';
export const brainHeader = '## Ortak beyinden ilgili notlar (otomatik, dogrulanmamis olabilir)';
export const brainBlockLimit = 1200;

const none = Object.freeze({ block: '', records: 0, chars: 0 });

function oneLine(value) {
  return String(value).replace(/\s+/g, ' ').trim();
}

function parseRecords(text) {
  let data;
  try {
    data = JSON.parse(text);
  } catch {
    return [];
  }
  if (!data || typeof data !== 'object' || data.abstained === true || !Array.isArray(data.records)) return [];
  return data.records.flatMap((record) => {
    if (!record || typeof record !== 'object') return [];
    const fields = ['title', 'source', 'text'].map((key) => (typeof record[key] === 'string' ? oneLine(record[key]) : ''));
    if (fields.some((value) => !value)) return [];
    const status = typeof record.status === 'string' ? oneLine(record.status) : '';
    const [title, source, body] = fields;
    return [{ title, source, text: body, ...(status ? { status } : {}) }];
  });
}

// Builds the block from records; whole lines are kept, the last one is cut to fit the cap.
export function buildBrainBlock(records) {
  if (!records.length) return none;
  let block = brainHeader;
  let count = 0;
  for (const { title, source, text, status } of records) {
    const line = `- ${title} (${source})${status ? ` durum: ${status}` : ''}: ${text}`;
    const room = brainBlockLimit - block.length - 1;
    if (room < 20) break;
    block += `\n${line.length <= room ? line : `${line.slice(0, room - 1)}…`}`;
    count++;
  }
  return count ? { block, records: count, chars: block.length } : none;
}

// Never throws and never waits longer than timeoutMs: every failure yields an empty block.
export async function getBrainContext(query, {
  exec = captureProgram, env = process.env, beyinPath, timeoutMs = 20_000,
} = {}) {
  if (String(env?.ZS_BRAIN ?? '').trim().toLowerCase() === 'off') return none;
  if (typeof query !== 'string' || !query.trim()) return none;
  const path = beyinPath || env?.BEYIN_PATH || defaultBeyinPath;
  const args = ['-3', '-I', path, 'context', query, '--list', '--limit', '5', '--no-sync',
    '--budget-chars', '1000', '--compact-json'];
  let timer;
  const timedOut = new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); });
  try {
    const output = await Promise.race([
      Promise.resolve().then(() => exec('py', args, { timeout: timeoutMs })),
      timedOut,
    ]);
    if (typeof output !== 'string') return none;
    return buildBrainBlock(parseRecords(output));
  } catch {
    return none;
  } finally {
    clearTimeout(timer);
  }
}
