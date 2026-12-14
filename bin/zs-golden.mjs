import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { AcceptUsageError } from '../lib/accept.mjs';
import { defaultConfig, readConfig } from '../lib/config.mjs';
import { secretRedactor } from '../lib/connections.mjs';
import { goldenOptions, GoldenUsageError, runGolden } from '../lib/golden.mjs';
import { RunConfigError } from '../lib/run.mjs';

let redact = secretRedactor();

async function main() {
  const { values } = parseArgs({
    options: {
      ids: { type: 'string' },
      repeat: { type: 'string' },
      risk: { type: 'string' },
      'dry-run': { type: 'boolean' },
      keep: { type: 'boolean' },
      config: { type: 'string' },
      'quota-file': { type: 'string' },
      'worker-policy': { type: 'string' },
    },
  });
  const options = goldenOptions(values);
  let config;
  try {
    config = await readConfig(resolve(values.config ?? defaultConfig));
  } catch (error) {
    throw new GoldenUsageError(error.message, { cause: error });
  }
  redact = secretRedactor(process.env, config.lanes);
  const { report, reportDir, exitCode } = await runGolden(config, options);
  console.log(redact(`Altın görev seti sonucu: ${report.verdict}`));
  console.log(redact(`Rapor: ${reportDir}`));
  return exitCode;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(redact(`zs-golden: ${error.message}`));
  const isUsageError = error instanceof GoldenUsageError
    || error instanceof AcceptUsageError
    || error instanceof RunConfigError
    || String(error?.code ?? '').startsWith('ERR_PARSE_ARGS_');
  process.exitCode = isUsageError ? 2 : 1;
}
