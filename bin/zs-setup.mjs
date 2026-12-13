import { redactDiagnostic } from '../lib/connections.mjs';
import { parseSetupArgs, runSetup } from '../lib/setup.mjs';
import { maxDiagnostic, tail } from '../lib/test-gate.mjs';

function send(verdict, message) {
  const safe = tail(redactDiagnostic(message), maxDiagnostic);
  process.stdout.write(`${JSON.stringify({ output: null, signals: { verdict }, diagnostic: { message: safe } })}\n`);
}

try {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  try {
    JSON.parse(input);
  } catch {
    throw new Error('Verifier input must be one JSON value');
  }
  const options = parseSetupArgs(process.argv.slice(2));
  const { ok, message } = await runSetup(options);
  send(ok ? 'accepted' : 'rejected', message);
} catch (error) {
  const safeError = redactDiagnostic(error.message);
  const message = `[setup] ${tail(safeError, maxDiagnostic - 8)}`;
  process.stderr.write(`${message}\n`);
  send('rejected', message);
}
