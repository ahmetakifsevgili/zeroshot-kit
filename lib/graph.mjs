import { isAbsolute } from 'node:path';
import { parseSetupArgs } from './setup.mjs';
import { parseTestGateArgs } from './test-gate.mjs';

export function testGateBinding(gateCommand) {
  if (!Array.isArray(gateCommand) ||
      gateCommand[0] !== 'node' || typeof gateCommand[1] !== 'string' ||
      !isAbsolute(gateCommand[1])) {
    throw new Error('Test binding must be ["node", absolute gate path]');
  }
  parseTestGateArgs(gateCommand.slice(2));
  return { kind: 'script', command: [...gateCommand] };
}

export function setupBinding(setupCommand) {
  if (!Array.isArray(setupCommand) ||
      setupCommand[0] !== 'node' || typeof setupCommand[1] !== 'string' ||
      !isAbsolute(setupCommand[1])) {
    throw new Error('Setup binding must be ["node", absolute setup path]');
  }
  parseSetupArgs(setupCommand.slice(2));
  return { kind: 'script', command: [...setupCommand] };
}

const setupErrors = ['crash', 'malformed', 'refusal', 'timeout'];

// Runs a script node before the author; a failed setup stops the run with reason setup_failed.
function withSetup(root, setupCommand) {
  setupBinding(setupCommand);
  if (root?.kind !== 'seq' || root.children?.[0]?.name !== 'change_loop') {
    throw new Error('Unsupported software-change graph structure for setup');
  }
  const promoted = root.promotedStatePaths ?? [];
  root.children = [
    {
      kind: 'verifier',
      name: 'setup',
      worker: 'zs-kit.setup@1',
      input: { kind: 'null' },
      output: { kind: 'null' },
      inputBindings: [],
      writeBindings: [],
      attempts: 1,
      signals: { verdict: ['accepted', 'rejected'] },
      diagnostic: { kind: 'record', fields: { message: { required: true, type: { kind: 'string' } } } },
    },
    {
      kind: 'choice',
      name: 'setup_result',
      state: root.state,
      promotedStatePaths: promoted,
      branches: [
        {
          when: { kind: 'in', value: { source: 'error', name: 'setup', field: null }, labels: setupErrors },
          node: { kind: 'fail', name: 'setup_failed', reason: 'setup_failed' },
        },
        {
          when: { kind: 'in', value: { source: 'signal', name: 'setup', field: 'verdict' }, labels: ['rejected'] },
          node: { kind: 'fail', name: 'setup_rejected', reason: 'setup_failed' },
        },
      ],
      otherwise: { kind: 'seq', name: 'run_change', state: root.state, promotedStatePaths: promoted, children: root.children },
    },
  ];
}

export function patchSoftwareChange(graph, { gateCommand, delivery = 'none', setupCommand }) {
  testGateBinding(gateCommand);
  if (setupCommand !== undefined) setupBinding(setupCommand);
  const patched = structuredClone(graph);
  const loop = patched.root?.children?.find(({ name }) => name === 'change_loop');
  const [worker, workerResult] = loop?.body?.children ?? [];
  const reviews = workerResult?.otherwise;
  const [parallel, reviewResult] = reviews?.children ?? [];
  const retry = reviewResult?.otherwise;
  if (worker?.name !== 'worker' || worker.kind !== 'step' ||
      workerResult?.name !== 'worker_result' || workerResult.kind !== 'choice' ||
      reviews?.name !== 'reviews' || reviews.kind !== 'seq' ||
      parallel?.name !== 'parallel_reviews' || parallel.kind !== 'par' ||
      reviewResult?.name !== 'review_result' || reviewResult.kind !== 'choice' || retry?.name !== 'review_retry' ||
      !worker.inputBindings?.some(({ target, value }) =>
        target.join('.') === 'codeFeedback' && value.source === 'state' &&
        value.path.join('.') === 'codeFeedback')) {
    throw new Error('Unsupported software-change graph structure');
  }
  if (delivery !== 'none') {
    const deliveryNode = reviewResult.branches?.find(({ node }) => node?.name === `${delivery}_delivery`)?.node;
    const deliver = deliveryNode?.children?.[0];
    if (deliveryNode?.kind !== 'seq' || deliver?.kind !== 'verifier' || deliver.name !== 'deliver') {
      throw new Error(`Unsupported software-change graph structure for delivery=${delivery}: deliver must follow reviews`);
    }
  }

  worker.instructions += ' If codeFeedback starts with [tests], repair the failing test command using that diagnostic. Earlier acceptanceFeedback is historical for this visit.';
  workerResult.otherwise = {
    kind: 'seq',
    name: 'test_gate',
    state: reviews.state,
    promotedStatePaths: reviews.promotedStatePaths,
    children: [
      {
        kind: 'verifier',
        name: 'tests',
        worker: 'zs-kit.tests@1',
        input: { kind: 'null' },
        output: { kind: 'null' },
        inputBindings: [],
        writeBindings: [
          { target: ['phase', 'after'], value: { node: 'tests', channel: 'signal', path: ['verdict'] } },
          { target: ['codeFeedback'], value: { node: 'tests', channel: 'diagnostic', path: ['message'] } },
        ],
        attempts: 1,
        signals: { verdict: ['accepted', 'rejected'] },
        diagnostic: { kind: 'record', fields: { message: { required: true, type: { kind: 'string' } } } },
      },
      {
        kind: 'choice',
        name: 'test_result',
        state: reviews.state,
        promotedStatePaths: reviews.promotedStatePaths,
        branches: [
          {
            when: { kind: 'in', value: { source: 'error', name: 'tests', field: null }, labels: ['crash', 'malformed', 'refusal', 'timeout'] },
            node: { kind: 'fail', name: 'tests_failed', reason: 'tests_failed' },
          },
          {
            when: { kind: 'in', value: { source: 'signal', name: 'tests', field: 'verdict' }, labels: ['rejected'] },
            node: { ...retry, name: 'tests_retry', body: { ...retry.body, name: 'tests_retry_invalid' } },
          },
        ],
        otherwise: reviews,
      },
    ],
  };
  if (setupCommand !== undefined) withSetup(patched.root, setupCommand);
  return patched;
}
