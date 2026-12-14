// Loaded with `node --import` before every test file: tests must never write to the real team ledger.
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.TEAM_LEDGER) {
  process.env.TEAM_LEDGER = join(tmpdir(), `zs-kit-test-ledger-${process.pid}.jsonl`);
}
