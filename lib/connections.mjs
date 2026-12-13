import { captureProgram } from './process.mjs';

function namedEnvironment(env) {
  if (process.platform !== 'win32') return env;
  return Object.fromEntries(Object.entries(env).map(([name, value]) => [name.toUpperCase(), value]));
}

export function secretRedactor(env = process.env, lanes = []) {
  const fields = new Set(['OPENROUTER_API_KEY', ...lanes.flatMap((lane) => Object.values(lane.connections ?? {}).flat())]);
  const environment = namedEnvironment(env);
  const secrets = [...fields].map((field) => environment[process.platform === 'win32' ? field.toUpperCase() : field])
    .filter((value) => typeof value === 'string' && value.trim());
  const patterns = [...new Set(secrets.flatMap((value) => [value, JSON.stringify(value).slice(1, -1)]))]
    .sort((a, b) => b.length - a.length);
  if (patterns.length === 0) return (text) => text;
  const pattern = new RegExp(patterns.map((value) => RegExp.escape(value)).join('|'), 'g');
  return (text) => text.replace(pattern, '[REDACTED]');
}

const credentialName = /KEY|TOKEN|SECRET|PASSWORD|PASSWD|CREDENTIAL/i;
const secretPatterns = [
  /\bsk-[A-Za-z0-9_-]+/g,
  /\bghp_[A-Za-z0-9]+/g,
  /\bgithub_pat_[A-Za-z0-9_]+/g,
  /\bAKIA[0-9A-Z]+/g,
  /\bBearer\s+[A-Za-z0-9._~+/=-]+/g,
  /-----BEGIN[\s\S]*?(?:-----END[^\n]*?-----|$)/g,
];

export function redactSecretPatterns(text) {
  return secretPatterns.reduce((value, pattern) => value.replace(pattern, '[REDACTED]'), text);
}

// Masks a diagnostic before it reaches graph state: known connection values, credential-named
// environment values (8+ characters) and well-known token shapes.
export function redactDiagnostic(text, env = process.env, lanes = []) {
  const sensitive = Object.keys(env).filter((name) =>
    credentialName.test(name) && typeof env[name] === 'string' && env[name].trim().length >= 8);
  const redact = secretRedactor(env, [...lanes, { connections: { environment: sensitive } }]);
  return redactSecretPatterns(redact(text));
}

export function connectionFields(text) {
  const payload = JSON.parse(text);
  const rows = Array.isArray(payload) ? payload : payload?.connections;
  const fields = new Map();
  if (!Array.isArray(rows)) return fields;
  for (const row of rows) {
    if (typeof row?.key !== 'string') continue;
    const names = row.fields ?? row.fieldNames;
    if (Array.isArray(names) && names.every((name) => typeof name === 'string')) {
      fields.set(row.key, new Set(names));
    }
  }
  return fields;
}

export async function readyPaygLanes(lanes, { env, zeroshotCmd, capture = captureProgram }) {
  const environment = namedEnvironment(env);
  const pending = lanes.filter((lane) => lane.enabled && lane.billing === 'payg');
  const ready = new Set();
  let stored;
  for (const lane of pending) {
    const missing = Object.entries(lane.connections).map(([key, fields]) => [key, fields.filter((field) =>
      !environment[process.platform === 'win32' ? field.toUpperCase() : field]?.trim())]);
    if (missing.some(([, fields]) => fields.length > 0) && stored === undefined) {
      try {
        stored = connectionFields(await capture(zeroshotCmd, ['connection', 'list'], { env, timeout: 10_000 }));
      } catch {
        stored = new Map();
      }
    }
    if (missing.every(([key, fields]) => fields.every((field) => stored?.get(key)?.has(field)))) ready.add(lane.id);
  }
  return ready;
}
