import { setupBinding, testGateBinding } from './graph.mjs';

export function buildRuntime(selection, { gateCommand, setupCommand, postmortem = false, delivery = 'none', noPrFeedback = false }) {
  const { worker, acceptance, code } = selection;
  const { harness, provider } = worker;
  const agent = (lane) => ({
    kind: 'agent',
    model: lane.model,
    ...(lane.effort ? { effort: lane.effort } : {}),
    ...(lane.connections ? { connections: lane.connections } : {}),
    ...(lane.contextWindow != null ? { contextWindow: lane.contextWindow } : {}),
    ...(lane.maxTokens != null ? { maxTokens: lane.maxTokens } : {}),
    ...(lane.harness === harness && lane.provider === provider
      ? {} : { lane: { harness: lane.harness, provider: lane.provider } }),
  });
  return {
    harness,
    provider,
    workspaceCheckpoints: false,
    activeMemory: { repository: false, graph: false },
    globalAgents: { postmortem: { enabled: postmortem } },
    nodes: {
      worker: { ...agent(worker), sessionScope: 'node_instance' },
      acceptance: agent(acceptance),
      code: agent(code),
      tests: testGateBinding(gateCommand),
      ...(setupCommand ? { setup: setupBinding(setupCommand) } : {}),
      ...(delivery !== 'none' ? {
        deliver: { kind: 'git_delivery', ...(noPrFeedback ? { pullRequestFeedback: 'ignore' } : {}) },
      } : {}),
    },
  };
}
