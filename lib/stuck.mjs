import { createHash } from 'node:crypto';

export const TURN_LIMITS = Object.freeze({ small: 3, normal: 5, critical: 8 });

const POLICY_PATTERNS = Object.freeze([
  'mevcut test satırları değişti veya silindi',
  'test giriş noktası değişti',
  'kaynak depo kirlendi',
  'no test command configured',
]);

const PROJECT_DIR_RE = /.*\/((?:test|tests|lib|bin|src|fixtures)\/.+)$/i;
const FILE_EXT_RE = /[^/]+\.[a-z0-9]{1,8}$/i;

function stripPathPrefix(rawPath) {
  const trailMatch = rawPath.match(/([.,;:)>\]]+)$/);
  const trail = trailMatch ? trailMatch[1] : '';
  const core = trail ? rawPath.slice(0, -trail.length) : rawPath;
  const withoutLineCol = core.replace(/:\d+(?::\d+)?$/, '');
  const normalized = withoutLineCol.replace(/\\/g, '/');
  const projectMatch = normalized.match(PROJECT_DIR_RE);
  if (projectMatch) return projectMatch[1] + trail;
  const base = normalized.split('/').pop() ?? '';
  if (FILE_EXT_RE.test(base)) return base + trail;
  return trail;
}

export function normalizeDiagnostic(text) {
  let s = String(text ?? '');
  s = s.replace(/\b\d{4}-\d{2}-\d{2}[T ]\d{2}:\d{2}:\d{2}(?:\.\d+)?(?:Z|[+-]\d{2}:?\d{2})?\b/g, ' ');
  s = s.replace(/\(\s*\d+(?:\.\d+)?\s*(?:ns|us|µs|ms|s|m|h)\s*\)/gi, ' ');
  s = s.replace(/\b\d+(?:\.\d+)?\s*(?:ns|us|µs|ms|s)\b/gi, ' ');
  s = s.replace(/\bpid\s*[:=]?\s*\d+\b/gi, ' ');
  s = s.replace(/(?:file:\/\/\/)?[A-Za-z]:[\\/][^\s'"`<>()]+/g, stripPathPrefix);
  s = s.replace(/(?:file:\/\/)?\/(?:tmp|var\/tmp|var\/folders|private\/tmp|home|Users|workspace|worktrees?|runs?|mnt)(?:\/[^\s'"`<>()]+)*/g, stripPathPrefix);
  s = s.replace(/(?<=[\w.-]):\d+(?::\d+)?\b/g, '');
  s = s.replace(/\b(?:0x)?(?=[0-9a-f]{7,}\b)(?=[0-9a-f]*\d)[0-9a-f]+\b/gi, ' ');
  s = s.replace(/\b\d{6,}\b/g, ' ');
  s = s.replace(/\(\s*\)/g, ' ');
  return s.replace(/\s+/g, ' ').trim();
}

export function fingerprint(text) {
  return createHash('sha256').update(normalizeDiagnostic(text)).digest('hex').slice(0, 16);
}

export function classifyDiagnostic(text) {
  const lower = String(text ?? '').toLowerCase();
  return POLICY_PATTERNS.some((pattern) => lower.includes(pattern)) ? 'policy' : 'error';
}

export function parseLogDiagnostics(ndjsonText) {
  if (typeof ndjsonText !== 'string' || !ndjsonText) return [];
  const diagnostics = [];
  for (const line of ndjsonText.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let outer;
    try {
      outer = JSON.parse(trimmed);
    } catch {
      continue;
    }
    const rawMessage = outer?.record?.message;
    if (typeof rawMessage !== 'string' || !rawMessage.trimStart().startsWith('{')) continue;
    let inner;
    try {
      inner = JSON.parse(rawMessage);
    } catch {
      continue;
    }
    const text = inner?.diagnostic?.message;
    if (typeof text !== 'string' || !text) continue;
    diagnostics.push({
      turn: diagnostics.length + 1,
      cursor: typeof outer.cursor === 'string' ? outer.cursor : null,
      text,
    });
  }
  return diagnostics;
}

export function evaluateStuck(diagnostics, { risk = 'normal', maxIterations } = {}) {
  if (!Array.isArray(diagnostics) || diagnostics.length === 0) return null;
  const limit = maxIterations ?? TURN_LIMITS[risk] ?? TURN_LIMITS.normal;
  let lastFp = null;
  let streak = 0;

  for (let i = 0; i < diagnostics.length; i++) {
    const diag = diagnostics[i];
    if (!diag || typeof diag.text !== 'string') continue;
    const turn = diag.turn ?? (i + 1);
    const fp = fingerprint(diag.text);
    const cls = classifyDiagnostic(diag.text);

    if (fp === lastFp) {
      streak += 1;
    } else {
      lastFp = fp;
      streak = 1;
    }

    if (turn >= limit) continue;

    if (cls === 'policy' && streak >= 2) {
      return {
        class: 'policy_conflict',
        turn,
        fingerprint: fp,
        action: 'stop_and_notify_lead',
        wouldStop: true,
        wastedTurns: diagnostics.length - (i + 1),
      };
    }

    if (cls === 'error' && streak >= 3 && (risk === 'normal' || risk === 'critical')) {
      return {
        class: 'stalled_same_error',
        turn,
        fingerprint: fp,
        action: risk === 'normal' ? 'escalate_once' : 'stop_and_notify_lead',
        wouldStop: true,
        wastedTurns: diagnostics.length - (i + 1),
      };
    }
  }

  return null;
}
