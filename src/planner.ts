/**
 * Planners turn a complex request into tasks. The model planner asks a strong model for a JSON plan;
 * the orchestrator validates it in code before anything runs.
 */
import { validate, type JsonSchema } from '@wawjs/ai-core';
import type { Router } from './route.js';
import { TIERS, type Classification, type DataClass, type Task, type TaskSpec, type Tier } from './types.js';

export interface PlannerInput {
	prompt: string;
	classification: Classification;
	dataClass: DataClass;
	origin?: string;
	/** The executors tasks may name. */
	executors: { name: string; description?: string }[];
	maxTasks: number;
	signal?: AbortSignal;
}

export interface ReplanInput extends PlannerInput {
	failed: Task;
	done: Task[];
}

export interface Planner {
	plan(input: PlannerInput): Promise<TaskSpec[]>;
	/** Replacement tasks for a task that failed for good. Empty when nothing else can be tried. */
	replan?(input: ReplanInput): Promise<TaskSpec[]>;
}

export const TASK_SPEC_SCHEMA: JsonSchema = {
	type: 'object',
	properties: {
		tasks: {
			type: 'array',
			items: {
				type: 'object',
				properties: {
					id: { type: 'string' },
					title: { type: 'string' },
					objective: { type: 'string' },
					dependsOn: { type: 'array', items: { type: 'string' } },
					expected: { type: 'string' },
					context: { type: 'array', items: { type: 'string' } },
					executor: { type: 'string' },
					tier: { type: 'string', enum: [...TIERS] },
					capabilities: { type: 'array', items: { type: 'string' } },
					checks: { type: 'array', items: { type: 'string' } },
					locks: { type: 'array', items: { type: 'string' } },
				},
				required: ['id', 'title', 'objective'],
			},
		},
	},
	required: ['tasks'],
};

/** Checks a plan in code: unique IDs, known dependencies and executors, no cycles, a size limit. */
export function validatePlan(specs: TaskSpec[], options: { executors: string[]; maxTasks: number; existing?: string[] }): string[] {
	const errors: string[] = [];
	if (!specs.length) errors.push('The plan has no tasks.');
	if (specs.length > options.maxTasks) errors.push(`The plan has ${specs.length} tasks; the limit is ${options.maxTasks}.`);
	const ids = new Set(options.existing ?? []);
	for (const s of specs) {
		if (!/^[\w.-]{1,40}$/.test(s.id)) errors.push(`Task id "${s.id}" must be 1 to 40 letters, digits, dots, dashes or underscores.`);
		if (ids.has(s.id)) errors.push(`Two tasks are named ${s.id}.`);
		ids.add(s.id);
		if (!s.objective?.trim()) errors.push(`Task ${s.id} has no objective.`);
		if (s.executor && !options.executors.includes(s.executor)) errors.push(`Task ${s.id} names an unknown executor ${s.executor}.`);
	}
	for (const s of specs) for (const d of s.dependsOn ?? []) if (!ids.has(d)) errors.push(`Task ${s.id} depends on unknown task ${d}.`);
	const cycle = findCycle(specs.map((s) => ({ id: s.id, dependsOn: s.dependsOn ?? [] })));
	if (cycle.length) errors.push(`The plan has a dependency cycle among: ${cycle.join(', ')}.`);
	return errors;
}

/** The ids caught in a dependency cycle, or none. Dependencies outside the list are taken as met. */
export function findCycle(tasks: { id: string; dependsOn: string[] }[]): string[] {
	// Repeatedly take tasks whose dependencies are all taken.
	const deps = new Map(tasks.map((t) => [t.id, new Set(t.dependsOn.filter((d) => tasks.some((x) => x.id === d)))]));
	let progress = true;
	while (progress && deps.size) {
		progress = false;
		for (const [id, set] of deps) {
			if ([...set].every((d) => !deps.has(d))) {
				deps.delete(id);
				progress = true;
			}
		}
	}
	return [...deps.keys()];
}

/** Reads `{ tasks: [...] }` from a model answer and turns it into task specs. */
export function parsePlan(text: string): { specs?: TaskSpec[]; errors: string[] } {
	const fenced = /```(?:json)?\s*([\s\S]*?)```/.exec(text)?.[1];
	const raw = fenced ?? text.slice(text.indexOf('{'), text.lastIndexOf('}') + 1);
	let value: unknown;
	try {
		value = JSON.parse(raw);
	} catch {
		return { errors: ['The answer is not JSON.'] };
	}
	const errors = validate(TASK_SPEC_SCHEMA, value, 'plan');
	if (errors.length) return { errors };
	const tasks = (value as { tasks: Array<Record<string, unknown>> }).tasks;
	return {
		errors: [],
		specs: tasks.map((t) => {
			const spec: TaskSpec = { id: String(t.id), title: String(t.title), objective: String(t.objective) };
			if (Array.isArray(t.dependsOn)) spec.dependsOn = t.dependsOn as string[];
			if (typeof t.expected === 'string') spec.expected = t.expected;
			if (Array.isArray(t.context)) spec.context = t.context as string[];
			if (typeof t.executor === 'string') spec.executor = t.executor;
			if (Array.isArray(t.checks)) spec.checks = t.checks as string[];
			if (Array.isArray(t.locks)) spec.locks = t.locks as string[];
			if (t.tier || t.capabilities) {
				spec.need = {
					...(t.tier ? { tier: t.tier as Tier } : {}),
					...(Array.isArray(t.capabilities) ? { capabilities: t.capabilities as string[] } : {}),
				};
			}
			return spec;
		}),
	};
}

const PLANNER_SYSTEM = `You plan technical work for an agent team. Split the request into the fewest tasks that can each be done and checked on their own.
Answer with one JSON block and nothing else:
{"tasks": [{"id": "t1", "title": "short title", "objective": "what to achieve", "dependsOn": [], "expected": "the result", "context": ["files or ids to read"], "executor": "name", "tier": "small|medium|large", "checks": ["a command or read-back that proves it"], "locks": ["file, repository or scene it changes"]}]}
Rules: a task depends on another only when it needs its result. Tasks that change the same files, repository or scene share a lock. Use tier small for simple well-bounded steps and large only for design or review. Every task that changes something has a check.`;

export interface ModelPlannerOptions {
	router: Router;
	/** Default large: planning is where a strong model pays off. */
	tier?: Tier;
	/** Tries when the plan does not validate. Default 2. */
	tries?: number;
}

/** Asks a strong model for a plan, feeding validation errors back once before giving up. */
export function modelPlanner(options: ModelPlannerOptions): Planner {
	const ask = async (input: PlannerInput, request: string, existing?: string[]): Promise<TaskSpec[]> => {
		const decision = options.router.select({
			capabilities: ['chat'],
			tier: options.tier ?? 'large',
			dataClass: input.dataClass,
			...(input.origin ? { origin: input.origin } : {}),
		});
		const provider = options.router.registry.provider(decision.endpoint);
		const executors = input.executors.map((e) => `- ${e.name}${e.description ? `: ${e.description}` : ''}`).join('\n');
		const system = `${PLANNER_SYSTEM}\nAt most ${input.maxTasks} tasks. Executors:\n${executors}`;
		let feedback = '';
		let lastErrors: string[] = [];
		for (let i = 0; i < (options.tries ?? 2); i++) {
			const release = options.router.registry.acquire(decision.endpoint);
			let text = '';
			try {
				const now = new Date().toISOString();
				for await (const chunk of provider.chat({
					system,
					model: decision.model,
					tools: [],
					messages: [{ id: `m${i}`, role: 'user', createdAt: now, content: [{ type: 'text', text: request + feedback }] }],
					...(input.signal ? { signal: input.signal } : {}),
				})) {
					if (chunk.type === 'text') text += chunk.delta;
				}
				release({ ok: true });
			} catch (error) {
				release({ ok: false, error: error instanceof Error ? error.message : String(error) });
				throw error;
			}
			const parsed = parsePlan(text);
			const errors = parsed.specs
				? validatePlan(parsed.specs, { executors: input.executors.map((e) => e.name), maxTasks: input.maxTasks, ...(existing ? { existing } : {}) })
				: parsed.errors;
			if (parsed.specs && !errors.length) return parsed.specs;
			lastErrors = errors;
			feedback = `\n\nYour last plan was rejected:\n${errors.map((e) => `- ${e}`).join('\n')}\nSend a corrected plan.`;
		}
		throw new Error(`The planner gave no valid plan: ${lastErrors.join(' ')}`);
	};
	return {
		plan: (input) => ask(input, input.prompt),
		// A replacement may build on the tasks that are done.
		replan: (input) =>
			ask(
				input,
				[
					`Original request: ${input.prompt}`,
					'',
					'Done so far:',
					...input.done.map((t) => `- ${t.id}: ${t.result?.summary ?? t.title}`),
					'',
					`This task failed: ${input.failed.id} (${input.failed.title}): ${input.failed.objective}`,
					`Why: ${input.failed.note ?? input.failed.result?.summary ?? 'unknown'}`,
					...(input.failed.result?.unresolved ?? []).map((u) => `- ${u}`),
					'',
					'Plan only the replacement tasks for the failed one, with new ids. They may depend on the tasks done so far. Answer {"tasks": []} if it cannot be done another way.',
				].join('\n'),
				input.done.map((t) => t.id),
			).catch(() => []),
	};
}
