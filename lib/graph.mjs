import { isAbsolute } from 'node:path';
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

export function patchSoftwareChange(graph, { gateCommand, delivery = 'none' }) {
  testGateBinding(gateCommand);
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
  return patched;
}
