import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { defaultConfig, readConfig } from '../lib/config.mjs';
import { secretRedactor } from '../lib/connections.mjs';
import { prepareRouting, runOptions, runTask, selectTaskLanes, validateTask } from '../lib/run.mjs';

let redact = secretRedactor();

async function main() {
  const { values } = parseArgs({ options: {
    cwd: { type: 'string' }, input: { type: 'string' }, title: { type: 'string' },
    config: { type: 'string' }, 'dry-run': { type: 'boolean' }, 'quota-file': { type: 'string' },
    'worker-policy': { type: 'string' }, delivery: { type: 'string' }, worktree: { type: 'boolean' },
    'worktree-base': { type: 'string' }, 'no-pr-feedback': { type: 'boolean' }, detach: { type: 'boolean' },
    'test-command': { type: 'string' }, 'test-timeout': { type: 'string' },
    risk: { type: 'string' }, targets: { type: 'string', multiple: true },
  } });
  const options = runOptions(values);
  if (!values.cwd || !values.input || values.title === '') {
    throw new Error('Kullanım: node bin/zs-run.mjs --cwd <repo> --input <input.json> [--risk small|normal|critical] [--targets <yol>] [--dry-run] [--config <path>] [--test-command <komut> [--test-timeout <sn>]]');
  }
  const config = await readConfig(resolve(values.config ?? defaultConfig));
  redact = secretRedactor(process.env, config.lanes);
  const task = {
    cwd: resolve(values.cwd), input: resolve(values.input), title: values.title ?? 'software-change',
    testCommand: values['test-command'], testTimeout: values['test-timeout'],
    risk: values.risk, targets: values.targets?.flatMap((value) => value.split(',').map((target) => target.trim())),
  };
  await validateTask(task);
  const routing = await prepareRouting(config, values);
  const selection = selectTaskLanes(config, task, routing);
  const result = selection.blocked ? selection : await runTask(config, task, options, routing, selection);
  if (!result.blocked) return result.exitCode;
  console.error(redact(result.reason));
  if (result.next) console.error(`Tahmini en erken açılış: ${result.next}`);
  return 3;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(redact(`zs-run: ${error.message}`));
  process.exitCode = 1;
}
