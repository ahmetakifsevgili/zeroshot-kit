import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';

export const SESSION_ID_RE = /^[0-9a-f-]{36}$/i;
export const ORCA_AGENT_ID_RE = /^[a-z][a-z0-9._-]{0,63}$/;
export const VALID_SURFACES = new Set(['chat', 'terminal']);
export const MAX_TEXT_LENGTH = 8000;
export const DEFAULT_TIMEOUT_MS = 15_000;

const FORBIDDEN_FLAG_RE = /--yolo|--dangerously|bypass|skip-permissions|approval_policy|--full-auto/i;

function readEnvVar(env, name, platform = process.platform) {
  if (!env || typeof env !== 'object') return undefined;
  if (env[name] !== undefined) return env[name];
  if (platform === 'win32') {
    const upper = name.toUpperCase();
    for (const [key, value] of Object.entries(env)) {
      if (key.toUpperCase() === upper) return value;
    }
  }
  return undefined;
}

function hasForbiddenFlag(value) {
  return typeof value === 'string' && FORBIDDEN_FLAG_RE.test(value);
}

function isFreeTextArgIndex(args, index) {
  // `agent send orca_session_id:<id> <text>` -> index 3 is free-text message body
  if (args[0] === 'agent' && args[1] === 'send' && index === 3) {
    return true;
  }
  // `agent launch ... --prompt <text>` -> value right after `--prompt` is free-text prompt
  if (args[0] === 'agent' && args[1] === 'launch' && index > 0 && args[index - 1] === '--prompt') {
    return true;
  }
  return false;
}

export function orcaBin(env = process.env, platform = process.platform) {
  const raw = readEnvVar(env, 'ORCA_BIN', platform);
  if (typeof raw === 'string') {
    const trimmed = raw.trim();
    if (trimmed.toLowerCase() === 'off') return null;
    if (trimmed.length > 0) return trimmed;
  }
  if (platform === 'win32') {
    const localAppData = readEnvVar(env, 'LOCALAPPDATA', platform);
    if (typeof localAppData !== 'string' || !localAppData.trim()) return null;
    return join(localAppData.trim(), 'Programs', 'orca', 'resources', 'bin', 'orca.exe');
  }
  return 'orca';
}

function defaultExec(file, args, options) {
  return new Promise((resolvePromise) => {
    execFile(
      file,
      args,
      {
        timeout: options.timeout,
        windowsHide: true,
        shell: false,
        maxBuffer: 10 * 1024 * 1024,
        encoding: 'utf8',
      },
      (error, stdout, stderr) => {
        if (error) {
          const code = typeof error.code === 'number'
            ? error.code
            : (error.killed ? 'TIMEOUT' : (error.code ?? 1));
          resolvePromise({
            stdout: stdout ?? '',
            stderr: stderr ?? '',
            code,
          });
          return;
        }
        resolvePromise({
          stdout: stdout ?? '',
          stderr: stderr ?? '',
          code: 0,
        });
      },
    );
  });
}

export async function runOrca(args, { env = process.env, exec = defaultExec, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  if (!Array.isArray(args) || !args.every((a) => typeof a === 'string')) {
    return { ok: false, code: 'VALIDATION', error: 'Orca argümanları metin dizisi olmalıdır.' };
  }

  for (let i = 0; i < args.length; i += 1) {
    if (!isFreeTextArgIndex(args, i) && hasForbiddenFlag(args[i])) {
      return {
        ok: false,
        code: 'VALIDATION',
        error: `İzin atlama bayrağı yasaktır: ${args[i]}`,
      };
    }
  }

  const bin = orcaBin(env);
  if (!bin) {
    return { ok: false, code: 'DISABLED', error: 'Orca köprüsü kapalı.' };
  }

  const fullArgs = [...args, '--json'];

  let out;
  try {
    out = await exec(bin, fullArgs, {
      timeout: timeoutMs,
      windowsHide: true,
      shell: false,
    });
  } catch {
    return { ok: false, code: 'UNAVAILABLE', error: 'Orca çalışmıyor veya ulaşılamıyor.' };
  }

  if (!out || typeof out !== 'object') {
    return { ok: false, code: 'UNAVAILABLE', error: 'Orca çalışmıyor veya ulaşılamıyor.' };
  }

  const stdout = typeof out.stdout === 'string' ? out.stdout : '';
  const code = out.code;

  let parsed = null;
  if (stdout.trim()) {
    try {
      parsed = JSON.parse(stdout);
    } catch {
      parsed = null;
    }
  }

  if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
    if (parsed.ok === false) {
      const orcaCode = typeof parsed.error?.code === 'string' && parsed.error.code
        ? parsed.error.code
        : 'unknown';
      const orcaMessage = typeof parsed.error?.message === 'string' && parsed.error.message
        ? parsed.error.message
        : 'Bilinmeyen Orca hatası';
      return {
        ok: false,
        code: 'ORCA_ERROR',
        orcaCode,
        orcaMessage,
        error: `Orca hatası (${orcaCode}): ${orcaMessage}`,
      };
    }
    if (parsed.ok === true && code === 0) {
      return { ok: true, result: parsed.result };
    }
  }

  return { ok: false, code: 'UNAVAILABLE', error: 'Orca çalışmıyor veya ulaşılamıyor.' };
}

function validateSessionId(sessionId) {
  if (typeof sessionId !== 'string' || !SESSION_ID_RE.test(sessionId)) {
    return { ok: false, code: 'VALIDATION', error: `Geçersiz oturum kimliği: ${sessionId}` };
  }
  return null;
}

function validateText(value, label) {
  if (typeof value !== 'string') {
    return { ok: false, code: 'VALIDATION', error: `${label} metin olmalıdır.` };
  }
  if (value.trim().length < 1) {
    return { ok: false, code: 'VALIDATION', error: `${label} boş olamaz.` };
  }
  if (value.length > MAX_TEXT_LENGTH) {
    return {
      ok: false,
      code: 'VALIDATION',
      error: `${label} en fazla ${MAX_TEXT_LENGTH} karakter olabilir (verilen: ${value.length}).`,
    };
  }
  return null;
}

export async function listAgents(opts = {}) {
  const res = await runOrca(['agent', 'list'], opts);
  if (!res.ok) return res;
  const agents = Array.isArray(res.result?.agents) ? res.result.agents : [];
  return { ok: true, result: res.result, agents };
}

export async function readAgent(sessionId, { limit } = {}, opts = {}) {
  const idErr = validateSessionId(sessionId);
  if (idErr) return idErr;

  const args = ['agent', 'read', `orca_session_id:${sessionId}`];
  if (limit !== undefined) {
    if (!Number.isInteger(limit) || limit < 1) {
      return { ok: false, code: 'VALIDATION', error: `Geçersiz --limit değeri: ${limit}` };
    }
    args.push('--limit', String(limit));
  }
  return runOrca(args, opts);
}

export async function sendToAgent(sessionId, text, opts = {}) {
  const idErr = validateSessionId(sessionId);
  if (idErr) return idErr;

  const textErr = validateText(text, 'Mesaj metni');
  if (textErr) return textErr;

  return runOrca(['agent', 'send', `orca_session_id:${sessionId}`, text], opts);
}

export async function launchAgent({ agent, prompt, worktree, model, effort, surface } = {}, opts = {}) {
  if (hasForbiddenFlag(agent)) {
    return { ok: false, code: 'VALIDATION', error: `İzin atlama bayrağı yasaktır: ${agent}` };
  }
  if (typeof agent !== 'string' || !ORCA_AGENT_ID_RE.test(agent)) {
    return { ok: false, code: 'VALIDATION', error: `Geçersiz ajan kimliği: ${agent}` };
  }

  if (surface !== undefined) {
    if (hasForbiddenFlag(surface)) {
      return { ok: false, code: 'VALIDATION', error: `İzin atlama bayrağı yasaktır: ${surface}` };
    }
    if (typeof surface !== 'string' || !VALID_SURFACES.has(surface)) {
      return { ok: false, code: 'VALIDATION', error: `Geçersiz --surface değeri: ${surface} (yalnızca chat veya terminal)` };
    }
  }

  if (model !== undefined) {
    if (typeof model !== 'string' || !model.trim()) {
      return { ok: false, code: 'VALIDATION', error: 'Geçersiz --model değeri.' };
    }
    if (hasForbiddenFlag(model)) {
      return { ok: false, code: 'VALIDATION', error: `İzin atlama bayrağı yasaktır: ${model}` };
    }
  }

  if (effort !== undefined) {
    if (typeof effort !== 'string' || !effort.trim()) {
      return { ok: false, code: 'VALIDATION', error: 'Geçersiz --effort değeri.' };
    }
    if (hasForbiddenFlag(effort)) {
      return { ok: false, code: 'VALIDATION', error: `İzin atlama bayrağı yasaktır: ${effort}` };
    }
    if (model === undefined) {
      return { ok: false, code: 'VALIDATION', error: '--effort kullanmak için --model gereklidir.' };
    }
  }

  if (worktree !== undefined) {
    if (typeof worktree !== 'string' || !worktree.trim()) {
      return { ok: false, code: 'VALIDATION', error: 'Geçersiz --worktree değeri.' };
    }
    if (hasForbiddenFlag(worktree)) {
      return { ok: false, code: 'VALIDATION', error: `İzin atlama bayrağı yasaktır: ${worktree}` };
    }
  }

  if (prompt !== undefined) {
    const promptErr = validateText(prompt, 'Prompt');
    if (promptErr) return promptErr;
  }

  const args = ['agent', 'launch', '--agent', agent];
  if (worktree !== undefined) {
    const rawDir = worktree.startsWith('path:') ? worktree.slice(5) : worktree;
    if (!rawDir.trim()) {
      return { ok: false, code: 'VALIDATION', error: 'Geçersiz --worktree değeri.' };
    }
    args.push('--worktree', `path:${resolve(rawDir)}`);
  }
  if (prompt !== undefined) {
    args.push('--prompt', prompt);
  }
  if (model !== undefined) {
    args.push('--model', model.trim());
  }
  if (effort !== undefined) {
    args.push('--effort', effort.trim());
  }
  if (surface !== undefined) {
    args.push('--surface', surface);
  }

  return runOrca(args, opts);
}

export function summarizeAgents(agents) {
  const list = Array.isArray(agents) ? agents : [];
  const byAgent = {};
  let blocked = 0;
  let working = 0;

  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    if (item.state === 'blocked') blocked += 1;
    if (item.state === 'working') working += 1;
    const key = typeof item.agent === 'string' && item.agent ? item.agent : 'unknown';
    byAgent[key] = (byAgent[key] ?? 0) + 1;
  }

  return {
    total: list.length,
    blocked,
    working,
    byAgent,
  };
}
