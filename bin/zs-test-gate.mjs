import { redactDiagnostic } from '../lib/connections.mjs';
import {
  changedTestBaselineFiles, changedTestFiles, checkAllowedPaths, checkPolicyPaths, maxDiagnostic, parseTestGateArgs, runShell, tail, testEntryDigest, testEnvironment, testTimeoutMs,
} from '../lib/test-gate.mjs';

function send(verdict, message) {
  const safe = redactDiagnostic(message);
  process.stdout.write(`${JSON.stringify({ output: null, signals: { verdict }, diagnostic: { message: safe } })}\n`);
}

let command;
try {
  let input = '';
  process.stdin.setEncoding('utf8');
  for await (const chunk of process.stdin) input += chunk;
  try {
    JSON.parse(input);
  } catch {
    throw new Error('Verifier input must be one JSON value');
  }

  // The command is pinned in argv before the author runs; repository files are never re-read for it.
  const test = parseTestGateArgs(process.argv.slice(2));
  if (!test) throw new Error('test command was not pinned before the author ran');
  ({ command } = test);

  const policy = test.allowPolicyEdits ? { ok: true } : await checkPolicyPaths('.', undefined, test.baseCommit);
  const scope = policy.ok ? await checkAllowedPaths('.', test.allowedPaths, test.testGlobs, test.baseCommit) : policy;
  if (!scope.ok) {
    process.stderr.write(`${scope.message}\n`);
    send('rejected', scope.message);
  } else {
    const changed = !test.allowTestEdits
      ? test.testBaseline ? await changedTestBaselineFiles('.', test.testBaseline)
        : Object.keys(test.testFiles).length ? await changedTestFiles('.', test.testFiles) : []
      : [];

    if (test.entryDigest && await testEntryDigest('.') !== test.entryDigest) {
      send('rejected', '[tests] test giriş noktası değişti (zs-kit.json veya package.json scripts.test başlangıçtan farklı); değişikliği geri al.');
    } else if (changed.length > 0) {
      send('rejected', `[tests] mevcut test satırları değişti veya silindi: ${changed.join(', ')}. Mevcut testleri değiştirme/silme; yeni testleri dosyanın sonuna ya da yeni bir test dosyasına ekle.`);
    } else if (!command) {
      if (test.allowNoTests) {
        send('accepted', 'no test command configured (--allow-no-tests)');
      } else {
        process.stderr.write('[tests] no test command configured; pass --allow-no-tests to accept a run without tests\n');
        process.exitCode = 1;
      }
    } else {
      const { timeoutSec } = test;
      const timeoutMs = testTimeoutMs(timeoutSec, '--timeout');
      const { code, signal, timedOut, output } = await runShell(command, timeoutMs, {
        env: testEnvironment(process.env, test.testEnv),
        redact: (text) => redactDiagnostic(text, process.env),
      });
      const status = `exit code: ${code ?? 'unavailable'}${signal ? ` (${signal})` : ''}${timedOut ? `, timed out after ${timeoutSec}s` : ''}`;
      const header = `[tests] ${tail(redactDiagnostic(command), 1500)} | ${status}`;
      const message = output ? `${header}\n${tail(output, maxDiagnostic - header.length - 1)}` : header;
      send(!timedOut && code === 0 ? 'accepted' : 'rejected', message);
    }
  }
} catch (error) {
  const context = typeof command === 'string' ? ` ${tail(redactDiagnostic(command), 1500)} | exit code: unavailable |` : '';
  const prefix = `[tests]${context} `;
  const message = `${prefix}${tail(redactDiagnostic(error.message), maxDiagnostic - prefix.length)}`;
  process.stderr.write(`${message}\n`);
  send('rejected', message);
}
