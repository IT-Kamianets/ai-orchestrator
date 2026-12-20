# @wawjs/ai-orchestrator

Shared orchestration for agents of the IT Kamianets AI Framework (AI ITKP): a registry of inference endpoints,
load balancing, request routing, local task plans, delegation to other environments and results that count only
on evidence. wawCode and openUnity use it; any agent built on `@wawjs/ai-core` can.

```sh
npm install @wawjs/ai-orchestrator @wawjs/ai-core
```

Node.js 24, ESM only. Depends only on `@wawjs/ai-core`; providers come in as ordinary ai-core providers.

## Two ways to use it

**1. Routing only, no other change.** Put `routedProvider` where the agent had one provider. With one endpoint it
behaves as before; with more, each turn goes to the simplest capable model, equal endpoints share the load, and a
model that fails before it answers is replaced by the next one.

```ts
import { createAgent } from '@wawjs/ai-core';
import { ollama } from '@wawjs/ai-ollama';
import { anthropic } from '@wawjs/ai-anthropic';
import { createRegistry, createRouter, routedProvider } from '@wawjs/ai-orchestrator';

const registry = createRegistry([
	{ id: 'pc', provider: ollama({ model: 'qwen3:8b' }) },
	{ id: 'server', provider: ollama({ model: 'qwen3:8b', host: 'http://10.0.0.5:11434' }), device: { id: 'server', kind: 'server' } },
	{ id: 'claude', provider: anthropic(), device: { id: 'anthropic', kind: 'cloud' } },
]);
const router = createRouter(registry);
const agent = createAgent({ name: 'my-agent', provider: routedProvider({ router }), tools });
```

A session created with a model (`qwen3:8b` or `server/qwen3:8b`) pins it; `auto` lets the router choose.

**2. Plans.** The orchestrator owns a request from start to finish: it classifies it, has a strong model plan
complex work, runs each task on a routed model through an executor, runs independent tasks side by side, retries
within limits and keeps every plan in a local file.

```ts
import { agentExecutor, createOrchestrator, FileTaskStore, modelPlanner, planFolder, report } from '@wawjs/ai-orchestrator';

const orchestrator = createOrchestrator({
	router,
	planner: modelPlanner({ router }),
	executors: [agentExecutor({ agent })],
	store: new FileTaskStore(planFolder('my-agent')),
});
const plan = await orchestrator.handle('add customer management to the API and the app', { approve });
console.log(report(plan));
```

Or give the agent the tools: `orchestratorTools(orchestrator)` adds `tasks.delegate` and `tasks.status`.

## How it decides

| Step | Rule |
|---|---|
| Classify | `ruleClassifier` (English and Ukrainian, no model): conversation, question, action or complex, each with a tier. Below the confidence threshold a request is treated as the next stronger kind. Pass your own `classifier` for a model-based one. |
| Route | Models that have the needed capabilities, may receive the data class, are healthy and not excluded. Then: the simplest tier that is strong enough, lower cost, the origin device, the `prefer` order, lower load, lower latency, fewer calls served. |
| One endpoint | Everything goes there, even when a stronger model was asked for (the decision says so). |
| Balance | Endpoints that serve an equal model share the work by load (`maxConcurrent`, default 1 for PCs and phones, 4 for servers and cloud). |
| Fail | Two failures in a row rest an endpoint for 30 seconds. A call that fails before its first chunk moves to the next model; half an answer is never retried. |
| Data | `public` < `internal` < `restricted`. Cloud endpoints take up to `internal` by default, devices of the user `restricted`. Restricted content never moves to a cloud model unless its endpoint allows it. |
| Phones | A phone's models take only prompts that came from that phone (`origin`), or work only phones can do (a capability no other device has). |
| Pin | A full key (`pc/qwen3:8b`) pins that endpoint and never moves; a model ID alone may run on any endpoint that serves it. Tasks pin the key the orchestrator chose under the plan's data class. |

## Plans and tasks

A plan is one request and its tasks, saved as `~/.<agent>/plans/<id>.json` after every change (atomic writes).
Task states: `pending`, `running`, `awaiting_approval`, `succeeded`, `failed`, `cancelled`, `blocked`. Each try is an
attempt with its executor, model, endpoint, device, time, usage, outcome and error.

- **Dependencies** run in order; a task gets the results of the tasks it depends on as `inputs`.
- **Parallel work**: up to `maxConcurrent` tasks (default 2) at once. Tasks that share a lock (a file, a repository,
  a Unity scene) never run at the same time.
- **Evidence**: a result with a failed check is a failure, whatever the model says. `agentExecutor` counts a
  required check (`npm test`) only when a command, test or verify tool ran exactly that command without an error,
  and an action or a reported file change needs at least one tool call that did something.
- **Retries**: an inspected run counts only when its result passed; a run that failed runs again within the limit. A clean failed result runs again (on another model when there is one) up to `maxAttempts` (default 2).
  A thrown error such as a timeout or a lost reply may have left changes: the executor's `inspect` reads the real
  state first; without it only an `idempotent` task runs again, the rest wait for `retry(planId, taskId)`.
- **Re-planning**: a task that failed for good goes back to the planner once (`maxReplans`); its dependents wait for
  the replacement.
- **Restart**: `unfinished()` lists plans a restart interrupted; `run(planId)` resumes them with the same inspect
  rules for tasks that were mid-run.
- **Cancel**: `cancel(planId)` aborts running attempts and cancels waiting tasks.
- **Approvals**: an executor asks through `context.approve`; the task shows `awaiting_approval` meanwhile.

## Executors

| Executor | Use |
|---|---|
| `agentExecutor({ agent })` | Runs a task as a fresh session of an ai-core agent on this host, on the routed model, with only the task, its context and the results it depends on. Reads the JSON report at the end of the answer. |
| `remoteExecutor({ name, url, token })` | Sends the task to another environment and waits for its reply. The other side runs it with its own tools on its own state. |
| `serveTasks({ executor, folder, token })` | The other side: `POST /v1/tasks` runs a task and answers with its result, `GET /v1/tasks/<plan>/<task>` tells whether it ran. It keeps a record per task attempt, so an attempt sent again after a lost reply is not run twice, and an attempt a restart cut off is refused (409) until the user checks it and a new attempt is sent. Listens on this computer only unless given a host and a token. |
| `defineExecutor({ name, execute, inspect?, verify? })` | Your own: openUnity's VRoom executor reads the scene in `inspect` and `verify`. |

## Tools for agents

| Tool | What it does |
|---|---|
| `tasks.delegate` | Hands a large request to the orchestrator and returns the report. Steps run the agent's own tools, which still ask for approval (ai-core 0.5 passes the turn's approver to tools). |
| `tasks.status` | Shows a plan, or lists unfinished plans. |
| `plan.set`, `plan.done` (`planTools(store)`) | The same names and inputs as wawCode's checklist, kept in the task store so a restart and apps see it. |

## Limits

`createOrchestrator({ limits })`: `maxTasks` 12, `maxConcurrent` 2, `maxAttempts` 2, `taskTimeoutMs` 15 minutes,
`maxReplans` 1. Progress events (`onEvent`) carry IDs, states, decisions and attempts, never prompt, result or error text (that stays in the plan).

## Not yet

Device pairing and discovery, phone inference adapters and capability discovery from providers come later
(see the AI ITKP roadmap). Today endpoints are configured explicitly.

## License

MIT
