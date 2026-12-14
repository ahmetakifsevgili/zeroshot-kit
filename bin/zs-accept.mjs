import { resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { acceptOptions, AcceptUsageError, runAcceptance } from '../lib/accept.mjs';
import { defaultConfig, readConfig } from '../lib/config.mjs';
import { secretRedactor } from '../lib/connections.mjs';
import { RunConfigError } from '../lib/run.mjs';

let redact = secretRedactor();

async function main() {
  const { values } = parseArgs({
    options: {
      config: { type: 'string' },
      'dry-run': { type: 'boolean' },
      keep: { type: 'boolean' },
      'quota-file': { type: 'string' },
      'worker-policy': { type: 'string' },
    },
  });
  const options = acceptOptions(values);
  let config;
  try {
    config = await readConfig(resolve(values.config ?? defaultConfig));
  } catch (error) {
    throw new AcceptUsageError(error.message, { cause: error });
  }
  redact = secretRedactor(process.env, config.lanes);
  const { report, reportDir, exitCode } = await runAcceptance(config, options);
  console.log(redact(`Kabul testi sonucu: ${report.verdict}`));
  console.log(redact(`Rapor: ${reportDir}`));
  return exitCode;
}

try {
  process.exitCode = await main();
} catch (error) {
  console.error(redact(`zs-accept: ${error.message}`));
  const isUsageError = error instanceof AcceptUsageError
    || error instanceof RunConfigError
    || String(error?.code ?? '').startsWith('ERR_PARSE_ARGS_');
  process.exitCode = isUsageError ? 2 : 1;
}
