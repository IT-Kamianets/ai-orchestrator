/**
 * The orchestrator owns a request from start to finish: it classifies it, plans complex work, routes
 * each task to a model and an executor, runs independent tasks side by side, retries within limits,
 * and calls a task done only on evidence. Plans are saved after every change, so work resumes after a
 * restart without repeating side effects it cannot check.
 */
import { newId, type Approver } from '@wawjs/ai-core';
import type { ExecutionContext, Executor, Inspection } from './executor.js';
import { findCycle, validatePlan, type Planner } from './planner.js';
import { classify, RoutingError, type Classifier, type Router } from './route.js';
import { MemoryTaskStore, type TaskStore } from './store.js';
import {
	FINAL_STATES,
	type Attempt,
	type DataClass,
	type OrchestratorEvent,
	type Plan,
	type PlanState,
	type RoutingDecision,
	type Task,
	type TaskResult,
	type TaskSpec,
	type TaskState,
} from './types.js';

export interface Limits {
	/** Tasks in one plan, replacements included. Default 12. */
	maxTasks: number;
	/** Tasks running at once. Default 2. */
	maxConcurrent: number;
	/** Tries per task. Default 2. */
	maxAttempts: number;
	/** Time for one attempt. Default 15 minutes. */
	taskTimeoutMs: number;
	/** Times a plan is re-planned after a failure. Default 1. */
	maxReplans: number;
}

export const DEFAULT_LIMITS: Limits = { maxTasks: 12, maxConcurrent: 2, maxAttempts: 2, taskTimeoutMs: 15 * 60_000, maxReplans: 1 };

export interface OrchestratorOptions {
	router: Router;
	executors: Executor[];
	/** The executor of tasks that name none. Default: the first one. */
	defaultExecutor?: string;
	/** Default: plans in memory. Agents pass a FileTaskStore. */
	store?: TaskStore;
	/** Without one, every request is one task. */
	planner?: Planner;
	classifier?: Classifier;
	limits?: Partial<Limits>;
	onEvent?: (event: OrchestratorEvent) => void;
}

export interface StartOptions {
	dataClass?: DataClass;
	origin?: string;
	meta?: Record<string, unknown>;
	/** Skip classification and planning: use these tasks. */
	tasks?: TaskSpec[];
	signal?: AbortSignal;
}

export interface RunOptions {
	approve?: Approver;
	signal?: AbortSignal;
}

const now = () => new Date().toISOString();
const errorText = (e: unknown) => (e instanceof Error ? e.message : String(e));
const isFinal = (s: TaskState) => FINAL_STATES.includes(s);

class Interrupted extends Error {}

/** An attempt for events: its error text may quote the task, so events only say that there was one. */
const eventAttempt = (attempt: Attempt): Attempt => {
	const { error, ...rest } = attempt;
	return error ? { ...rest, error: 'failed (see the plan)' } : { ...rest };
};

export class Orchestrator {
	readonly router: Router;
	readonly store: TaskStore;
	readonly limits: Limits;
	readonly #executors = new Map<string, Executor>();
	readonly #default: string;
	readonly #options: OrchestratorOptions;
	readonly #running = new Map<string, AbortController>();
	/** Locks held by running tasks of every plan, so two plans never hold the same lock at once. */
	readonly #held = new Set<string>();
	#released: (() => void)[] = [];

	constructor(options: OrchestratorOptions) {
		if (!options.executors?.length) throw new Error('orchestrator: at least one executor is required');
		for (const e of options.executors) {
			if (this.#executors.has(e.name)) throw new Error(`orchestrator: two executors are named ${e.name}`);
			this.#executors.set(e.name, e);
		}
		this.#default = options.defaultExecutor ?? options.executors[0]!.name;
		if (!this.#executors.has(this.#default)) throw new Error(`orchestrator: no executor ${this.#default}`);
		this.router = options.router;
		this.store = options.store ?? new MemoryTaskStore();
		this.limits = { ...DEFAULT_LIMITS, ...options.limits };
		this.#options = options;
	}

	#emit(event: OrchestratorEvent) {
		try {
			this.#options.onEvent?.(event);
		} catch {
			// a listener never breaks the run
		}
	}

	#task(spec: TaskSpec): Task {
		const at = now();
		return { ...spec, dependsOn: spec.dependsOn ?? [], state: 'pending', attempts: [], createdAt: at, updatedAt: at };
	}

	/** Classifies a request and writes its plan. Complex requests go to the planner. */
	async start(prompt: string, options: StartOptions = {}): Promise<Plan> {
		const classification = await classify(prompt, this.#options.classifier);
		const dataClass = options.dataClass ?? 'internal';
		const at = now();
		const plan: Plan = {
			id: newId('plan'),
			prompt,
			...(options.origin ? { origin: options.origin } : {}),
			dataClass,
			classification,
			state: 'planning',
			tasks: [],
			replans: 0,
			createdAt: at,
			updatedAt: at,
			...(options.meta ? { meta: options.meta } : {}),
		};
		await this.#plan(plan, options.tasks, options.signal);
		return plan;
	}

	/**
	 * Fills the tasks of a plan in the planning state: the given tasks, the planner's for complex requests, or one
	 * task for the whole request. Called by start, and by run for a plan a restart left in planning.
	 */
	async #plan(plan: Plan, given?: TaskSpec[], signal?: AbortSignal) {
		let specs = given;
		if (!specs && plan.classification.intent === 'complex' && this.#options.planner) {
			await this.#save(plan);
			try {
				specs = await this.#options.planner.plan({
					prompt: plan.prompt,
					classification: plan.classification,
					dataClass: plan.dataClass,
					...(plan.origin ? { origin: plan.origin } : {}),
					executors: [...this.#executors.values()].map((e) => ({ name: e.name, ...(e.description ? { description: e.description } : {}) })),
					maxTasks: this.limits.maxTasks,
					...(signal ? { signal } : {}),
				});
			} catch {
				specs = undefined; // fall back to one task rather than failing the request
			}
		}
		specs ??= [{ id: 't1', title: plan.prompt.split('\n')[0]!.slice(0, 80), objective: plan.prompt, need: { tier: plan.classification.tier } }];
		const errors = validatePlan(specs, { executors: [...this.#executors.keys()], maxTasks: this.limits.maxTasks });
		if (errors.length) throw new Error(`orchestrator: invalid plan: ${errors.join(' ')}`);
		plan.tasks = specs.map((s) => this.#task(s));
		plan.state = 'running';
		await this.#save(plan);
		this.#emit({ type: 'plan', planId: plan.id, state: plan.state });
	}

	/** Starts a request and runs it to the end. */
	async handle(prompt: string, options: StartOptions & RunOptions = {}): Promise<Plan> {
		const plan = await this.start(prompt, options);
		return this.run(plan.id, options);
	}

	async get(planId: string): Promise<Plan | undefined> {
		return this.store.get(planId);
	}

	/** Plans that have not finished, such as ones a restart interrupted. */
	async unfinished(): Promise<Plan[]> {
		return (await this.store.list()).filter((p) => p.state === 'running' || p.state === 'planning');
	}

	/** Stops a running plan. Running attempts are aborted; waiting tasks are cancelled. */
	async cancel(planId: string): Promise<void> {
		const controller = this.#running.get(planId);
		if (controller) {
			controller.abort(new Interrupted('cancelled'));
			return;
		}
		const plan = await this.store.get(planId);
		if (!plan) return;
		for (const t of plan.tasks) if (!isFinal(t.state)) this.#set(plan, t, 'cancelled', 'Cancelled.');
		plan.state = 'cancelled';
		await this.#save(plan);
	}

	/** Sends a failed or blocked task back to the queue, such as after the user checked its effect. */
	async retry(planId: string, taskId: string): Promise<Plan> {
		const plan = await this.#load(planId);
		const task = plan.tasks.find((t) => t.id === taskId);
		if (!task) throw new Error(`orchestrator: no task ${taskId} in ${planId}`);
		task.state = 'pending';
		delete task.note;
		task.updatedAt = now();
		for (const t of plan.tasks) if (t.state === 'blocked' && !t.attempts.length) t.state = 'pending';
		plan.state = 'running';
		await this.#save(plan);
		return plan;
	}

	async #load(planId: string): Promise<Plan> {
		const plan = await this.store.get(planId);
		if (!plan) throw new Error(`orchestrator: no plan ${planId}`);
		return plan;
	}

	async #save(plan: Plan) {
		plan.updatedAt = now();
		await this.store.save(plan);
	}

	#set(plan: Plan, task: Task, state: TaskState, note?: string) {
		task.state = state;
		task.updatedAt = now();
		if (note) task.note = note;
		else delete task.note;
		// Notes may quote results or prompts: they stay in the plan, events carry only the state.
		this.#emit({ type: 'task', planId: plan.id, taskId: task.id, state });
	}

	#context(plan: Plan, task: Task, signal: AbortSignal, attempt: Attempt, approve?: Approver, decision?: RoutingDecision): ExecutionContext {
		const inputs: Record<string, TaskResult> = {};
		for (const d of task.dependsOn) {
			const dep = plan.tasks.find((t) => t.id === d);
			if (dep?.result) inputs[d] = dep.result;
		}
		const wrapped: Approver | undefined = approve
			? async (request) => {
					this.#set(plan, task, 'awaiting_approval', request.summary);
					await this.#save(plan);
					try {
						return await approve(request);
					} finally {
						this.#set(plan, task, 'running');
						await this.#save(plan);
					}
				}
			: undefined;
		return {
			plan: structuredClone(plan),
			task: structuredClone(task),
			inputs,
			...(decision ? { decision } : {}),
			router: this.router,
			signal,
			...(wrapped ? { approve: wrapped } : {}),
			usage: (u) => {
				attempt.usage = { inputTokens: (attempt.usage?.inputTokens ?? 0) + u.inputTokens, outputTokens: (attempt.usage?.outputTokens ?? 0) + u.outputTokens };
			},
		};
	}

	/**
	 * Looks at tasks a restart left running. The executor's inspect tells whether the work happened;
	 * without it only idempotent tasks run again, the rest wait for the user (retry).
	 */
	async #recover(plan: Plan, signal: AbortSignal) {
		for (const task of plan.tasks) {
			if (task.state !== 'running' && task.state !== 'awaiting_approval') continue;
			const last = task.attempts.at(-1);
			if (last && !last.outcome) {
				last.outcome = 'interrupted';
				last.endedAt = now();
			}
			const executor = this.#executors.get(task.executor ?? this.#default);
			const placeholder: Attempt = { n: 0, executor: executor?.name ?? '', startedAt: now() };
			const found: Inspection = executor?.inspect ? await executor.inspect(this.#context(plan, task, signal, placeholder)).catch(() => ({})) : {};
			if (found.done === undefined && task.idempotent) found.done = false;
			this.#applyInspection(plan, task, found, task.maxAttempts ?? this.limits.maxAttempts, 'Interrupted and its effect cannot be checked. Check it, then retry the task.');
		}
	}

	/** Runs a plan until every task is final. Call it again after a restart to resume. */
	async run(planId: string, options: RunOptions = {}): Promise<Plan> {
		if (this.#running.has(planId)) throw new Error(`orchestrator: plan ${planId} is already running`);
		// Reserved before the first await, so a second run of the same plan cannot slip in while it loads.
		const controller = new AbortController();
		this.#running.set(planId, controller);
		const signal = options.signal ? AbortSignal.any([options.signal, controller.signal]) : controller.signal;
		let plan: Plan;
		try {
			plan = await this.#load(planId);
		} catch (error) {
			this.#running.delete(planId);
			throw error;
		}
		if (plan.state !== 'running' && plan.state !== 'planning') {
			this.#running.delete(planId);
			return plan;
		}
		try {
			// A restart during planning left no tasks: plan again from the stored request.
			if (plan.state === 'planning' || !plan.tasks.length) {
				plan.state = 'planning';
				await this.#plan(plan, undefined, signal);
			}
			await this.#recover(plan, signal);
			await this.#save(plan);
			await this.#loop(plan, signal, options.approve);
		} finally {
			this.#running.delete(planId);
		}
		plan.state = this.#planState(plan);
		await this.#save(plan);
		this.#emit({ type: 'plan', planId: plan.id, state: plan.state });
		return plan;
	}

	#planState(plan: Plan): PlanState {
		const states = plan.tasks.map((t) => t.state);
		if (!states.length) return 'blocked'; // a plan with no work never reports success
		if (states.every((s) => s === 'succeeded')) return 'succeeded';
		if (states.includes('cancelled')) return 'cancelled';
		if (states.includes('failed')) return 'failed';
		if (states.every(isFinal)) return 'blocked';
		return 'running';
	}

	async #loop(plan: Plan, signal: AbortSignal, approve?: Approver) {
		const active = new Map<string, Promise<void>>();
		const held = this.#held;
		for (;;) {
			if (signal.aborted) {
				await Promise.allSettled(active.values());
				for (const t of plan.tasks) if (!isFinal(t.state)) this.#set(plan, t, 'cancelled', 'Cancelled.');
				return;
			}
			// A task whose dependency ended badly can never run.
			for (const t of plan.tasks) {
				if (t.state !== 'pending') continue;
				const bad = t.dependsOn.map((d) => plan.tasks.find((x) => x.id === d)).find((d) => d && isFinal(d.state) && d.state !== 'succeeded');
				if (bad) this.#set(plan, t, 'blocked', `Depends on ${bad.id}, which ${bad.state === 'failed' ? 'failed' : `is ${bad.state}`}.`);
			}
			const ready = plan.tasks.filter(
				(t) =>
					t.state === 'pending' &&
					!active.has(t.id) &&
					t.dependsOn.every((d) => plan.tasks.find((x) => x.id === d)?.state === 'succeeded') &&
					!(t.locks ?? []).some((l) => held.has(l)),
			);
			for (const task of ready) {
				if (active.size >= this.limits.maxConcurrent) break;
				if ((task.locks ?? []).some((l) => held.has(l))) continue;
				for (const l of task.locks ?? []) held.add(l);
				const job = this.#attempt(plan, task, signal, approve).finally(() => {
					for (const l of task.locks ?? []) held.delete(l);
					active.delete(task.id);
					this.#release();
				});
				active.set(task.id, job);
			}
			// Tasks that could run but wait for a lock another plan holds.
			const waiting = plan.tasks.some(
				(t) =>
					t.state === 'pending' &&
					!active.has(t.id) &&
					t.dependsOn.every((d) => plan.tasks.find((x) => x.id === d)?.state === 'succeeded') &&
					(t.locks ?? []).some((l) => held.has(l)),
			);
			if (!active.size && !waiting) {
				if (await this.#replan(plan, signal)) continue;
				return;
			}
			await Promise.race([...active.values(), ...(waiting ? [this.#nextRelease(signal)] : [])]);
		}
	}

	/** Wakes plans waiting for a lock. */
	#release() {
		const waiters = this.#released;
		this.#released = [];
		for (const wake of waiters) wake();
	}

	/** Resolves when any task releases its locks, or when the signal aborts. */
	#nextRelease(signal: AbortSignal): Promise<void> {
		return new Promise((resolve) => {
			if (signal.aborted) return resolve();
			const done = () => {
				signal.removeEventListener('abort', done);
				resolve();
			};
			this.#released.push(done);
			signal.addEventListener('abort', done, { once: true });
		});
	}

	async #attempt(plan: Plan, task: Task, signal: AbortSignal, approve?: Approver): Promise<void> {
		const executor = this.#executors.get(task.executor ?? this.#default)!;
		const maxAttempts = task.maxAttempts ?? this.limits.maxAttempts;
		let decision: RoutingDecision | undefined;
		if (executor.usesModel !== false) {
			const failedModels = task.attempts.filter((a) => a.outcome === 'failed' && a.endpoint).map((a) => `${a.endpoint}/${a.model}`);
			try {
				decision = this.router.select({
					...task.need,
					tier: task.need?.tier ?? plan.classification.tier,
					dataClass: plan.dataClass,
					...(plan.origin ? { origin: plan.origin } : {}),
					exclude: [...(task.need?.exclude ?? []), ...failedModels],
				});
			} catch (error) {
				// The models that failed may be the only ones: try them again before giving up.
				try {
					decision = this.router.select({ ...task.need, tier: task.need?.tier ?? plan.classification.tier, dataClass: plan.dataClass, ...(plan.origin ? { origin: plan.origin } : {}) });
				} catch {
					this.#set(plan, task, 'blocked', error instanceof RoutingError ? error.message : errorText(error));
					await this.#save(plan);
					return;
				}
			}
			this.#emit({ type: 'route', planId: plan.id, taskId: task.id, decision });
		}
		// Counted on its endpoint from now on, so the next task scheduled in this pass goes elsewhere.
		const unreserve = decision ? this.router.registry.reserve(decision.endpoint) : () => {};
		try {
			const attempt: Attempt = {
				n: task.attempts.length + 1,
				executor: executor.name,
				startedAt: now(),
				...(decision ? { model: decision.model, endpoint: decision.endpoint, device: decision.device } : {}),
			};
			task.attempts.push(attempt);
			this.#set(plan, task, 'running');
			await this.#save(plan);
			this.#emit({ type: 'attempt', planId: plan.id, taskId: task.id, attempt: eventAttempt(attempt) });

			const taskSignal = AbortSignal.any([signal, AbortSignal.timeout(this.limits.taskTimeoutMs)]);
			const context = this.#context(plan, task, taskSignal, attempt, approve, decision);
			let result: TaskResult | undefined;
			let thrown: unknown;
			try {
				result = await executor.execute(context);
				const extra = (await executor.verify?.(context, result)) ?? [];
				if (extra.length) result = { ...result, checks: [...(result.checks ?? []), ...extra] };
				if (result.checks?.some((c) => !c.ok)) result = { ...result, ok: false };
			} catch (error) {
				thrown = error;
				// A verify that throws never confirmed the result: it is not a success.
				if (result) result = { ...result, ok: false, unresolved: [...(result.unresolved ?? []), `Verification failed: ${errorText(error)}`] };
			}
			attempt.endedAt = now();
			attempt.ms = Date.parse(attempt.endedAt) - Date.parse(attempt.startedAt);

			if (signal.aborted) {
				attempt.outcome = 'cancelled';
				if (result) task.result = result;
				this.#set(plan, task, 'cancelled', 'Cancelled.');
			} else if (result?.ok && !thrown) {
				attempt.outcome = 'succeeded';
				task.result = result;
				this.#set(plan, task, 'succeeded');
			} else {
				attempt.outcome = 'failed';
				attempt.error = thrown ? errorText(thrown) : (result?.unresolved?.[0] ?? result?.summary ?? 'failed');
				if (result) task.result = result;
				await this.#afterFailure(plan, task, executor, context, thrown, maxAttempts);
			}
			await this.#save(plan);
			this.#emit({ type: 'attempt', planId: plan.id, taskId: task.id, attempt: eventAttempt(attempt) });
		} finally {
			unreserve();
		}
	}

	/**
	 * A clean failed result may run again. A thrown error (timeout, lost reply) may have left changes:
	 * inspect first, or rerun only an idempotent task.
	 */
	async #afterFailure(plan: Plan, task: Task, executor: Executor, context: ExecutionContext, thrown: unknown, maxAttempts: number) {
		if (thrown && executor.inspect) {
			// The attempt's signal may have fired (a timeout): inspect gets its own.
			const found: Inspection = await executor.inspect({ ...context, signal: AbortSignal.timeout(60_000) }).catch(() => ({}));
			// Inspect could not tell: an idempotent task may still run again, as after a restart.
			if (found.done === undefined && task.idempotent) found.done = false;
			this.#applyInspection(plan, task, found, maxAttempts, `Failed with ${errorText(thrown)} and its effect cannot be checked. Check it, then retry the task.`);
			return;
		} else if (thrown && !task.idempotent) {
			this.#set(plan, task, 'blocked', `Failed with ${errorText(thrown)} and its effect cannot be checked. Check it, then retry the task.`);
			return;
		}
		if (task.attempts.length < maxAttempts) this.#set(plan, task, 'pending', `Attempt ${task.attempts.length} failed; trying again.`);
		else this.#set(plan, task, 'failed', task.result?.summary ?? errorText(thrown));
	}

	/**
	 * Acts on what inspect found. Done with a passing result: succeeded. Done with a failed result, or not
	 * done: one more attempt if the limit allows. Unknown: blocked until the user checks it.
	 */
	#applyInspection(plan: Plan, task: Task, found: Inspection, maxAttempts: number, unknown: string) {
		if (found.done === undefined) return this.#set(plan, task, 'blocked', unknown);
		if (found.done && found.result) task.result = found.result;
		const passed = found.done && (!found.result || (found.result.ok && !(found.result.checks ?? []).some((c) => !c.ok)));
		if (passed) {
			task.result ??= { ok: true, summary: 'The work was done although the reply was lost.' };
			const last = task.attempts.at(-1);
			if (last) last.outcome = 'succeeded';
			return this.#set(plan, task, 'succeeded');
		}
		if (task.attempts.length < maxAttempts) return this.#set(plan, task, 'pending', found.done ? 'It ran and failed; trying again.' : 'It did not run; trying again.');
		return this.#set(plan, task, 'failed', task.result?.summary ?? 'It did not finish.');
	}

	/** Asks the planner for replacements of failed tasks, within the replan limit. */
	async #replan(plan: Plan, signal: AbortSignal): Promise<boolean> {
		const planner = this.#options.planner;
		const failed = plan.tasks.find((t) => t.state === 'failed' && !t.note?.startsWith('Replaced'));
		if (!planner?.replan || !failed || plan.replans >= this.limits.maxReplans || signal.aborted) return false;
		plan.replans++;
		const room = this.limits.maxTasks - plan.tasks.length;
		let specs: TaskSpec[] = [];
		if (room > 0) {
			specs = await planner
				.replan({
					prompt: plan.prompt,
					classification: plan.classification,
					dataClass: plan.dataClass,
					...(plan.origin ? { origin: plan.origin } : {}),
					executors: [...this.#executors.values()].map((e) => ({ name: e.name, ...(e.description ? { description: e.description } : {}) })),
					maxTasks: room,
					failed,
					done: plan.tasks.filter((t) => t.state === 'succeeded'),
					signal,
				})
				.catch(() => []);
		}
		const prefix = `r${plan.replans}-`;
		specs = specs.map((s) => ({
			...s,
			id: `${prefix}${s.id}`,
			dependsOn: (s.dependsOn ?? []).map((d) => (specs.some((x) => x.id === d) ? `${prefix}${d}` : d)),
		}));
		const existing = plan.tasks.map((t) => t.id);
		if (!specs.length || validatePlan(specs, { executors: [...this.#executors.keys()], maxTasks: room, existing }).length) {
			await this.#save(plan);
			return false;
		}
		const ids = specs.map((s) => s.id);
		const ends = ids.filter((id) => !specs.some((s) => s.dependsOn?.includes(id)));
		// Tasks that waited on the failed one will wait on its replacements. Check the whole graph first: a
		// replacement that depends on one of those tasks would make a cycle nothing can run.
		const rewired = (t: { dependsOn: string[] }) => (t.dependsOn.includes(failed.id) ? [...t.dependsOn.filter((d) => d !== failed.id), ...ends] : t.dependsOn);
		const graph = [...plan.tasks.map((t) => ({ id: t.id, dependsOn: rewired(t) })), ...specs.map((s) => ({ id: s.id, dependsOn: s.dependsOn ?? [] }))];
		if (findCycle(graph).length) {
			await this.#save(plan);
			return false;
		}
		plan.tasks.push(...specs.map((s) => this.#task(s)));
		failed.note = `Replaced by ${ids.join(', ')}. ${failed.note ?? ''}`.trim();
		for (const t of plan.tasks) t.dependsOn = rewired(t);
		// Every task blocked only by a dependency goes back to the queue; the loop blocks it again if a dependency
		// is still bad. Tasks blocked by their own run keep waiting for the user.
		for (const t of plan.tasks) if (t.state === 'blocked' && !t.attempts.length && t.note?.startsWith('Depends on ')) this.#set(plan, t, 'pending');
		await this.#save(plan);
		return true;
	}
}

export function createOrchestrator(options: OrchestratorOptions): Orchestrator {
	return new Orchestrator(options);
}

/** A short text report of a plan for the user: what was done, checked and left. */
export function report(plan: Plan): string {
	const mark: Record<TaskState, string> = {
		succeeded: '[x]',
		failed: '[!]',
		blocked: '[-]',
		cancelled: '[-]',
		pending: '[ ]',
		running: '[~]',
		awaiting_approval: '[?]',
	};
	const lines = [`Plan ${plan.id}: ${plan.state}`];
	for (const t of plan.tasks) {
		const last = t.attempts.at(-1);
		const where = last?.model ? ` (${last.model} on ${last.endpoint})` : '';
		lines.push(`${mark[t.state]} ${t.id}. ${t.title}${where}: ${t.result?.summary ?? t.note ?? t.state}`);
		for (const c of t.result?.checks ?? []) lines.push(`    ${c.ok ? 'passed' : 'FAILED'}: ${c.name}`);
		for (const u of t.result?.unresolved ?? []) lines.push(`    left: ${u}`);
		if (t.state !== 'succeeded' && t.note && t.result) lines.push(`    ${t.note}`);
	}
	return lines.join('\n');
}
