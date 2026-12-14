import { basename } from 'node:path';
import { captureProgram } from './process.mjs';
import { defaultBeyinPath } from './brain.mjs';

const oneLine = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();

export async function recordLearningCandidate({ text, source, scope, session }, {
  exec = captureProgram, env = process.env, beyinPath, timeoutMs = 20_000,
} = {}) {
  const candidate = oneLine(text).slice(0, 400);
  if (!candidate) return { recorded: false, reason: 'metin boş' };
  if (String(env?.ZS_BRAIN ?? '').trim().toLowerCase() === 'off') return { recorded: false, reason: 'beyin kapalı' };
  const path = beyinPath || env?.BEYIN_PATH || defaultBeyinPath;
  const args = ['-3', '-I', path, 'learn', '--candidate', candidate, '--source', String(source ?? ''), '--scope', String(scope || 'global')];
  if (session) args.push('--session', String(session));
  let timer;
  try {
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(false), timeoutMs); });
    const result = await Promise.race([
      Promise.resolve().then(() => exec('py', args, { timeout: timeoutMs })).then(() => true), timeout,
    ]);
    return result ? { recorded: true } : { recorded: false, reason: 'zaman aşımı' };
  } catch (error) {
    return { recorded: false, reason: oneLine(error?.message) || 'komut başarısız' };
  } finally { clearTimeout(timer); }
}

export function learningFromEscalation(record, { title, project } = {}) {
  const attempts = Array.isArray(record?.attempts) ? record.attempts : [];
  if (!attempts.length) return null;
  const scope = typeof project === 'string' && project.trim() ? basename(project.replace(/[\\/]+$/, '')) : 'global';
  const name = oneLine(title) || 'başlıksız görev';
  if (attempts.length === 1 && attempts[0].exitCode === 0) return null;
  if (record.final?.exitCode === 0) {
    const first = attempts[0];
    const last = attempts.at(-1);
    return { text: `Görev '${name}': ${first.workerLane ?? 'bilinmeyen yazar'} (${first.risk ?? 'bilinmeyen risk'}) başarısız, ${last.workerLane ?? 'bilinmeyen yazar'} (${last.risk ?? 'bilinmeyen risk'}) geçti. Benzer işlerde ${last.risk ?? 'normal'} ile başlamayı düşün.`, scope };
  }
  const last = attempts.at(-1);
  return { text: `Görev '${name}': ${attempts.length} denemede başarısız (son yazar ${last.workerLane ?? 'bilinmeyen yazar'}, ${last.risk ?? 'bilinmeyen risk'}). Görev tanımı veya kapsamı gözden geçirilmeli.`, scope };
}

export async function listLearningCandidates({ exec = captureProgram, env = process.env, beyinPath, timeoutMs = 20_000 } = {}) {
  if (String(env?.ZS_BRAIN ?? '').trim().toLowerCase() === 'off') return [];
  const path = beyinPath || env?.BEYIN_PATH || defaultBeyinPath;
  let timer;
  try {
    const timeout = new Promise((resolve) => { timer = setTimeout(() => resolve(undefined), timeoutMs); });
    const output = await Promise.race([
      Promise.resolve().then(() => exec('py', ['-3', '-I', path, 'learn', '--list', '--all'], { timeout: timeoutMs })), timeout,
    ]);
    const parsed = JSON.parse(output);
    // avenoxbeyin lists the text in `candidate`; `text` is accepted too.
    return Array.isArray(parsed?.candidates)
      ? parsed.candidates.map((item) => ({ text: item?.candidate ?? item?.text })).filter((item) => typeof item.text === 'string' && item.text)
      : [];
  } catch { return []; }
  finally { clearTimeout(timer); }
}
