/**
 * Executors run tasks. An agent executor runs a task as a session of an ai-core agent on this host;
 * a remote executor sends the task to another environment and waits for its reply. Domain packages
 * (wawCode, openUnity) define their own with defineExecutor and add inspect/verify for their state.
 */
import type { Agent, Approver } from '@wawjs/ai-core';
import type { Event } from '@wawjs/ai-core';
import { AUTO_MODEL } from './provider.js';
import type { Router } from './route.js';
import type { Check, Plan, RoutingDecision, Task, TaskResult, Tier, Usage } from './types.js';

export interface ExecutionContext {
	/** A copy of the plan: read it, never change it. */
	plan: Readonly<Plan>;
	task: Readonly<Task>;
	/** Results of the tasks this one depends on, by task ID. */
	inputs: Record<string, TaskResult>;
	/** The model the router chose, for executors that use one. */
	decision?: RoutingDecision;
	router?: Router;
	signal: AbortSignal;
	/** Asks the user. The task shows as awaiting approval meanwhile. Without one, privileged tools are refused. */
	approve?: Approver;
	/** Records tokens used by the attempt. */
	usage(usage: Usage): void;
}

/** What inspect found after an interrupted or lost attempt. */
export interface Inspection {
	/** True when the work already happened, false when it did not. Leave undefined when unknown. */
	done?: boolean;
	result?: TaskResult;
}

export interface Executor {
	name: string;
	/** One line for planners: what kind of tasks it takes. */
	description?: string;
	/** False for executors that need no model from the router. Default true. */
	usesModel?: boolean;
	execute(context: ExecutionContext): Promise<TaskResult>;
	/** Reads the real state (files, scene) to tell whether an interrupted attempt changed it. */
	inspect?(context: ExecutionContext): Promise<Inspection>;
	/** Extra checks after execute, from the real state rather than the model's report. */
	verify?(context: ExecutionContext, result: TaskResult): Promise<Check[]>;
}

export function defineExecutor(executor: Executor): Executor {
	if (!executor.name?.trim()) throw new Error('executor: name is required');
	if (typeof executor.execute !== 'function') throw new Error(`executor ${executor.name}: execute must be a function`);
	return Object.freeze({ ...executor });
}

// The agent executor

/** The prompt an executor sends for a task: only what the task needs. */
export function taskPrompt(context: ExecutionContext): string {
	const { task, inputs } = context;
	const lines = [`Task ${task.id}: ${task.title}`, '', task.objective];
	if (task.expected) lines.push('', `Expected result: ${task.expected}`);
	if (task.context?.length) lines.push('', 'Context to read:', ...task.context.map((c) => `- ${c}`));
	const deps = Object.entries(inputs);
	if (deps.length) {
		lines.push('', 'Results of earlier tasks:');
		for (const [id, r] of deps) {
			lines.push(`- ${id}: ${r.summary}`);
			if (r.changedFiles?.length) lines.push(`  changed: ${r.changedFiles.join(', ')}`);
		}
	}
	if (task.checks?.length) lines.push('', 'Run these checks with your tools and report them:', ...task.checks.map((c) => `- ${c}`));
	lines.push(
		'',
		'Do only this task. When it is finished, end your answer with one JSON block:',
		'```json',
		'{"ok": true, "summary": "what was done", "changedFiles": [], "checks": [{"name": "", "ok": true, "output": ""}], "unresolved": []}',
		'```',
		'Set ok to false and list what is left in unresolved when the task is not fully done.',
	);
	return lines.join('\n');
}

/** Reads the JSON report at the end of an answer. Returns undefined when there is none. */
export function parseReport(text: string): Partial<TaskResult> | undefined {
	const blocks = [...text.matchAll(/```(?:json)?\s*([\s\S]*?)```/g)].map((m) => m[1]!).reverse();
	const bare = text.lastIndexOf('{"ok"');
	if (bare >= 0) blocks.push(text.slice(bare));
	for (const raw of blocks) {
		try {
			const value = JSON.parse(raw.trim()) as Record<string, unknown>;
			if (value && typeof value === 'object' && 'ok' in value) {
				const strings = (v: unknown) => (Array.isArray(v) ? v.filter((s): s is string => typeof s === 'string') : undefined);
				const checks = Array.isArray(value.checks)
					? value.checks
							.filter((c): c is Record<string, unknown> => !!c && typeof c === 'object')
							.map((c) => ({ name: String(c.name ?? ''), ok: c.ok === true, ...(c.output ? { output: String(c.output) } : {}) }))
					: undefined;
				return {
					ok: value.ok === true,
					summary: typeof value.summary === 'string' ? value.summary : '',
					...(strings(value.changedFiles) ? { changedFiles: strings(value.changedFiles) } : {}),
					...(checks ? { checks } : {}),
					...(strings(value.unresolved) ? { unresolved: strings(value.unresolved) } : {}),
				};
			}
		} catch {
			// not this block
		}
	}
	return undefined;
}

const clip = (text: string, max = 600) => (text.length > max ? `${text.slice(0, max)}...` : text);

/** Tools that run commands or checks, by name: `shell.run`, `unity.test`, `scene.verify`. */
export const CHECK_TOOL = /(^|\.)(run|exec|execute|command|test|tests|check|verify|build|lint)$|shell|terminal/;

/**
 * True when a command runs the check so that the command's success means the check passed: the check
 * itself, or a chain joined only by `&&` (`cd api && npm test`). `||`, `;`, pipes and new lines can hide a
 * failure or skip the check, so such commands prove nothing.
 */
export function runsCheck(command: string, check: string): boolean {
	const want = check.trim();
	if (/\|\||;|\n|(?<!\|)\|(?!\|)|`|\$\(/.test(command.replace(/&&/g, ''))) return false;
	return command
		.split('&&')
		.map((part) => part.trim())
		.some((part) => part === want || part.startsWith(`${want} `));
}

/**
 * Required checks count only when a tool call shows them: a check named `npm test` passes when a check
 * tool (a command runner, a test or verify tool) ran exactly that command and returned without an error.
 * Text that only mentions the check, such as a file written with it, proves nothing.
 */
export function checksFromEvents(required: string[], events: Event[], isCheckTool: (tool: string) => boolean = (t) => CHECK_TOOL.test(t)): Check[] {
	const calls = new Map<string, string[]>();
	const checks: Check[] = [];
	for (const e of events) {
		if (e.type !== 'tool_call' || !isCheckTool(e.tool)) continue;
		calls.set(e.callId, Object.values(e.input ?? {}).filter((v): v is string => typeof v === 'string'));
	}
	for (const name of required) {
		const results = events.filter((e) => e.type === 'tool_result' && (calls.get(e.callId) ?? []).some((v) => runsCheck(v, name)));
		const last = results.at(-1);
		checks.push(
			last && last.type === 'tool_result'
				? { name, ok: !last.isError, output: clip(last.output) }
				: { name, ok: false, output: 'No tool call shows this check.' },
		);
	}
	return checks;
}

export interface AgentExecutorOptions {
	agent: Agent;
	name?: string;
	description?: string;
	/** Only checks a tool call shows count (default). False also accepts checks the model reports. */
	strictChecks?: boolean;
	/** Which tools can prove a check. Default: command, test, check and verify tools (`CHECK_TOOL`). */
	isCheckTool?: (tool: string) => boolean;
}

/** Runs a task as a fresh session of an agent on this host, on the model the router chose. */
export function agentExecutor(options: AgentExecutorOptions): Executor {
	const { agent } = options;
	const strict = options.strictChecks ?? true;
	return defineExecutor({
		name: options.name ?? agent.name,
		description: options.description ?? agent.description,
		async execute(context) {
			const routed = agent.provider.model === AUTO_MODEL;
			// A fixed provider can only honor the decision when it is the chosen endpoint's provider; otherwise
			// the task could reach an endpoint its data class does not allow.
			if (!routed && context.decision && context.router && context.router.registry.provider(context.decision.endpoint) !== agent.provider) {
				return {
					ok: false,
					summary: `Not run: the agent's own provider is not the chosen endpoint ${context.decision.endpoint}.`,
					unresolved: ['Give the agent routedProvider, or register its provider as an endpoint.'],
				};
			}
			const session = await agent.createSession({
				title: `${context.plan.id} ${context.task.id}`,
				// Routed: the full key pins the endpoint. Fixed: the chosen model on the agent's own endpoint.
				...(context.decision ? { model: routed ? context.decision.key : context.decision.model } : {}),
			});
			const run = await agent.run(taskPrompt(context), { session, signal: context.signal, ...(context.approve ? { approve: context.approve } : {}) });
			const done = run.events.at(-1);
			if (done?.type === 'done' && done.usage) context.usage(done.usage);
			const report = parseReport(run.text);
			const evidence = run.events
				.filter((e) => e.type === 'tool_result')
				.map((e) => (e.type === 'tool_result' ? `${e.tool}${e.isError ? ' (error)' : ''}: ${clip(e.output, 300)}` : ''));
			const proven = checksFromEvents(context.task.checks ?? [], run.events, options.isCheckTool);
			// Strict: only what a tool call shows. Otherwise a check the model reports fills a check no tool call shows.
			const checks = strict
				? proven
				: [
						...proven.map((p) => (p.ok ? p : (report?.checks?.find((c) => c.name === p.name) ?? p))),
						...(report?.checks ?? []).filter((c) => !proven.some((p) => p.name === c.name)),
					];
			const unresolved = [...(report?.unresolved ?? [])];
			if (run.stopReason !== 'end') unresolved.push(`The agent stopped: ${run.stopReason}.`);
			if (!report) unresolved.push('The agent sent no result report.');
			// Work that changes things needs at least one tool call that did something, whatever the report says.
			const worked = run.events.some((e) => e.type === 'tool_result' && !e.isError);
			const changes = ['action', 'complex'].includes(context.plan.classification.intent) || !!report?.changedFiles?.length;
			if (changes && !worked) unresolved.push('No tool call shows any work.');
			return {
				ok: run.stopReason === 'end' && !!report?.ok && checks.every((c) => c.ok) && (!changes || worked),
				summary: report?.summary || clip(run.text, 400),
				...(report?.changedFiles?.length ? { changedFiles: report.changedFiles } : {}),
				...(evidence.length ? { evidence } : {}),
				...(checks.length ? { checks } : {}),
				...(unresolved.length ? { unresolved } : {}),
			};
		},
	});
}

// Remote execution: send the task, wait for the reply.

const attemptOf = (context: ExecutionContext) => context.task.attempts.at(-1)?.n ?? 1;

/** What goes over the wire: the task and its inputs, never the whole conversation. */
export interface RemoteTaskRequest {
	planId: string;
	/** The attempt number: each attempt is its own record on the other side. */
	attempt: number;
	dataClass: Plan['dataClass'];
	task: Task;
	inputs: Record<string, TaskResult>;
	/** The tier the coordinator chose for the task, for a side that routes on its own. */
	tier?: Tier;
	/** The model the coordinator chose (`ownModel: false`): the other side runs exactly this one or refuses. */
	decision?: RoutingDecision;
}

export interface RemoteTaskReply {
	result: TaskResult;
	usage?: Usage;
}

export interface RemoteExecutorOptions {
	name: string;
	/** The other environment's task server, such as `http://office-pc:53090`. */
	url: string;
	/** Bearer token. It stays on this host; models never see it. */
	token?: string;
	description?: string;
	/** True when the other side chooses its own model. Default true: no local routing. */
	ownModel?: boolean;
	fetch?: typeof fetch;
}

/**
 * Sends a task to another environment and waits for its reply. The other side runs it with its own
 * tools on its own state and keeps its own record, so a repeated send returns the stored reply.
 */
export function remoteExecutor(options: RemoteExecutorOptions): Executor {
	const base = options.url.replace(/\/+$/, '');
	const doFetch = options.fetch ?? fetch;
	const headers = { 'content-type': 'application/json', ...(options.token ? { authorization: `Bearer ${options.token}` } : {}) };
	const fail = async (res: Response) => new Error(`${options.name}: ${res.status} ${clip(await res.text().catch(() => ''), 200)}`);
	return defineExecutor({
		name: options.name,
		description: options.description ?? `Runs tasks on ${base}.`,
		usesModel: options.ownModel === false,
		async execute(context) {
			const body: RemoteTaskRequest = {
				planId: context.plan.id,
				attempt: attemptOf(context),
				dataClass: context.plan.dataClass,
				task: context.task as Task,
				inputs: context.inputs,
				tier: context.task.need?.tier ?? context.plan.classification.tier,
				...(options.ownModel === false && context.decision ? { decision: context.decision } : {}),
			};
			const res = await doFetch(`${base}/v1/tasks`, { method: 'POST', headers, body: JSON.stringify(body), signal: context.signal });
			if (!res.ok) throw await fail(res);
			const reply = (await res.json()) as RemoteTaskReply;
			if (!reply?.result || typeof reply.result.ok !== 'boolean') throw new Error(`${options.name}: the reply has no result`);
			if (reply.usage) context.usage(reply.usage);
			return reply.result;
		},
		async inspect(context) {
			const res = await doFetch(`${base}/v1/tasks/${encodeURIComponent(context.plan.id)}/${encodeURIComponent(context.task.id)}?attempt=${attemptOf(context)}`, {
				headers,
				signal: context.signal,
			});
			if (res.status === 404) return { done: false };
			if (!res.ok) return {};
			const record = (await res.json()) as { state: 'running' | 'interrupted' | 'done'; result?: TaskResult };
			// Done means it ran; whether it succeeded is the result's to say.
			return record.state === 'done' && record.result ? { done: true, result: record.result } : {};
		},
	});
}
