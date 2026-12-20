/**
 * Tools that let an agent use the orchestrator, and plan.set / plan.done with the same names and
 * inputs as wawCode's, kept in the local task store so they survive a restart.
 */
import { defineTool, type Approver, type Tool } from '@wawjs/ai-core';
import { report, type Orchestrator } from './orchestrator.js';
import type { TaskStore } from './store.js';
import type { Plan } from './types.js';

export interface OrchestratorToolsOptions {
	/** Data class of delegated requests. Default `internal`. */
	dataClass?: Plan['dataClass'];
	origin?: string;
}

/**
 * tasks.delegate hands a large request to the orchestrator, which plans it and runs every step with
 * the agent's own tools, so their approvals still apply. tasks.status reads a plan.
 */
export function orchestratorTools(orchestrator: Orchestrator, options: OrchestratorToolsOptions = {}): Tool[] {
	return [
		defineTool<{ request: string }>({
			name: 'tasks.delegate',
			description:
				'Hands a large technical request to the task orchestrator: it plans the steps, runs each on a suitable model with checks, and reports what was done and what is left. Use it for work with several dependent steps; do small changes yourself.',
			input: {
				type: 'object',
				properties: { request: { type: 'string', description: 'The whole request with the context the steps need.' } },
				required: ['request'],
				additionalProperties: false,
			},
			// The steps run tools that ask for approval themselves.
			access: ['read'],
			run: async ({ request }, context) => {
				// ai-core 0.5 passes the turn's approver; older versions refuse privileged steps.
				const approve = (context as { approve?: Approver }).approve;
				const plan = await orchestrator.handle(request, {
					dataClass: options.dataClass ?? 'internal',
					...(options.origin ? { origin: options.origin } : {}),
					meta: { sessionId: context.sessionId },
					...(context.signal ? { signal: context.signal } : {}),
					...(approve ? { approve } : {}),
				});
				return { output: report(plan), isError: plan.state !== 'succeeded' };
			},
		}),
		defineTool<{ planId?: string }>({
			name: 'tasks.status',
			description: 'Shows a delegated plan and its tasks. Without a plan ID, lists the unfinished plans.',
			input: { type: 'object', properties: { planId: { type: 'string' } }, additionalProperties: false },
			access: ['read'],
			run: async ({ planId }) => {
				if (planId) {
					const plan = await orchestrator.get(planId);
					return plan ? report(plan) : { output: `No plan ${planId}.`, isError: true };
				}
				const open = await orchestrator.unfinished();
				return open.length ? open.map((p) => `${p.id}: ${p.state}, ${p.tasks.length} tasks`).join('\n') : 'No unfinished plans.';
			},
		}),
	];
}

const MAX_STEPS = 12;

const sessionPlanId = (sessionId: string) => `session-${sessionId.replace(/[^\w.-]/g, '_')}`.slice(0, 100);

function show(plan: Plan): string {
	const lines = plan.tasks.map((t, i) => `${t.state === 'succeeded' ? '[x]' : '[ ]'} ${i + 1}. ${t.title}`);
	const current = plan.tasks.findIndex((t) => t.state !== 'succeeded');
	return current < 0
		? `${lines.join('\n')}\nAll steps are done. Report the result.`
		: `${lines.join('\n')}\nNow do only step ${current + 1}, check it, then call plan.done.`;
}

/**
 * plan.set and plan.done, compatible with wawCode's tools, kept in the task store. Each step is a
 * task of the session's plan, so the orchestrator, apps and a restart see the same list.
 */
export function planTools(store: TaskStore): Tool[] {
	return [
		defineTool<{ steps: string[] }>({
			name: 'plan.set',
			description:
				'Writes the plan of a large task as 3 to 7 small steps (one change plus its check each). Call it first when a task needs more than about three edits or touches several files. It replaces any earlier plan of this session.',
			input: {
				type: 'object',
				properties: { steps: { type: 'array', items: { type: 'string' }, description: 'The steps, in order, each short and concrete.' } },
				required: ['steps'],
				additionalProperties: false,
			},
			access: ['read'],
			run: async ({ steps }, { sessionId }) => {
				const clean = steps.map((s) => String(s).trim()).filter(Boolean).slice(0, MAX_STEPS);
				if (!clean.length) return { output: 'Give at least one step.', isError: true };
				const at = new Date().toISOString();
				const plan: Plan = {
					id: sessionPlanId(sessionId),
					prompt: clean.join('\n'),
					dataClass: 'internal',
					classification: { intent: 'complex', confidence: 1, tier: 'medium', reason: 'plan.set' },
					state: 'running',
					tasks: clean.map((text, i) => ({
						id: `s${i + 1}`,
						title: text,
						objective: text,
						dependsOn: i ? [`s${i}`] : [],
						state: 'pending',
						attempts: [],
						createdAt: at,
						updatedAt: at,
					})),
					replans: 0,
					createdAt: at,
					updatedAt: at,
					meta: { sessionId, source: 'plan.set' },
				};
				await store.save(plan);
				return show(plan);
			},
		}),
		defineTool<{ note?: string }>({
			name: 'plan.done',
			description: 'Marks the current step of the plan as finished and shows the next one. Call it after each step, once its check passed, and never start the next step before.',
			input: { type: 'object', properties: { note: { type: 'string', description: 'One line: what was done.' } }, additionalProperties: false },
			access: ['read'],
			run: async ({ note }, { sessionId }) => {
				const plan = await store.get(sessionPlanId(sessionId));
				if (!plan) return { output: 'There is no plan yet. Call plan.set first.', isError: true };
				const current = plan.tasks.find((t) => t.state !== 'succeeded');
				if (current) {
					current.state = 'succeeded';
					current.updatedAt = new Date().toISOString();
					current.result = { ok: true, summary: note?.trim() || current.title };
				}
				if (plan.tasks.every((t) => t.state === 'succeeded')) plan.state = 'succeeded';
				plan.updatedAt = new Date().toISOString();
				await store.save(plan);
				return show(plan);
			},
		}),
	];
}
