import { once } from 'node:events';
import { mkdir, open, readFile, rename, stat, writeFile } from 'node:fs/promises';
import { constants } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { patchSoftwareChange } from '../lib/graph.mjs';
import { captureProgram, spawnProgram } from '../lib/process.mjs';
import { parseQuota, readQuota } from '../lib/quota.mjs';
import { chooseLanes } from '../lib/route.mjs';
import { buildRuntime } from '../lib/runtime.mjs';

const defaultConfig = fileURLToPath(new URL('../zs-kit.config.json', import.meta.url));
const gateCommand = ['node', fileURLToPath(new URL('./zs-test-gate.mjs', import.meta.url))];

async function createRunDir(now) {
  const stamp = now.toISOString().slice(0, 19).replace(/[-:]/g, '').replace('T', '-');
  const root = resolve('runs');
  await mkdir(root, { recursive: true });
  for (let index = 0; ; index++) {
    const path = join(root, index === 0 ? stamp : `${stamp}-${index}`);
    try {
      await mkdir(path);
      return path;
    } catch (error) {
      if (error.code !== 'EEXIST') throw error;
    }
  }
}

function writeJson(path, value) {
  return writeFile(path, `${JSON.stringify(value, null, 2)}\n`);
}

async function readConfig(path) {
  const config = JSON.parse((await readFile(path, 'utf8')).replace(/^\uFEFF/, ''));
  for (const key of ['zeroshotCmd', 'quotaCmd', 'mingitDir', 'zeroshotConfigDir', 'zeroshotStateDir']) {
    if (typeof config[key] !== 'string' || !config[key].trim()) throw new Error(`Config alanı gerekli: ${key}`);
    config[key] = resolve(dirname(path), config[key]);
  }
  if (!Array.isArray(config.lanes) || config.lanes.some((lane) =>
    !lane || ['id', 'harness', 'provider', 'model', 'family', 'quotaRow'].some((key) =>
      typeof lane[key] !== 'string' || !lane[key].trim()) ||
    typeof lane.enabled !== 'boolean' || !Array.isArray(lane.roles) ||
    lane.roles.some((role) => role !== 'worker' && role !== 'reviewer'))) {
    throw new Error('Config lanes alanı geçersiz');
  }
  if (config.postmortem !== undefined && typeof config.postmortem !== 'boolean') {
    throw new Error('Config postmortem alanı boolean olmalı');
  }
  if (config.quotaTimeoutMs !== undefined && (!Number.isInteger(config.quotaTimeoutMs) ||
      config.quotaTimeoutMs < 1 || config.quotaTimeoutMs > 2_147_483_647)) {
    throw new Error('Config quotaTimeoutMs alanı geçersiz');
  }
  return config;
}

function zeroshotEnv(config) {
  const env = { ...process.env };
  const pathKey = Object.keys(env).find((key) => process.platform === 'win32' ? key.toUpperCase() === 'PATH' : key === 'PATH') ?? 'PATH';
  env[pathKey] = [config.mingitDir, env[pathKey]].filter(Boolean).join(delimiter);
  env.ZEROSHOT_CONFIG_DIR = config.zeroshotConfigDir;
  env.ZEROSHOT_STATE_DIR = config.zeroshotStateDir;
  return env;
}

async function followRun(program, args, env, logPath) {
  const log = await open(logPath, 'wx');
  let terminalResult = null;
  let tokenUsage = null;
  let child;
  try {
    child = spawnProgram(program, args, { env, stdio: ['inherit', 'pipe', 'inherit'] });
    const closed = once(child, 'close');
    const copyOutput = async () => {
      const lines = createInterface({ input: child.stdout, crlfDelay: Infinity });
      for await (const line of lines) {
        const record = `${line}\n`;
        await log.writeFile(record);
        if (!process.stdout.write(record)) await once(process.stdout, 'drain');
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (!event || typeof event !== 'object') continue;
        // Run events may carry a status snapshot or the terminal fields directly.
        for (const snapshot of [event, event.data, event.run, event.status, event.data?.status, event.run?.status]) {
          if (!snapshot || typeof snapshot !== 'object') continue;
          if (snapshot.terminalResult != null) terminalResult = snapshot.terminalResult;
          if (snapshot.tokenUsage != null) tokenUsage = snapshot.tokenUsage;
        }
        if ([event.event, event.type, event.kind].includes('terminalResult')) {
          terminalResult = event.terminalResult ?? event.result ?? event.data ?? terminalResult;
        }
      }
    };
    const [[code, signal]] = await Promise.all([closed, copyOutput()]);
    return {
      exitCode: code ?? (signal ? 128 + (constants.signals[signal] ?? 0) : 1),
      terminalResult,
      tokenUsage: terminalResult?.tokenUsage ?? tokenUsage,
    };
  } catch (error) {
    child?.stdout.destroy();
    throw error;
  } finally {
    await log.close();
  }
}

async function main() {
  const { values } = parseArgs({ options: {
    cwd: { type: 'string' }, input: { type: 'string' }, title: { type: 'string' },
    'dry-run': { type: 'boolean' }, config: { type: 'string' },
  } });
  if (!values.cwd || !values.input || values.title === '') {
    throw new Error('Kullanım: node bin/zs-run.mjs --cwd <repo> --input <input.json> [--title <t>] [--dry-run] [--config <path>]');
  }
  const config = await readConfig(resolve(values.config ?? defaultConfig));
  const cwd = resolve(values.cwd);
  const input = resolve(values.input);
  if (!(await stat(cwd)).isDirectory() || !(await stat(input)).isFile()) {
    throw new Error('--cwd bir klasör ve --input bir dosya olmalı');
  }

  let quota;
  try {
    quota = await readQuota({ quotaCmd: config.quotaCmd, timeoutMs: config.quotaTimeoutMs });
  } catch (error) {
    console.error(`Kota ölçümü başarısız: ${error.message}`);
    quota = parseQuota('');
  }
  const now = new Date();
  const selection = chooseLanes({ lanes: config.lanes, quota, now });
  if (selection.blocked) {
    console.error(selection.reason);
    return 3;
  }

  const env = zeroshotEnv(config);
  const template = await captureProgram(config.zeroshotCmd, ['template', 'show', 'software-change', '--delivery', 'none', '--json'], { env });
  const graph = patchSoftwareChange(JSON.parse(template), { gateCommand });
  const runtime = buildRuntime(selection, { gateCommand, postmortem: config.postmortem });
  const runDir = await createRunDir(now);
  const paths = { graph: join(runDir, 'graph.json'), runtime: join(runDir, 'runtime.json'), decision: join(runDir, 'decision.json') };
  const decision = { collectedAt: now.toISOString(), quota, selection };
  await Promise.all([writeJson(paths.graph, graph), writeJson(paths.runtime, runtime), writeJson(paths.decision, decision)]);
  console.error(`${selection.reason}\n${runDir}`);
  if (values['dry-run']) return 0;

  const args = ['--title', values.title ?? 'software-change', '--graph', paths.graph,
    '--runtime-config', paths.runtime, '--input', input, '--cwd', cwd];
  const result = await followRun(config.zeroshotCmd, ['run', ...args], env, join(runDir, 'run.jsonl'));
  const pendingDecision = `${paths.decision}.tmp`;
  await writeJson(pendingDecision, { ...decision, ...result });
  await rename(pendingDecision, paths.decision);
  return result.exitCode;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(`zs-run: ${error.message}`);
  process.exitCode = 1;
}
