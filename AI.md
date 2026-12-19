# AI usage guide for @wawjs/ai-orchestrator

Context for Codex, Claude Code, Cursor and other coding agents in a project that depends on
`@wawjs/ai-orchestrator` (Node.js 24, ESM, TypeScript).

## What it is

The shared orchestration layer of AI ITKP. It routes model calls across configured inference endpoints, balances
equal endpoints, plans complex requests into tasks, runs them through executors (on this host or another
environment), checks results on evidence and keeps plans in local files.

## Agent instructions

Copy these notes into the project's `AGENTS.md` or `CLAUDE.md`:

```md
- Model routing comes from `@wawjs/ai-orchestrator`: build a registry with `createRegistry([...endpoints])`, a router
  with `createRouter(registry)`, and pass `routedProvider({ router })` to `createAgent` as the provider.
- Each endpoint is `{ id, provider, device?, models?, maxConcurrent?, maxDataClass? }`. Providers are ordinary
  ai-core providers (`ollama({ host })`, `anthropic()`); never give credentials to the registry in any other way.
- Large work goes through `createOrchestrator({ router, executors, planner, store })`. Use `FileTaskStore(planFolder(name))`
  for plans; never keep task state only in memory.
- Domain work is an executor: `defineExecutor({ name, execute, inspect, verify })`. `inspect` reads the real state
  (files, scene) so an interrupted task is not repeated blindly; `verify` returns checks from that state.
- A result is a success only with `ok: true` and every check passed. Report checks as tool evidence, not claims.
- Tasks that change the same files, repository or scene get the same lock.
- Another environment runs tasks with `serveTasks` and receives them through `remoteExecutor`; always set a token
  beyond localhost.
```

## Public API

| API | Use |
|---|---|
| `createRegistry(endpoints, options?)`, `ModelRegistry` | Endpoints, `models()`, `status()`, `check()` (health), `acquire(endpoint)` (load slot). |
| `createRouter(registry, { prefer? })`, `Router` | `select(need)` returns a `RoutingDecision` or throws `RoutingError`; `candidates(need)` lists the fit. |
| `classify(text, classifier?)`, `ruleClassifier` | Intent and tier of a request. |
| `routedProvider({ router, dataClass?, origin?, classifier?, need?, fallbacks?, onEvent? })` | An ai-core provider over the registry. Model `auto` routes; a session model pins. |
| `createOrchestrator({ router, executors, store?, planner?, classifier?, limits?, onEvent? })` | `start`, `run`, `handle`, `get`, `unfinished`, `retry`, `cancel`. |
| `modelPlanner({ router, tier?, tries? })` | Plans with a strong model; validates in code and feeds errors back. |
| `agentExecutor({ agent, strictChecks? })` | Runs a task as an agent session on the routed model. |
| `remoteExecutor({ name, url, token? })`, `serveTasks({ executor, folder, token?, host?, port? })` | Send a task to another environment and wait for its reply; the receiving side. |
| `FileTaskStore(folder)`, `MemoryTaskStore`, `planFolder(agentName)` | Plan storage. |
| `orchestratorTools(orchestrator)`, `planTools(store)` | `tasks.delegate`, `tasks.status`; `plan.set`, `plan.done`. |
| `report(plan)` | A short text report for the user. |

## Contracts

`Task`: `id`, `title`, `objective`, `dependsOn`, `expected?`, `context?`, `executor?`, `need?`, `checks?`, `locks?`,
`idempotent?`, `maxAttempts?`, `state`, `attempts`, `result?`, `note?`. `TaskResult`: `ok`, `summary`,
`changedFiles?`, `evidence?`, `checks?`, `unresolved?`, `data?`. See `src/types.ts`.
