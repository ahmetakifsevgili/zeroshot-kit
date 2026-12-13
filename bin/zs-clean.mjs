import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { cleanOptions, cleanWorktrees, formatCleanReport } from '../lib/clean.mjs';
import { defaultConfig, readConfig } from '../lib/config.mjs';
import { secretRedactor } from '../lib/connections.mjs';

let redact = secretRedactor();

async function main() {
  const { values } = parseArgs({ options: {
    apply: { type: 'boolean' },
    'older-than': { type: 'string' },
    'force-dirty': { type: 'boolean' },
    config: { type: 'string' },
    'worktrees-dir': { type: 'string' },
    'runs-dir': { type: 'string' },
    json: { type: 'boolean' },
    log: { type: 'boolean' },
  } });
  const options = cleanOptions(values);
  const config = await readConfig(resolve(values.config ?? defaultConfig));
  redact = secretRedactor(process.env, config.lanes);
  const { report, logPath, exitCode } = await cleanWorktrees(config, {
    ...options,
    ...(values['worktrees-dir'] ? { worktreesDir: resolve(values['worktrees-dir']) } : {}),
    ...(values['runs-dir'] ? { runsRoot: resolve(values['runs-dir']) } : {}),
  });
  if (options.json) {
    console.log(redact(JSON.stringify({ ...report, logPath }, null, 2)));
  } else {
    console.log(redact(formatCleanReport(report, logPath)));
  }
  return exitCode;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(redact(`zs-clean: ${error.message}`));
  process.exitCode = 1;
}
