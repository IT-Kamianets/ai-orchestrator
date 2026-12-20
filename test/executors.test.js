import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createAgent, defineTool } from '@wawjs/ai-core';
import { scriptedProvider, textStep, toolStep } from '@wawjs/ai-core/testing';
import {
	agentExecutor,
	createOrchestrator,
	createRegistry,
	createRouter,
	defineExecutor,
	MemoryTaskStore,
	orchestratorTools,
	parseReport,
	checksFromEvents,
	runsCheck,
	planTools,
	remoteExecutor,
	routedProvider,
	serveTasks,
} from '../dist/index.js';

const shell = defineTool({
	name: 'shell.run',
	description: 'runs a command',
	input: { type: 'object', properties: { command: { type: 'string' } }, required: ['command'] },
	access: ['execute'],
	run: ({ command }) => (command === 'npm test' ? 'pass 31' : { output: 'not found', isError: true }),
});

const reportText = (o) => `Done.\n\`\`\`json\n${JSON.stringify(o)}\n\`\`\``;

test('parseReport reads the last JSON block', () => {
	assert.deepEqual(parseReport('x ```json\n{"ok": true, "summary": "s", "changedFiles": ["a.ts"]}\n```'), { ok: true, summary: 's', changedFiles: ['a.ts'] });
	assert.equal(parseReport('no report'), undefined);
});

function setup(steps) {
	const model = scriptedProvider(steps, 'qwen3:8b');
	const router = createRouter(createRegistry([{ id: 'pc', provider: model }]));
	const agent = createAgent({ name: 'coder', provider: routedProvider({ router }), tools: [shell] });
	return { model, router, agent };
}

test('the agent executor counts a check only when a tool call shows it', async () => {
	const { router, agent, model } = setup([
		toolStep('shell.run', { command: 'npm test' }),
		textStep(reportText({ ok: true, summary: 'Added the endpoint.', changedFiles: ['src/api.ts'], checks: [{ name: 'npm test', ok: true }, { name: 'npm run lint', ok: true }] })),
	]);
	const o = createOrchestrator({ router, executors: [agentExecutor({ agent })] });
	const plan = await o.handle('add the endpoint', {
		tasks: [{ id: 'api', title: 'API', objective: 'add the endpoint', checks: ['npm test'] }],
		approve: async () => ({ approved: true }),
	});
	const t = plan.tasks[0];
	assert.equal(t.state, 'succeeded');
	assert.deepEqual(t.result.checks.map((c) => [c.name, c.ok]), [['npm test', true]]);
	assert.deepEqual(t.result.changedFiles, ['src/api.ts']);
	assert.match(t.result.evidence[0], /shell.run: pass 31/);
	assert.match(model.requests[0].messages[0].content[0].text, /Task api: API/);
	assert.equal(model.requests[0].model, 'qwen3:8b');
});

test('a claimed check without a tool call fails the task, and no report is not success', async () => {
	const { router, agent } = setup([
		textStep(reportText({ ok: true, summary: 'Tests pass, trust me.', checks: [{ name: 'npm test', ok: true }] })),
		textStep('I did it.'),
	]);
	const o = createOrchestrator({ router, executors: [agentExecutor({ agent })], limits: { maxAttempts: 2 } });
	const plan = await o.handle('x', { tasks: [{ id: 'a', title: 'A', objective: 'a', checks: ['npm test'] }] });
	const t = plan.tasks[0];
	assert.equal(t.state, 'failed');
	assert.equal(t.attempts.length, 2);
	assert.match(t.result.unresolved.join(' '), /no result report/);
});

test('a remote environment runs the task and answers; a repeated send is not run twice', async () => {
	const folder = await mkdtemp(join(tmpdir(), 'remote-'));
	let runs = 0;
	const unity = defineExecutor({
		name: 'vroom',
		usesModel: false,
		execute: async (c) => (runs++, { ok: true, summary: `placed for ${c.task.objective}`, checks: [{ name: 'scene read-back', ok: true }] }),
	});
	const server = await serveTasks({ executor: unity, folder, port: 0, token: 'secret' });
	try {
		const remote = remoteExecutor({ name: 'unity-pc', url: server.url, token: 'secret' });
		const o = createOrchestrator({ router: createRouter(createRegistry()), executors: [remote] });
		const plan = await o.handle('put a sofa', { tasks: [{ id: 'sofa', title: 'Sofa', objective: 'a sofa by the window' }] });
		assert.equal(plan.state, 'succeeded');
		assert.equal(plan.tasks[0].result.summary, 'placed for a sofa by the window');

		// The reply got lost and the coordinator asks again: the stored reply comes back.
		const again = await fetch(`${server.url}/v1/tasks`, {
			method: 'POST',
			headers: { 'content-type': 'application/json', authorization: 'Bearer secret' },
			body: JSON.stringify({ planId: plan.id, dataClass: 'internal', task: plan.tasks[0], inputs: {} }),
		}).then((r) => r.json());
		assert.equal(again.result.summary, 'placed for a sofa by the window');
		assert.equal(runs, 1);

		const inspected = await remote.inspect({ plan, task: plan.tasks[0], signal: AbortSignal.timeout(5000) });
		assert.equal(inspected.done, true);
		assert.equal((await fetch(`${server.url}/v1/tasks/x/y`)).status, 401);
	} finally {
		await server.close();
		await rm(folder, { recursive: true, force: true });
	}
});

test('serveTasks needs a token beyond this computer', async () => {
	await assert.rejects(serveTasks({ executor: defineExecutor({ name: 'x', execute: async () => ({ ok: true, summary: '' }) }), folder: tmpdir(), host: '0.0.0.0', port: 0 }), /token is required/);
});

test('plan.set and plan.done keep the session plan in the task store', async () => {
	const store = new MemoryTaskStore();
	const [set, done] = planTools(store);
	const ctx = { sessionId: 's_1', callId: 'c', signal: AbortSignal.timeout(1000), cwd: '.' };
	assert.match(await set.run({ steps: ['edit', 'test'] }, ctx), /Now do only step 1/);
	assert.match(await done.run({ note: 'edited' }, ctx), /\[x\] 1\. edit\n\[ \] 2\. test/);
	const plan = await store.get('session-s_1');
	assert.equal(plan.tasks[0].result.summary, 'edited');
	assert.match(await done.run({}, ctx), /All steps are done/);
	assert.equal((await store.get('session-s_1')).state, 'succeeded');
	assert.equal((await done.run({}, { ...ctx, sessionId: 'other' })).isError, true);
});

test('tasks.delegate runs a plan from inside an agent turn and reports it', async () => {
	const worker = defineExecutor({ name: 'code', execute: async (c) => ({ ok: true, summary: `did ${c.task.id}` }) });
	const o = createOrchestrator({ router: createRouter(createRegistry([{ id: 'pc', provider: scriptedProvider([], 'm') }])), executors: [worker] });
	const lead = scriptedProvider([toolStep('tasks.delegate', { request: 'build the feature' }), textStep('Delegated.')], 'lead');
	const agent = createAgent({ name: 'lead', provider: lead, tools: orchestratorTools(o) });
	const result = await agent.run('build the feature');
	const out = result.events.find((e) => e.type === 'tool_result');
	assert.equal(out.isError, false);
	assert.match(out.output, /\[x\] t1\. build the feature .*: did t1/);
});

test('after a restart of the task server an unfinished attempt is never run again blindly', async () => {
	const folder = await mkdtemp(join(tmpdir(), 'remote-restart-'));
	let runs = 0;
	const exec = defineExecutor({ name: 'vroom', usesModel: false, execute: async () => (runs++, { ok: true, summary: 'placed' }) });
	const { writeFile, mkdir } = await import('node:fs/promises');
	const server = await serveTasks({ executor: exec, folder, port: 0 });
	try {
		const remote = remoteExecutor({ name: 'unity-pc', url: server.url });
		const o = createOrchestrator({ router: createRouter(createRegistry()), executors: [remote] });
		const plan = await o.start('put a sofa', { tasks: [{ id: 'sofa', title: 'Sofa', objective: 'a sofa' }] });
		// The server ran attempt 1 before it restarted and left only a running record.
		await mkdir(folder, { recursive: true });
		await writeFile(join(folder, `${plan.id}__sofa__1.json`), JSON.stringify({ state: 'running', attempt: 1, updatedAt: new Date().toISOString() }));
		const end = await o.run(plan.id);
		assert.equal(end.tasks[0].state, 'blocked');
		assert.match(end.tasks[0].note, /cannot be checked/);
		assert.equal(runs, 0);
		// The user checked the scene and retries: attempt 2 is a new record and runs.
		await o.retry(plan.id, 'sofa');
		const done = await o.run(plan.id);
		assert.equal(done.tasks[0].state, 'succeeded');
		assert.equal(runs, 1);
	} finally {
		await server.close();
		await rm(folder, { recursive: true, force: true });
	}
});

test('a remote executor that throws leaves the effect unknown: no second run', async () => {
	const folder = await mkdtemp(join(tmpdir(), 'remote-throw-'));
	let runs = 0;
	const exec = defineExecutor({
		name: 'vroom',
		usesModel: false,
		execute: async () => {
			runs++;
			throw new Error('editor crashed after placing');
		},
	});
	const server = await serveTasks({ executor: exec, folder, port: 0 });
	try {
		const remote = remoteExecutor({ name: 'unity-pc', url: server.url });
		const o = createOrchestrator({ router: createRouter(createRegistry()), executors: [remote] });
		const plan = await o.handle('put a sofa', { tasks: [{ id: 'sofa', title: 'Sofa', objective: 'a sofa' }] });
		assert.equal(plan.tasks[0].state, 'blocked');
		assert.match(plan.tasks[0].attempts[0].error, /unknown_effect/);
		assert.equal(runs, 1);
		const again = await fetch(`${server.url}/v1/tasks`, {
			method: 'POST',
			headers: { 'content-type': 'application/json' },
			body: JSON.stringify({ planId: plan.id, attempt: 1, dataClass: 'internal', task: plan.tasks[0], inputs: {} }),
		});
		assert.equal(again.status, 409);
		assert.equal(runs, 1);
	} finally {
		await server.close();
		await rm(folder, { recursive: true, force: true });
	}
});

test('a check counts only when a check tool ran that command', () => {
	assert.equal(runsCheck('cd api && npm test', 'npm test'), true);
	assert.equal(runsCheck('npm test -- --watch=false', 'npm test'), true);
	assert.equal(runsCheck('echo npm test', 'npm test'), false);
	const events = [
		{ type: 'tool_call', callId: 'w', tool: 'files.write', input: { path: 'README.md', content: 'npm test' } },
		{ type: 'tool_result', callId: 'w', tool: 'files.write', output: 'written', isError: false },
		{ type: 'tool_call', callId: 's', tool: 'shell.run', input: { command: 'npm run lint' } },
		{ type: 'tool_result', callId: 's', tool: 'shell.run', output: 'ok', isError: false },
	];
	assert.deepEqual(checksFromEvents(['npm test', 'npm run lint'], events).map((c) => [c.name, c.ok]), [['npm test', false], ['npm run lint', true]]);
});

test('a change with no tool call behind it is not accepted', async () => {
	const { router, agent } = setup([textStep(reportText({ ok: true, summary: 'Renamed the button.', changedFiles: ['src/app.ts'] }))]);
	const o = createOrchestrator({ router, executors: [agentExecutor({ agent })], limits: { maxAttempts: 1 } });
	const plan = await o.handle('rename the button to Save');
	assert.equal(plan.classification.intent, 'action');
	assert.equal(plan.tasks[0].state, 'failed');
	assert.match(plan.tasks[0].result.unresolved.join(' '), /No tool call shows any work/);
});

test('a compound command proves a check only as a plain && chain', () => {
	assert.equal(runsCheck('cd api && npm test', 'npm test'), true);
	for (const c of ['true || npm test', 'npm test || true', 'npm test; true', 'npm test | tee log', 'echo $(npm test)']) assert.equal(runsCheck(c, 'npm test'), false, c);
});

test('a fixed-provider agent never runs a task routed to another endpoint', async () => {
	const own = scriptedProvider([textStep('should not run')], 'cloud-model');
	const agent = createAgent({ name: 'fixed', provider: own });
	const router = createRouter(createRegistry([{ id: 'pc', provider: scriptedProvider([], 'local') }]));
	const o = createOrchestrator({ router, executors: [agentExecutor({ agent })], limits: { maxAttempts: 1 } });
	const plan = await o.handle('secret restricted work', { dataClass: 'restricted' });
	assert.equal(plan.tasks[0].state, 'failed');
	assert.match(plan.tasks[0].result.summary, /not the chosen endpoint pc/);
	assert.equal(own.requests.length, 0);
});

test('a model-using executor needs a router on the task server, and fixed providers get the chosen model', async () => {
	const own = scriptedProvider([toolStep('shell.run', { command: 'npm test' }), textStep(reportText({ ok: true, summary: 'done' }))], 'small');
	const agent = createAgent({ name: 'fixed', provider: own, tools: [shell] });
	await assert.rejects(serveTasks({ executor: agentExecutor({ agent }), folder: tmpdir(), port: 0 }), /needs a router/);
	const router = createRouter(createRegistry([{ id: 'pc', provider: own, models: [{ id: 'small', tier: 'small' }, { id: 'big', tier: 'large' }] }]));
	const o = createOrchestrator({ router, executors: [agentExecutor({ agent })] });
	const plan = await o.handle('x', { tasks: [{ id: 'a', title: 'A', objective: 'a', need: { tier: 'large' } }], approve: async () => ({ approved: true }) });
	assert.equal(plan.tasks[0].state, 'succeeded');
	assert.equal(own.requests[0].model, 'big');
});

test('a remote task with ownModel false runs the model the coordinator chose, or is refused', async () => {
	const folder = await mkdtemp(join(tmpdir(), 'remote-pin-'));
	const seen = [];
	const exec = defineExecutor({ name: 'work', execute: async (c) => (seen.push(c.decision.key), { ok: true, summary: 'done' }) });
	const models = (...ids) => createRegistry(ids.map((id) => ({ id, provider: scriptedProvider([], 'qwen3:8b') })));
	// The server prefers its own pc, the coordinator chose the server model.
	const server = await serveTasks({ executor: exec, folder, port: 0, router: createRouter(models('pc', 'srv'), { prefer: ['pc'] }) });
	try {
		const remote = remoteExecutor({ name: 'office', url: server.url, ownModel: false });
		const o = createOrchestrator({ router: createRouter(models('srv')), executors: [remote] });
		const plan = await o.handle('do it', { tasks: [{ id: 't', title: 'T', objective: 'do it' }] });
		assert.equal(plan.state, 'succeeded');
		assert.deepEqual(seen, ['srv/qwen3:8b']);
		assert.equal(plan.tasks[0].attempts[0].endpoint, 'srv');

		// A model the other side does not have is refused before anything runs or is recorded.
		const other = createOrchestrator({ router: createRouter(models('cloud')), executors: [remote] });
		const refused = await other.handle('do it', { tasks: [{ id: 't', title: 'T', objective: 'do it', maxAttempts: 1 }] });
		assert.notEqual(refused.state, 'succeeded');
		assert.deepEqual(seen, ['srv/qwen3:8b'], 'nothing ran on another model');
	} finally {
		await server.close();
		await rm(folder, { recursive: true, force: true });
	}
});

test('an idempotent task whose inspect cannot tell runs again', async () => {
	let runs = 0;
	const exec = defineExecutor({
		name: 'sync',
		usesModel: false,
		execute: async () => {
			runs++;
			if (runs === 1) throw new Error('connection lost');
			return { ok: true, summary: 'synced' };
		},
		inspect: async () => ({}),
	});
	const o = createOrchestrator({ router: createRouter(createRegistry()), executors: [exec] });
	const plan = await o.handle('sync', { tasks: [{ id: 's', title: 'S', objective: 'sync', idempotent: true }] });
	assert.equal(plan.state, 'succeeded');
	assert.equal(runs, 2);
});
