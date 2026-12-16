import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { defaultConfig, readConfig } from '../lib/config.mjs';
import { secretRedactor } from '../lib/connections.mjs';
import { runWithEscalation } from '../lib/escalate.mjs';
import { checkDetachedSource, prepareRouting, refreshLaunchQuota, resumeRun, RunConfigError, runOptions, runTask, selectTaskLanes, validateTask } from '../lib/run.mjs';

let redact = secretRedactor();

async function main() {
  const { values } = parseArgs({ options: {
    cwd: { type: 'string' }, input: { type: 'string' }, title: { type: 'string' },
    config: { type: 'string' }, 'dry-run': { type: 'boolean' }, 'quota-file': { type: 'string' },
    'worker-policy': { type: 'string' }, delivery: { type: 'string' }, worktree: { type: 'boolean' },
    'worktree-base': { type: 'string' }, 'no-pr-feedback': { type: 'boolean' }, detach: { type: 'boolean' },
    'test-command': { type: 'string' }, 'test-timeout': { type: 'string' },
    'allow-no-tests': { type: 'boolean' }, 'allow-test-edits': { type: 'boolean' }, 'allow-policy-edits': { type: 'boolean' }, 'resume-dir': { type: 'string' },
    risk: { type: 'string' }, targets: { type: 'string', multiple: true },
    'allowed-paths': { type: 'string', multiple: true },
    escalate: { type: 'boolean' },
    council: { type: 'boolean' },
    'no-council-auto': { type: 'boolean' },
    'stuck-detector': { type: 'string' },
    'check-source': { type: 'string' },
  } });
  const config = await readConfig(resolve(values.config ?? defaultConfig));
  redact = secretRedactor(process.env, config.lanes);
  if (values['check-source'] !== undefined) {
    if (!values.config || !values['check-source'].trim() || Object.keys(values).some((key) => !['config', 'check-source'].includes(key))) {
      throw new RunConfigError('--check-source yalnız --config ile birlikte kullanılabilir');
    }
    return (await checkDetachedSource(values['check-source'])).exitCode;
  }
  if (values['resume-dir'] !== undefined) {
    if (!values['resume-dir'].trim() || Object.keys(values).some((key) => !['config', 'resume-dir'].includes(key))) {
      throw new RunConfigError('--resume-dir yalnız --config ile birlikte kullanılabilir');
    }
    const result = await resumeRun(config, values['resume-dir']);
    if (result.blocked) console.error(redact(result.reason));
    return result.exitCode;
  }
  const options = runOptions(values);
  if (!values.cwd || !values.input || values.title === '') {
    throw new Error('Kullanım: node bin/zs-run.mjs --cwd <repo> --input <input.json> [--risk small|normal|critical] [--targets <yol>] [--allowed-paths <glob>] [--dry-run] [--config <path>] [--test-command <komut> [--test-timeout <sn>]]');
  }
  const task = {
    cwd: resolve(values.cwd), input: resolve(values.input), title: values.title ?? 'software-change',
    testCommand: values['test-command'], testTimeout: values['test-timeout'],
    allowNoTests: values['allow-no-tests'],
    allowTestEdits: values['allow-test-edits'],
    allowPolicyEdits: values['allow-policy-edits'],
    allowedPaths: values['allowed-paths']?.flatMap((value) => value.split(',').map((pattern) => pattern.trim())),
    risk: values.risk, targets: values.targets?.flatMap((value) => value.split(',').map((target) => target.trim())),
    ...(values.council ? { council: true } : {}),
  };
  if (values['no-council-auto']) config.councilAuto = false;
  await validateTask(task);
  const routing = await prepareRouting(config, values);
  if (!options.dryRun) await refreshLaunchQuota(config, routing);
  const result = await runWithEscalation({ config, task, options, routing, escalation: values.escalate === true || config.escalate === true,
    runTaskFn: runTask, selectFn: selectTaskLanes, refreshFn: refreshLaunchQuota, log: (line) => console.error(redact(line)) });
  if (!result.blocked) return result.exitCode;
  console.error(redact(result.reason));
  if (result.next) console.error(`Tahmini en erken açılış: ${result.next}`);
  return 3;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(redact(`zs-run: ${error.message}`));
  process.exitCode = error instanceof RunConfigError ? 2 : 1;
}
