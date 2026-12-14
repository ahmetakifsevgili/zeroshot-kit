import { dirname, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { runBatch } from '../lib/batch.mjs';
import { defaultConfig, readConfig, readJson } from '../lib/config.mjs';
import { secretRedactor } from '../lib/connections.mjs';
import { prepareRouting, RunConfigError, validateTask } from '../lib/run.mjs';

let redact = secretRedactor();

async function main() {
  const { values } = parseArgs({ options: {
    tasks: { type: 'string' }, config: { type: 'string' }, 'worker-policy': { type: 'string' },
  } });
  if (!values.tasks) throw new Error('Kullanım: node bin/zs-batch.mjs --tasks <tasks.json> [--config <path>]');
  const config = await readConfig(resolve(values.config ?? defaultConfig));
  redact = secretRedactor(process.env, config.lanes);
  const taskFile = resolve(values.tasks);
  const rawTasks = await readJson(taskFile);
  if (!Array.isArray(rawTasks) || rawTasks.length === 0) throw new Error('--tasks boş olmayan bir JSON dizisi olmalı');
  const tasks = [];
  for (const [index, raw] of rawTasks.entries()) {
    try {
      const task = {
        title: raw?.title,
        input: typeof raw?.input === 'string' && raw.input.trim() ? resolve(dirname(taskFile), raw.input) : null,
        cwd: typeof raw?.cwd === 'string' && raw.cwd.trim() ? resolve(dirname(taskFile), raw.cwd) : null,
        testCommand: raw?.testCommand,
        testTimeout: raw?.testTimeout,
        allowNoTests: raw?.allowNoTests,
        allowTestEdits: raw?.allowTestEdits,
        allowedPaths: raw?.allowedPaths,
        risk: raw?.risk,
        targets: raw?.targets,
      };
      await validateTask(task);
      tasks.push(task);
    } catch (error) {
      const ErrorType = error instanceof RunConfigError ? RunConfigError : Error;
      throw new ErrorType(`--tasks sıra ${index + 1}: ${error.message}`, { cause: error });
    }
  }
  const routing = await prepareRouting(config, values);
  const result = await runBatch(config, tasks, routing);
  return result.exitCode;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(redact(`zs-batch: ${error.message}`));
  process.exitCode = error instanceof RunConfigError ? 2 : 1;
}
