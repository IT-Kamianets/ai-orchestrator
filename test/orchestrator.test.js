import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { scriptedProvider, textStep } from '@wawjs/ai-core/testing';
import { createOrchestrator, createRegistry, createRouter, defineExecutor, FileTaskStore, modelPlanner, report } from '../dist/index.js';

const router = (...ids) =>
	createRouter(createRegistry((ids.length ? ids : ['pc']).map((id) => ({ id, provider: scriptedProvider([], 'qwen3:8b') }))), { prefer: ids });

const ok = (summary = 'done', extra = {}) => ({ ok: true, summary, ...extra });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const tmp = () => mkdtemp(join(tmpdir(), 'orch-'));

test('a simple request is one task on the routed model', async () => {
	const seen = [];
	const o = createOrchestrator({
		router: router(),
		executors: [defineExecutor({ name: 'code', execute: async (c) => (seen.push(c.decision.key), ok('answered')) })],
	});
	const plan = await o.handle('how does routing work?');
	assert.equal(plan.state, 'succeeded');
	assert.equal(plan.classification.intent, 'question');
	assert.deepEqual(seen, ['pc/qwen3:8b']);
	const [attempt] = plan.tasks[0].attempts;
	assert.deepEqual([attempt.endpoint, attempt.model, attempt.outcome], ['pc', 'qwen3:8b', 'succeeded']);
	assert.match(report(plan), /\[x\] t1\./);
});

test('dependencies run in order, results flow on, independent tasks run side by side and locks serialize', async () => {
	let running = 0;
	let most = 0;
	const order = [];
	const exec = defineExecutor({
		name: 'code',
		execute: async (c) => {
			running++;
			most = Math.max(most, running);
			order.push(`start ${c.task.id}`);
			await sleep(20);
			running--;
			order.push(`end ${c.task.id}`);
			return ok(`${c.task.id} done`, { data: Object.keys(c.inputs) });
		},
	});
	const o = createOrchestrator({ router: router('pc1', 'pc2'), executors: [exec], limits: { maxConcurrent: 3 } });
	const plan = await o.handle('build it', {
		tasks: [
			{ id: 'api', title: 'API', objective: 'api', locks: ['repo-api'] },
			{ id: 'docs', title: 'Docs', objective: 'docs', locks: ['repo-api'] },
			{ id: 'app', title: 'App', objective: 'app' },
			{ id: 'wire', title: 'Wire', objective: 'wire', dependsOn: ['api', 'app'] },
		],
	});
	assert.equal(plan.state, 'succeeded');
	assert.equal(most, 2, 'api and app at once; docs waits for the api lock');
	assert.ok(order.indexOf('start docs') > order.indexOf('end api'));
	assert.ok(order.indexOf('start wire') > order.indexOf('end app'));
	assert.deepEqual(plan.tasks.find((t) => t.id === 'wire').result.data, ['api', 'app']);
});

test('a failed result is retried on another model when there is one', async () => {
	let calls = 0;
	const exec = defineExecutor({ name: 'code', execute: async () => (++calls === 1 ? { ok: false, summary: 'tests failed' } : ok()) });
	const o = createOrchestrator({ router: router('pc1', 'pc2'), executors: [exec] });
	const plan = await o.handle('fix the bug');
	const t = plan.tasks[0];
	assert.equal(t.state, 'succeeded');
	assert.deepEqual(t.attempts.map((a) => [a.endpoint, a.outcome]), [['pc1', 'failed'], ['pc2', 'succeeded']]);
});

test('a failing check fails the task and blocks what depends on it', async () => {
	const exec = defineExecutor({
		name: 'code',
		execute: async (c) => ok('claims done', c.task.id === 'a' ? { checks: [{ name: 'npm test', ok: false, output: '1 failing' }] } : {}),
	});
	const o = createOrchestrator({ router: router(), executors: [exec], limits: { maxAttempts: 1 } });
	const plan = await o.handle('x', { tasks: [{ id: 'a', title: 'A', objective: 'a' }, { id: 'b', title: 'B', objective: 'b', dependsOn: ['a'] }] });
	assert.equal(plan.state, 'failed');
	assert.deepEqual(plan.tasks.map((t) => t.state), ['failed', 'blocked']);
	assert.match(report(plan), /FAILED: npm test/);
});

test('a thrown error is not retried blindly: inspect decides, or the task waits for the user', async () => {
	const lost = defineExecutor({
		name: 'unity',
		execute: async () => {
			throw new Error('timeout');
		},
	});
	let o = createOrchestrator({ router: router(), executors: [lost] });
	let plan = await o.handle('place a sofa');
	assert.equal(plan.tasks[0].state, 'blocked');
	assert.match(plan.tasks[0].note, /cannot be checked/);
	assert.equal(plan.tasks[0].attempts.length, 1);

	const checked = defineExecutor({ ...lost, inspect: async () => ({ done: true, result: ok('sofa is in the scene') }) });
	o = createOrchestrator({ router: router(), executors: [checked] });
	plan = await o.handle('place a sofa');
	assert.equal(plan.tasks[0].state, 'succeeded');
	assert.equal(plan.tasks[0].result.summary, 'sofa is in the scene');
});

test('a failed task is re-planned and its dependents wait for the replacement', async () => {
	const exec = defineExecutor({ name: 'code', execute: async (c) => (c.task.id === 'a' ? { ok: false, summary: 'no way' } : ok()) });
	const planner = {
		plan: async () => [],
		replan: async ({ failed }) => [{ id: 'a2', title: 'Another way', objective: `instead of ${failed.id}` }],
	};
	const o = createOrchestrator({ router: router(), executors: [exec], planner, limits: { maxAttempts: 1 } });
	const plan = await o.handle('x', { tasks: [{ id: 'a', title: 'A', objective: 'a' }, { id: 'b', title: 'B', objective: 'b', dependsOn: ['a'] }] });
	const by = Object.fromEntries(plan.tasks.map((t) => [t.id, t]));
	assert.equal(by['r1-a2'].state, 'succeeded');
	assert.deepEqual(by.b.dependsOn, ['r1-a2']);
	assert.equal(by.b.state, 'succeeded');
	assert.equal(by.a.state, 'failed');
	assert.equal(plan.state, 'failed', 'the plan still shows the failure');
	assert.equal(plan.replans, 1);
});

test('plans live in local files and resume after a restart', async () => {
	const folder = await tmp();
	try {
		const store = new FileTaskStore(folder);
		const exec = defineExecutor({ name: 'code', execute: async () => ok() });
		const o = createOrchestrator({ router: router(), executors: [exec], store });
		const plan = await o.start('x', {
			tasks: [
				{ id: 'a', title: 'A', objective: 'a', idempotent: true },
				{ id: 'b', title: 'B', objective: 'b' },
				{ id: 'c', title: 'C', objective: 'c', executor: 'code' },
			],
		});
		// Simulate a crash with a and b mid-run.
		const saved = await store.get(plan.id);
		for (const t of saved.tasks.slice(0, 2)) {
			t.state = 'running';
			t.attempts.push({ n: 1, executor: 'code', startedAt: new Date().toISOString() });
		}
		await store.save(saved);
		assert.equal((await o.unfinished()).length, 1);

		const after = await createOrchestrator({ router: router(), executors: [exec], store: new FileTaskStore(folder) }).run(plan.id);
		const by = Object.fromEntries(after.tasks.map((t) => [t.id, t]));
		assert.equal(by.a.state, 'succeeded', 'idempotent: ran again');
		assert.equal(by.a.attempts[0].outcome, 'interrupted');
		assert.equal(by.b.state, 'blocked', 'unknown effect: waits for the user');
		assert.equal(by.c.state, 'succeeded');

		await o.retry(plan.id, 'b');
		const done = await o.run(plan.id);
		assert.equal(done.state, 'succeeded');
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
});

test('cancel stops running and waiting tasks', async () => {
	const exec = defineExecutor({
		name: 'code',
		execute: (c) =>
			new Promise((resolve) => c.signal.addEventListener('abort', () => resolve({ ok: false, summary: 'stopped' }), { once: true })),
	});
	const o = createOrchestrator({ router: router(), executors: [exec] });
	const plan = await o.start('x', { tasks: [{ id: 'a', title: 'A', objective: 'a' }, { id: 'b', title: 'B', objective: 'b', dependsOn: ['a'] }] });
	const run = o.run(plan.id);
	await sleep(10);
	await o.cancel(plan.id);
	const end = await run;
	assert.equal(end.state, 'cancelled');
	assert.deepEqual(end.tasks.map((t) => t.state), ['cancelled', 'cancelled']);
});

test('a task waiting for approval shows it', async () => {
	const states = [];
	const exec = defineExecutor({
		name: 'code',
		execute: async (c) => {
			const d = await c.approve({ sessionId: 's', callId: 'c', tool: 'files.write', input: {}, access: ['write'], summary: 'Write a.ts' });
			return d.approved ? ok() : { ok: false, summary: 'denied' };
		},
	});
	const o = createOrchestrator({ router: router(), executors: [exec], onEvent: (e) => e.type === 'task' && states.push(e.state) });
	const plan = await o.handle('write a.ts', { approve: async () => ({ approved: true }) });
	assert.equal(plan.state, 'succeeded');
	assert.deepEqual(states, ['running', 'awaiting_approval', 'running', 'succeeded']);
});

test('an unroutable task is blocked with the reason', async () => {
	const o = createOrchestrator({ router: router(), executors: [defineExecutor({ name: 'code', execute: async () => ok() })] });
	const plan = await o.handle('look at the photo', { tasks: [{ id: 'a', title: 'A', objective: 'a', need: { capabilities: ['vision'] } }] });
	assert.equal(plan.tasks[0].state, 'blocked');
	assert.match(plan.tasks[0].note, /No model can do: vision/);
});

test('the model planner plans complex work and corrects an invalid plan', async () => {
	const planModel = scriptedProvider(
		[
			textStep('{"tasks": [{"id": "a", "title": "A", "objective": "a", "dependsOn": ["zzz"]}]}'),
			textStep('```json\n{"tasks": [{"id": "api", "title": "API", "objective": "add the endpoint", "tier": "medium", "checks": ["npm test"]}, {"id": "app", "title": "App", "objective": "use it", "dependsOn": ["api"]}]}\n```'),
		],
		'claude-opus-5-5',
	);
	const registry = createRegistry([
		{ id: 'pc', provider: scriptedProvider([], 'qwen3:8b') },
		{ id: 'claude', provider: planModel, device: { id: 'cloud', kind: 'cloud' } },
	]);
	const r = createRouter(registry);
	const ran = [];
	const o = createOrchestrator({
		router: r,
		planner: modelPlanner({ router: r }),
		executors: [defineExecutor({ name: 'code', execute: async (c) => (ran.push(`${c.task.id}@${c.decision.endpoint}`), ok()) })],
	});
	const plan = await o.handle('implement customer management in the API and the app');
	assert.equal(plan.classification.intent, 'complex');
	assert.deepEqual(plan.tasks.map((t) => t.id), ['api', 'app']);
	assert.equal(planModel.requests.length, 2);
	assert.match(planModel.requests[1].messages[0].content[0].text, /unknown task zzz/);
	assert.deepEqual(ran, ['api@pc', 'app@claude']);
});

test('an inspected run that failed is not a success: the task runs again', async () => {
	let calls = 0;
	const exec = defineExecutor({
		name: 'remote',
		usesModel: false,
		execute: async () => {
			if (++calls === 1) throw new Error('reply lost');
			return ok('second try');
		},
		inspect: async () => ({ done: true, result: { ok: false, summary: 'ran, tests failed', checks: [{ name: 'npm test', ok: false }] } }),
	});
	const o = createOrchestrator({ router: router(), executors: [exec] });
	const plan = await o.handle('fix it');
	const t = plan.tasks[0];
	assert.equal(t.state, 'succeeded');
	assert.equal(t.attempts.length, 2);
	assert.equal(t.result.summary, 'second try');
});

test('a verify that throws never lets a task pass', async () => {
	const exec = defineExecutor({
		name: 'unity',
		usesModel: false,
		execute: async () => ok('placed'),
		verify: async () => {
			throw new Error('scene read failed');
		},
	});
	const o = createOrchestrator({ router: router(), executors: [exec] });
	const plan = await o.handle('x', { tasks: [{ id: 'a', title: 'A', objective: 'a' }, { id: 'b', title: 'B', objective: 'b', dependsOn: ['a'] }] });
	assert.deepEqual(plan.tasks.map((t) => t.state), ['blocked', 'blocked']);
	assert.equal(plan.tasks[0].result.ok, false);
	assert.match(plan.tasks[0].result.unresolved.join(' '), /Verification failed: scene read failed/);
});

test('one plan runs once even when run is called twice at the same moment', async () => {
	let runs = 0;
	const exec = defineExecutor({ name: 'code', execute: async () => (runs++, await sleep(10), ok()) });
	const o = createOrchestrator({ router: router(), executors: [exec] });
	const plan = await o.start('x', { tasks: [{ id: 'a', title: 'A', objective: 'a' }] });
	const results = await Promise.allSettled([o.run(plan.id), o.run(plan.id)]);
	assert.deepEqual(results.map((r) => r.status).sort(), ['fulfilled', 'rejected']);
	assert.match(results.find((r) => r.status === 'rejected').reason.message, /already running/);
	assert.equal(runs, 1);
});

test('after a replacement, the whole chain that waited on the failed task runs', async () => {
	const exec = defineExecutor({ name: 'code', execute: async (c) => (c.task.id === 'a' ? { ok: false, summary: 'no' } : ok()) });
	const planner = { plan: async () => [], replan: async () => [{ id: 'x', title: 'X', objective: 'x' }] };
	const o = createOrchestrator({ router: router(), executors: [exec], planner, limits: { maxAttempts: 1 } });
	const plan = await o.handle('x', {
		tasks: [
			{ id: 'a', title: 'A', objective: 'a' },
			{ id: 'b', title: 'B', objective: 'b', dependsOn: ['a'] },
			{ id: 'c', title: 'C', objective: 'c', dependsOn: ['b'] },
		],
	});
	const by = Object.fromEntries(plan.tasks.map((t) => [t.id, t.state]));
	assert.deepEqual([by.a, by['r1-x'], by.b, by.c], ['failed', 'succeeded', 'succeeded', 'succeeded']);
});

test('events carry no task text', async () => {
	const events = [];
	const exec = defineExecutor({ name: 'code', execute: async (c) => ({ ok: false, summary: c.plan.prompt, unresolved: [c.plan.prompt] }) });
	const o = createOrchestrator({ router: router(), executors: [exec], onEvent: (e) => events.push(e), limits: { maxAttempts: 1 } });
	await o.handle('the secret launch date is 2027-01-01');
	assert.ok(events.length > 0);
	assert.ok(!JSON.stringify(events).includes('secret'));
});

test('a plan a restart left in planning is planned again, never reported done without work', async () => {
	const folder = await tmp();
	try {
		const store = new FileTaskStore(folder);
		const ran = [];
		const exec = defineExecutor({ name: 'code', execute: async (c) => (ran.push(c.task.id), ok()) });
		// The planner never answers: the process stops while it is planning.
		const stuck = { plan: () => new Promise(() => {}) };
		const first = createOrchestrator({ router: router(), executors: [exec], store, planner: stuck });
		void first.start('build the api, then the app, and wire them together');
		await sleep(30);
		const [left] = await first.unfinished();
		assert.equal(left.state, 'planning');
		assert.equal(left.tasks.length, 0);

		const planner = { plan: async () => [{ id: 'p1', title: 'Plan step', objective: 'do it' }] };
		const after = await createOrchestrator({ router: router(), executors: [exec], store: new FileTaskStore(folder), planner }).run(left.id);
		assert.equal(after.state, 'succeeded');
		assert.deepEqual(ran, ['p1'], 'the work ran after planning resumed');
	} finally {
		await rm(folder, { recursive: true, force: true });
	}
});

test('two plans running at once never hold the same lock together', async () => {
	let inside = 0;
	let most = 0;
	const exec = defineExecutor({
		name: 'code',
		execute: async () => {
			inside++;
			most = Math.max(most, inside);
			await sleep(20);
			inside--;
			return ok();
		},
	});
	const o = createOrchestrator({ router: router('pc1', 'pc2'), executors: [exec], limits: { maxConcurrent: 4 } });
	const tasks = [{ id: 't1', title: 'Edit', objective: 'edit', locks: ['repo'] }];
	const plans = await Promise.all([o.handle('edit one', { tasks }), o.handle('edit two', { tasks }), o.handle('edit three', { tasks })]);
	assert.deepEqual(plans.map((p) => p.state), ['succeeded', 'succeeded', 'succeeded']);
	assert.equal(most, 1, 'the repo lock is held by one plan at a time');
});

test('tasks scheduled together spread over equal endpoints', async () => {
	const used = [];
	const exec = defineExecutor({ name: 'code', execute: async (c) => (used.push(c.decision.endpoint), await sleep(20), ok()) });
	const registry = createRegistry(['a', 'b'].map((id) => ({ id, provider: scriptedProvider([], 'qwen3:8b') })));
	const o = createOrchestrator({ router: createRouter(registry), executors: [exec], limits: { maxConcurrent: 2 } });
	const plan = await o.handle('two things', {
		tasks: [
			{ id: 'x', title: 'X', objective: 'x' },
			{ id: 'y', title: 'Y', objective: 'y' },
		],
	});
	assert.equal(plan.state, 'succeeded');
	assert.deepEqual(used.sort(), ['a', 'b']);
	assert.deepEqual(registry.status().map((s) => s.active), [0, 0]);
	assert.equal(registry.load('a') + registry.load('b'), 0, 'reservations are released');
});

test('the model planner lets a replacement build on finished tasks', async () => {
	const planModel = scriptedProvider([textStep('{"tasks": [{"id": "fix", "title": "Fix", "objective": "use the schema another way", "dependsOn": ["schema"]}]}')], 'claude-opus-5-5');
	const r = createRouter(createRegistry([{ id: 'claude', provider: planModel, device: { id: 'cloud', kind: 'cloud' } }]));
	const done = { id: 'schema', title: 'Schema', objective: 'schema', state: 'succeeded', dependsOn: [], attempts: [], result: { ok: true, summary: 'made' } };
	const failed = { id: 'api', title: 'API', objective: 'api', state: 'failed', dependsOn: ['schema'], attempts: [] };
	const specs = await modelPlanner({ router: r }).replan({
		prompt: 'x',
		classification: { intent: 'complex', confidence: 1, tier: 'large', reason: '' },
		dataClass: 'internal',
		executors: [{ name: 'code' }],
		maxTasks: 4,
		failed,
		done: [done],
	});
	assert.deepEqual(specs.map((s) => [s.id, s.dependsOn]), [['fix', ['schema']]]);
});

test('a replacement that would make a cycle is rejected and the plan is left as it was', async () => {
	const exec = defineExecutor({ name: 'code', execute: async (c) => (c.task.id === 'a' ? { ok: false, summary: 'no way' } : ok()) });
	// b waits on a; the replacement for a waits on b: rewired, b would wait on the replacement.
	const planner = { plan: async () => [], replan: async () => [{ id: 'x', title: 'X', objective: 'x', dependsOn: ['b'] }] };
	const o = createOrchestrator({ router: router(), executors: [exec], planner, limits: { maxAttempts: 1 } });
	const plan = await o.handle('x', { tasks: [{ id: 'a', title: 'A', objective: 'a' }, { id: 'b', title: 'B', objective: 'b', dependsOn: ['a'] }] });
	const by = Object.fromEntries(plan.tasks.map((t) => [t.id, t]));
	assert.equal(plan.tasks.length, 2, 'no replacement was added');
	assert.deepEqual(by.b.dependsOn, ['a']);
	assert.equal(by.b.state, 'blocked');
	assert.equal(plan.state, 'failed');
});
