# Agent Guide: ai-orchestrator

`ai-orchestrator` is the **Orchestration** package of the IT Kamianets AI Framework (AI ITKP): model registry,
load balancing, request routing, local task plans, delegation to other environments and verified results, shared
by wawCode, openUnity and every agent built from the constructors.

- Package page: https://ai.itkamianets.com/packages/ai-orchestrator
- The plan it implements: `ai/agent-orchestration-plan.md` in the frameworks workspace (CrackerakiUA/frameworks).

Status: 0.1.0 in progress. Registry, router, classifier, routed provider, file task store, orchestrator (plans,
dependencies, locks, retries, inspect, re-planning, resume, cancel, approvals), agent and remote executors, the task
server and the agent tools work and are tested with scripted providers. Not yet tried with real models on two hosts.

## Source map

| File | What it holds |
|---|---|
| `src/types.ts` | The shared contracts: capabilities, data classes, tiers, devices, model entries, needs, decisions, tasks, attempts, results, plans, events. |
| `src/registry.ts` | `ModelRegistry`: endpoints, models, health, load slots, failure cool-down, latency. |
| `src/route.ts` | `Router` (candidates, select, `RoutingError`) and classification (`ruleClassifier`, `classify`). |
| `src/provider.ts` | `routedProvider`: an ai-core provider over the registry, with stickiness per turn and fallback. |
| `src/store.ts` | `TaskStore`, `MemoryTaskStore`, `FileTaskStore` (one JSON file per plan), `planFolder`. |
| `src/executor.ts` | `Executor` contract, `defineExecutor`, `agentExecutor`, `remoteExecutor`, report parsing, evidence checks. |
| `src/server.ts` | `serveTasks`: the receiving side of `remoteExecutor`. |
| `src/planner.ts` | `Planner`, `modelPlanner`, `parsePlan`, `validatePlan`. |
| `src/orchestrator.ts` | `Orchestrator`: start, run, resume, retry, cancel; `report`. |
| `src/tools.ts` | `orchestratorTools` (`tasks.delegate`, `tasks.status`) and `planTools` (`plan.set`, `plan.done`). |

## Owner decisions (2026-12-20)

- A new package, not part of ai-core. It depends only on ai-core; ai-core never depends on it.
- Plans are always local files. Work sent to another environment comes back as a reply and is stored here.
- Use the one endpoint there is; when there are more, balance between them.
- Phones take only the prompts they received, or work only a phone can do. Phone inference itself comes later.

## Stack and commands

- Node.js 24 LTS, TypeScript 7, ESM only, no runtime dependency besides `@wawjs/ai-core`.
- Exact versions only (owner decision 2026-12-20): `"@wawjs/ai-core": "0.5.0"`, never `^`, `~` or `||`; `.npmrc` has
  `save-exact=true`. Raise ai-core in a pull request once npm serves the new version, in the same release as the
  constructors, so one copy of ai-core is installed.
- `npm test` builds `src/` to `dist/` and runs `node --test` on `test/**/*.test.js`. Tests import from `dist/` and use
  `scriptedProvider` from `@wawjs/ai-core/testing`.
- Released from pull requests with Changesets, like ai-core: see `CONTRIBUTING.md`. Agents never publish, tag or
  merge.

## Framework rules

- Layers, from generic to specific: schemas (`ai-*-schema`), core (`ai-core`), orchestration (`ai-orchestrator`),
  providers (`ai-<provider>`), integrations (`ai-<service>`), constructors (`ai-constructor-*`), agent packages.
  Each layer uses only the layers above it. Providers come in as ai-core `Provider` values, never as imports.
- Domain prompts, tools and skills stay in the agents. Executors for a domain (VRoom, coding) live in the agent.
- Every tool declares what it touches; the user approves privileged actions. Delegated work keeps the approvals.
- Secrets stay on the host. The registry holds providers that already carry their credentials; models never see them.

## Rules for this package

- Completion comes from evidence and checks, never from a model's word alone.
- Never retry a task whose effect is unknown unless the executor can inspect it or it is idempotent.
- Never send restricted data to an endpoint that does not allow it, and never switch a pinned model silently.
- Keep events free of prompt text.
- The single-provider path of ai-core keeps working: nothing here is required to run an agent.

## Next steps

- Try two real endpoints (PC Ollama and a server Ollama, or Ollama and Claude) and record the result.
- Task and attempt events in `ai-api-schema` and `ai-client`, so apps show plans.
- Device pairing and discovery in `ai-host`, phone inference adapters, capabilities read from providers.

## Writing and commits

- Never use the em dash in any text: code, comments, docs or commit messages.
- Commit messages carry no Co-Authored-By or other AI attribution.
- When the API or status changes, update the site catalog (IT-Kamianets/ai.itkamianets.com) and this guide.
