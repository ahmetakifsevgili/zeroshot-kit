import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { spawnProgram, terminateTree } from './process.mjs';

const DEFAULT_TIMEOUT_MS = 900_000;
const DISPATCH_SCRIPT = 'D:\\devhome\\agent-kit\\scripts\\dispatch.ps1';

function buildClaudeSpec(member) {
  return {
    kind: 'claude',
    program: 'claude',
    args: ['-p', '--model', member.model, '--permission-mode', 'plan'],
    briefFile: null,
    resultFile: null,
  };
}

function buildDispatchSpec({ member, route, cwd, runDir, taskId }) {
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

export function buildMemberInvocation({ member, cwd = process.cwd(), runDir, taskId }) {
  const harness = member?.harness;
  if (harness !== undefined && harness !== null && harness !== '') {
    if (harness === 'claude') {
      return buildClaudeSpec(member);
    }
    if (harness === 'antigravity') {
      return buildDispatchSpec({ member, route: 'agy', cwd, runDir, taskId });
    }
    if (harness === 'codex') {
      return buildDispatchSpec({ member, route: 'codex', cwd, runDir, taskId });
    }
    throw new Error(`Desteklenmeyen üye harness'ı: ${harness}`);
  }

  const family = member?.family;
  if (family === 'anthropic') {
    return buildClaudeSpec(member);
  }
  if (family === 'openai' || family === 'google') {
    const route = family === 'openai' ? 'codex' : 'agy';
    return buildDispatchSpec({ member, route, cwd, runDir, taskId });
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
      terminateTree(child);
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
