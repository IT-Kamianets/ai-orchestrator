# @wawjs/ai-orchestrator

## 0.1.1

### Patch Changes

- [#3](https://github.com/IT-Kamianets/ai-orchestrator/pull/3) [`3e787ff`](https://github.com/IT-Kamianets/ai-orchestrator/commit/3e787ff5c465c40f88d41ea8dcb01ab6574abbb5) Thanks [@CrackerakiUA](https://github.com/CrackerakiUA)! - Uses `@wawjs/ai-core` 0.5.0, so an agent installs one copy of ai-core and tools get the turn's approver (`context.approve`).

## 0.1.0

### Minor Changes

- [#1](https://github.com/IT-Kamianets/ai-orchestrator/pull/1) [`3123884`](https://github.com/IT-Kamianets/ai-orchestrator/commit/3123884c01af411bd4a435ea813413e0b13959d3) Thanks [@CrackerakiUA](https://github.com/CrackerakiUA)! - First release: model registry with load balancing, request classification and routing, `routedProvider` for existing agents, local file plans, the orchestrator (dependencies, locks, retries with inspect, re-planning, resume, cancel, approvals), agent and remote executors, the task server, and `tasks.delegate`, `tasks.status`, `plan.set` and `plan.done` tools. Dependencies are exact (`@wawjs/ai-core` 0.4.3).
