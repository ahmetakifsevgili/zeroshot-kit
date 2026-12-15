// Loaded with `node --import` before every test file: tests must never write to the real team ledger.
import { tmpdir } from 'node:os';
import { join } from 'node:path';

if (!process.env.TEAM_LEDGER) {
  process.env.TEAM_LEDGER = join(tmpdir(), `zs-kit-test-ledger-${process.pid}.jsonl`);
}

// Tests must never write learning candidates to (or read context from) the real shared brain.
process.env.ZS_BRAIN = 'off';

process.env.TEAM_LEDGER =
  process.env.ZS_TEST_LEDGER || join(tmpdir(), `zs-kit-test-ledger-${process.pid}.jsonl`);
