import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnProgram } from './process.mjs';

const DEFAULT_TIMEOUT_MS = 900_000;
const DISPATCH_SCRIPT = 'D:\\devhome\\agent-kit\\scripts\\dispatch.ps1';

export function buildMemberInvocation({ member, cwd = process.cwd(), runDir, taskId }) {
  const family = member?.family;
  if (family === 'anthropic') {
    return {
      kind: 'claude',
      program: 'claude',
      args: ['-p', '--model', member.model, '--permission-mode', 'plan'],
      briefFile: null,
      resultFile: null,
    };
  }
  if (family === 'openai' || family === 'google') {
    const route = family === 'openai' ? 'codex' : 'agy';
    const effectiveRunDir = runDir || join(cwd, '.zeroshot-council');
    const id = taskId || `council-${member.id}`;
    const briefFile = join(effectiveRunDir, `${id}.brief.md`);
    const resultFile = join(effectiveRunDir, `${id}.md`);
    return {
      kind: 'dispatch',
      program: 'pwsh',
      args: [
        '-NoProfile',
        '-File',
        DISPATCH_SCRIPT,
        '-Route',
        route,
        '-Model',
        member.model,
        '-Mode',
        'read',
        '-Cwd',
        cwd,
        '-BriefFile',
        briefFile,
        '-RunDir',
        effectiveRunDir,
        '-TaskId',
        id,
      ],
      briefFile,
      resultFile,
      effectiveRunDir,
    };
  }
  throw new Error(`Desteklenmeyen üye ailesi: ${family}`);
}

function runWithStdin(program, args, { stdinText = '', cwd, timeoutMs = DEFAULT_TIMEOUT_MS } = {}) {
  const child = spawnProgram(program, args, { cwd, stdio: ['pipe', 'pipe', 'pipe'] });
  let stdout = '';
  let stderr = '';
  const maxChars = 4 * 1024 * 1024;
  return new Promise((resolve, reject) => {
    const stop = (error) => {
      clearTimeout(timer);
      child.kill();
      child.stdout.destroy();
      child.stderr.destroy();
      reject(error);
    };
    const timer = timeoutMs === undefined ? undefined : setTimeout(
      () => stop(new Error(`${program} timed out after ${timeoutMs}ms`)),
      timeoutMs,
    );
    child.stdout.setEncoding('utf8').on('data', (chunk) => {
      if (stdout.length + chunk.length > maxChars) {
        stop(new Error(`${program} output exceeded ${maxChars} characters`));
      } else {
        stdout += chunk;
      }
    });
    child.stderr.setEncoding('utf8').on('data', (chunk) => {
      stderr = (stderr + chunk).slice(-4000);
    });
    child.once('error', (error) => {
      clearTimeout(timer);
      reject(error);
    });
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      if (code !== 0) {
        reject(new Error(`${program} exited with ${code ?? signal ?? 'unknown'}${stderr.trim() ? `: ${stderr.trim()}` : ''}`));
      } else {
        resolve(stdout);
      }
    });
    child.stdin.end(stdinText, 'utf8');
  });
}

export async function runMember({ member, prompt, cwd = process.cwd(), runDir, taskId, timeoutMs = DEFAULT_TIMEOUT_MS }) {
  const spec = buildMemberInvocation({ member, cwd, runDir, taskId });
  if (spec.kind === 'claude') {
    return runWithStdin(spec.program, spec.args, { stdinText: prompt, cwd, timeoutMs });
  }
  await mkdir(spec.effectiveRunDir, { recursive: true });
  await writeFile(spec.briefFile, prompt, 'utf8');
  await runWithStdin(spec.program, spec.args, { stdinText: '', cwd, timeoutMs });
  return readFile(spec.resultFile, 'utf8');
}
