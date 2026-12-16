import { readFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';
import { defaultConfig, readConfig } from '../lib/config.mjs';
import { resolveCouncilChair, runCouncil, selectCouncilMembers, shouldConvene } from '../lib/council.mjs';
import { runMember } from '../lib/council-runner.mjs';
import { newTaskId } from '../lib/ledger.mjs';
import { readQuota } from '../lib/quota.mjs';

async function resolveQuestion(raw) {
  if (!raw) throw new Error('--question gerekli');
  if (raw.startsWith('@')) {
    return (await readFile(resolve(raw.slice(1)), 'utf8')).trim();
  }
  return raw;
}

async function resolveEvidence(raw) {
  if (!raw) return [];
  const paths = raw.split(',').map((s) => s.trim()).filter(Boolean);
  const items = [];
  for (const p of paths) {
    const abs = resolve(p);
    const content = await readFile(abs, 'utf8');
    items.push({ label: p, path: abs, content });
  }
  return items;
}

export async function main(args = process.argv.slice(2), deps = {}) {
  const readConfigFn = deps.readConfig ?? readConfig;
  const readQuotaFn = deps.readQuota ?? readQuota;
  const runCouncilFn = deps.runCouncil ?? runCouncil;
  const runMemberFn = deps.runMember ?? runMember;

  const { values } = parseArgs({
    args,
    options: {
      question: { type: 'string' },
      evidence: { type: 'string' },
      members: { type: 'string' },
      chair: { type: 'string' },
      risk: { type: 'string', default: 'normal' },
      explicit: { type: 'boolean', default: false },
      disagreement: { type: 'boolean', default: false },
      'dry-run': { type: 'boolean', default: false },
      config: { type: 'string' },
      'run-dir': { type: 'string' },
    },
  });

  const config = await readConfigFn(resolve(values.config ?? defaultConfig));
  const risk = values.risk;

  if (!shouldConvene({ risk, explicit: values.explicit, disagreement: values.disagreement })) {
    console.log('Konsey toplanmıyor (düşük/normal risk, --explicit veya anlaşmazlık yok).');
    return 0;
  }

  let quotaRows;
  try {
    quotaRows = await readQuotaFn({ quotaCmd: config.quotaCmd, timeoutMs: config.quotaTimeoutMs, cacheSec: config.quotaCacheSec });
  } catch {
    quotaRows = undefined;
  }

  let members;
  if (values.members) {
    const ids = values.members.split(',').map((s) => s.trim()).filter(Boolean);
    members = ids.map((id) => {
      const found = config.lanes.find((l) => l.id === id);
      if (!found) throw new Error(`Bilinmeyen lane: ${id}`);
      return found;
    });
  } else {
    members = selectCouncilMembers(config.lanes, quotaRows, risk);
  }

  const chair = resolveCouncilChair(config, members, values.chair);

  if (values['dry-run']) {
    console.log('Konsey (dry-run):');
    console.log(`Üyeler: ${members.map((m) => `${m.id} (${m.family}/${m.model})`).join(', ')}`);
    console.log(`Başkan: ${chair ? `${chair.id} (${chair.family}/${chair.model})` : 'yok'}`);
    return 0;
  }

  const question = await resolveQuestion(values.question);
  const evidence = await resolveEvidence(values.evidence);
  const cwd = process.cwd();
  const runDir = values['run-dir']
    ? resolve(values['run-dir'])
    : join(cwd, '.zeroshot-council', newTaskId());

  const result = await runCouncilFn(
    { question, evidence, members, chair, cwd, runDir, quotaRows, explicit: values.explicit, chairExplicit: Boolean(values.chair) },
    { runMember: runMemberFn },
  );

  console.log(`Konsey durumu: ${result.status}`);
  console.log(`Çıktı klasörü: ${runDir}`);
  if (result.synthesis) {
    console.log('\n' + result.synthesis);
  }
  return result.status === 'completed' ? 0 : 1;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    process.exitCode = await main();
  } catch (error) {
    console.error(`zs-council: ${error.message}`);
    process.exitCode = String(error?.code ?? '').startsWith('ERR_PARSE_ARGS_') ? 2 : 1;
  }
}
