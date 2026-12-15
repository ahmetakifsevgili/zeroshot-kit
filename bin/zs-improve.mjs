import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { defaultConfig, readConfig } from '../lib/config.mjs';
import { secretRedactor } from '../lib/connections.mjs';
import { improveOptions, ImproveUsageError, runImprove } from '../lib/improve.mjs';
import { RunConfigError } from '../lib/run.mjs';

let redact = secretRedactor();

export async function main(args = process.argv.slice(2), deps = {}) {
  const readConfigFn = deps.readConfig ?? readConfig;
  const runImproveFn = deps.runImprove ?? runImprove;

  const { values } = parseArgs({
    args,
    options: {
      proposal: { type: 'string' },
      target: { type: 'string' },
      golden: { type: 'string' },
      'golden-repeat': { type: 'string' },
      'dry-run': { type: 'boolean' },
      keep: { type: 'boolean' },
      config: { type: 'string' },
    },
  });

  const options = improveOptions(values);
  let config;
  try {
    config = await readConfigFn(resolve(values.config ?? defaultConfig));
  } catch (error) {
    throw new ImproveUsageError(error.message, { cause: error });
  }
  redact = secretRedactor(process.env, config.lanes);

  const result = await runImproveFn(config, options);
  if (options.dryRun && result.plan) {
    console.log(redact(JSON.stringify(result.plan, null, 2)));
    return result.exitCode;
  }

  if (!result.report) {
    console.error(redact(result.reason ?? 'Kendini geliştirme erken sonlandı'));
    return result.exitCode;
  }

  console.log(redact(`Kendini geliştirme sonucu: ${result.report.verdict}`));
  console.log(redact(`Rapor: ${result.reportDir}`));
  return result.exitCode;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(redact(`zs-improve: ${error.message}`));
    const isUsageError = error instanceof ImproveUsageError
      || error instanceof RunConfigError
      || String(error?.code ?? '').startsWith('ERR_PARSE_ARGS_');
    process.exitCode = isUsageError ? 2 : 1;
  }
}
