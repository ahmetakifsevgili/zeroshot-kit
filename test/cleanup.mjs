// Windows: a killed test child can hold its temp dir for a few seconds. Node 24's native rmSync does not
// apply maxRetries to EPERM there, so retry here until the directory is gone (at most ~20 s).
import { rmSync } from 'node:fs';
import { setTimeout as delay } from 'node:timers/promises';

export async function removeDirWithRetry(dir, { attempts = 80, waitMs = 250 } = {}) {
  for (let attempt = 1; ; attempt += 1) {
    try {
      rmSync(dir, { recursive: true, force: true });
      return;
    } catch (error) {
      if (!['EPERM', 'EBUSY', 'ENOTEMPTY', 'EACCES'].includes(error?.code) || attempt >= attempts) throw error;
      await delay(waitMs);
    }
  }
}
