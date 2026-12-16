import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { captureProgram, terminateTree } from '../lib/process.mjs';

test('terminateTree on win32 invokes taskkill.exe with /pid <pid> /t /f and falls back to child.kill on non-zero exit or error', () => {
  const spawnCalls = [];
  let killer;
  const fakeSpawn = (program, args, options) => {
    spawnCalls.push([program, args, options]);
    killer = new EventEmitter();
    killer.unrefCalled = false;
    killer.unref = () => { killer.unrefCalled = true; };
    return killer;
  };

  let killCount = 0;
  const child = {
    pid: 43210,
    kill: () => { killCount += 1; },
  };

  terminateTree(child, { spawnFn: fakeSpawn, platform: 'win32' });
  assert.equal(spawnCalls.length, 1);
  assert.equal(spawnCalls[0][0], 'taskkill.exe');
  assert.deepEqual(spawnCalls[0][1], ['/pid', '43210', '/t', '/f']);
  assert.equal(killer.unrefCalled, true);
  assert.equal(killCount, 0);

  // Non-zero exit code triggers fallback to child.kill()
  killer.emit('exit', 1);
  assert.equal(killCount, 1);

  // Zero exit code does not call child.kill()
  let zeroKillCount = 0;
  const childZero = { pid: 55555, kill: () => { zeroKillCount += 1; } };
  terminateTree(childZero, { spawnFn: fakeSpawn, platform: 'win32' });
  killer.emit('exit', 0);
  assert.equal(zeroKillCount, 0);

  // Error event triggers fallback to child.kill()
  let errKillCount = 0;
  const childErr = { pid: 66666, kill: () => { errKillCount += 1; } };
  terminateTree(childErr, { spawnFn: fakeSpawn, platform: 'win32' });
  killer.emit('error', new Error('ENOENT'));
  assert.equal(errKillCount, 1);
});

test('terminateTree on linux calls process.kill with negative pid and falls back to child.kill(SIGKILL) on ESRCH or EPERM', () => {
  const originalKill = process.kill;
  try {
    // 1. Success path: negative pid killed directly
    const calls = [];
    process.kill = (pid, sig) => { calls.push([pid, sig]); };
    const fallbackSignals = [];
    terminateTree(
      { pid: 12345, kill: (sig) => { fallbackSignals.push(sig); } },
      { platform: 'linux' },
    );
    assert.deepEqual(calls, [[-12345, 'SIGKILL']]);
    assert.deepEqual(fallbackSignals, []);

    // 2. ESRCH fallback
    calls.length = 0;
    process.kill = (pid, sig) => {
      calls.push([pid, sig]);
      const err = new Error('No such process');
      err.code = 'ESRCH';
      throw err;
    };
    const esrchFallbacks = [];
    terminateTree(
      { pid: 23456, kill: (sig) => { esrchFallbacks.push(sig); } },
      { platform: 'linux' },
    );
    assert.deepEqual(calls, [[-23456, 'SIGKILL']]);
    assert.deepEqual(esrchFallbacks, ['SIGKILL']);

    // 3. EPERM fallback
    calls.length = 0;
    process.kill = (pid, sig) => {
      calls.push([pid, sig]);
      const err = new Error('Operation not permitted');
      err.code = 'EPERM';
      throw err;
    };
    const epermFallbacks = [];
    terminateTree(
      { pid: 34567, kill: (sig) => { epermFallbacks.push(sig); } },
      { platform: 'linux' },
    );
    assert.deepEqual(calls, [[-34567, 'SIGKILL']]);
    assert.deepEqual(epermFallbacks, ['SIGKILL']);
  } finally {
    process.kill = originalKill;
  }
});

test('terminateTree is a no-op when child has no pid and never throws', () => {
  let spawnCalled = false;
  const fakeSpawn = () => {
    spawnCalled = true;
    throw new Error('should not be called');
  };

  let killCalled = false;
  terminateTree({ pid: undefined, kill: () => { killCalled = true; } }, { spawnFn: fakeSpawn, platform: 'win32' });
  terminateTree({ pid: 0, kill: () => { killCalled = true; } }, { spawnFn: fakeSpawn, platform: 'linux' });
  terminateTree(null, { spawnFn: fakeSpawn, platform: 'win32' });

  assert.equal(spawnCalled, false);
  assert.equal(killCalled, false);

  // Never throws even if spawnFn and child.kill throw
  assert.doesNotThrow(() => {
    terminateTree(
      { pid: 99999, kill: () => { throw new Error('kill failed'); } },
      { spawnFn: () => { throw new Error('spawn failed'); }, platform: 'win32' },
    );
  });
});

test('captureProgram rejects on timeout and terminates the long-running child process', async (t) => {
  const scratch = await mkdtemp(join(tmpdir(), 'zs-tree-kill-'));
  t.after(() => rm(scratch, { recursive: true, force: true, maxRetries: 3 }));
  const pidFile = join(scratch, 'child.pid');

  await assert.rejects(
    () => captureProgram(
      process.execPath,
      ['-e', 'require("node:fs").writeFileSync(process.argv[1], String(process.pid)); setTimeout(()=>{}, 60000);', pidFile],
      { timeout: 600 },
    ),
    /timed out after 600ms/,
  );

  const pidText = await readFile(pidFile, 'utf8');
  const pid = Number(pidText.trim());
  assert.ok(Number.isInteger(pid) && pid > 0, `Expected valid child pid, got: ${pidText}`);

  const deadline = Date.now() + 5000;
  let alive = true;
  while (Date.now() < deadline) {
    try {
      process.kill(pid, 0);
      await new Promise((r) => setTimeout(r, 50));
    } catch (error) {
      if (error?.code === 'ESRCH') {
        alive = false;
        break;
      }
      throw error;
    }
  }
  assert.equal(alive, false, `Expected timed-out child process ${pid} to exit`);
});
