import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createAgent, defineProvider } from '@wawjs/ai-core';
import { scriptedProvider, textStep, toolStep } from '@wawjs/ai-core/testing';
import { defineTool } from '@wawjs/ai-core';
import { classify, createRegistry, createRouter, packageName, routedProvider, RoutingError, ruleClassifier } from '../dist/index.js';

const fake = (model = 'm', name = 'fake') => scriptedProvider([], model);

test('the entry point exports the package name', () => assert.equal(packageName, '@wawjs/ai-orchestrator'));

test('an endpoint without models serves its provider default with chat and tools', () => {
	const registry = createRegistry([{ id: 'pc', provider: fake('qwen3:8b') }]);
	const [m] = registry.models();
	assert.deepEqual([m.key, m.tier, m.cost, m.maxDataClass, m.capabilities], ['pc/qwen3:8b', 'medium', 0, 'restricted', ['chat', 'tools']]);
});

test('cloud endpoints default to internal data and cost', () => {
	const registry = createRegistry([{ id: 'claude', provider: fake('claude-opus-5-5'), device: { id: 'anthropic', kind: 'cloud' } }]);
	const [m] = registry.models();
	assert.deepEqual([m.tier, m.cost, m.maxDataClass], ['large', 1, 'internal']);
});

test('with one endpoint every request goes there, even when a stronger model was asked for', () => {
	const router = createRouter(createRegistry([{ id: 'pc', provider: fake('qwen3:4b') }]));
	const d = router.select({ tier: 'large', capabilities: ['tools'] });
	assert.equal(d.key, 'pc/qwen3:4b');
	assert.match(d.reason, /weaker than asked/);
});

test('the simplest capable model wins, cloud costs more', () => {
	const router = createRouter(
		createRegistry([
			{ id: 'pc', provider: fake(), models: [{ id: 'small', tier: 'small' }, { id: 'mid', tier: 'medium' }] },
			{ id: 'cloud', provider: fake(), device: { id: 'c', kind: 'cloud' }, models: [{ id: 'big', tier: 'large' }, { id: 'cmid', tier: 'medium' }] },
		]),
	);
	assert.equal(router.select({ tier: 'small' }).key, 'pc/small');
	assert.equal(router.select({ tier: 'medium' }).key, 'pc/mid');
	assert.equal(router.select({ tier: 'large' }).key, 'cloud/big');
	assert.equal(router.select({ tier: 'large', dataClass: 'restricted' }).key, 'pc/mid', 'restricted data stays off the cloud');
});

test('equal models on two endpoints are balanced by load', () => {
	const registry = createRegistry([
		{ id: 'pc1', provider: fake('qwen3:8b') },
		{ id: 'pc2', provider: fake('qwen3:8b') },
	]);
	const router = createRouter(registry);
	const first = router.select({});
	const release = registry.acquire(first.endpoint);
	const second = router.select({});
	assert.notEqual(first.endpoint, second.endpoint);
	assert.deepEqual(second.alternatives, [first.key]);
	release({ ok: true });
});

test('a failing endpoint rests after repeated failures', () => {
	let t = 0;
	const registry = createRegistry([{ id: 'pc', provider: fake() }, { id: 'srv', provider: fake(), device: { id: 's', kind: 'server' } }], { now: () => t, coolDownMs: 1000 });
	const router = createRouter(registry, { prefer: ['pc'] });
	assert.equal(router.select({}).endpoint, 'pc');
	registry.acquire('pc')({ ok: false, error: 'down' });
	registry.acquire('pc')({ ok: false, error: 'down' });
	assert.equal(router.select({}).endpoint, 'srv');
	t = 2000;
	assert.equal(router.select({}).endpoint, 'pc');
});

test('phones take only their own prompts or what only they can do', () => {
	const router = createRouter(
		createRegistry([
			{ id: 'phone', provider: fake(), device: { id: 'ivan-phone', kind: 'phone' }, models: [{ id: 'gemma', tier: 'small', capabilities: ['chat', 'camera'] }] },
			{ id: 'pc', provider: fake(), models: [{ id: 'qwen', tier: 'medium', capabilities: ['chat', 'tools'] }] },
		]),
	);
	assert.equal(router.select({ tier: 'small' }).endpoint, 'pc');
	assert.equal(router.select({ tier: 'small', origin: 'ivan-phone' }).endpoint, 'phone');
	assert.equal(router.select({ capabilities: ['camera'] }).endpoint, 'phone');
});

test('a pin keeps the model, and RoutingError says what blocks a request', () => {
	const router = createRouter(createRegistry([{ id: 'pc', provider: fake(), models: [{ id: 'a' }, { id: 'b' }] }]));
	assert.equal(router.select({ pin: 'b' }).key, 'pc/b');
	assert.equal(router.select({ pin: 'pc/a' }).key, 'pc/a');
	assert.throws(() => router.select({ capabilities: ['vision'] }), (e) => e instanceof RoutingError && /vision/.test(e.message));
	assert.throws(() => createRouter(createRegistry()).select({}), /No inference endpoint is configured/);
});

test('the rule classifier knows English and Ukrainian requests', async () => {
	assert.equal(ruleClassifier('hi!').intent, 'conversation');
	assert.equal(ruleClassifier('дякую').intent, 'conversation');
	assert.equal(ruleClassifier('how does routing work?').intent, 'question');
	assert.equal(ruleClassifier('як працює маршрутизація?').intent, 'question');
	assert.equal(ruleClassifier('rename the button to Save').intent, 'action');
	assert.equal(ruleClassifier('постав диван біля вікна').intent, 'action');
	assert.equal(ruleClassifier('implement customer management in the API and the app').intent, 'complex');
	assert.equal(ruleClassifier('умеблюй вітальню').intent, 'complex');
	const unsure = await classify('something about the docs', () => ({ intent: 'question', confidence: 0.3, tier: 'medium', reason: 'x' }));
	assert.equal(unsure.intent, 'action');
});

// The routed provider in a real agent

const echoTool = defineTool({ name: 'notes.read', description: 'reads', input: { type: 'object', properties: {} }, access: ['read'], run: () => 'note' });

test('routedProvider falls back to another model when one fails before answering', async () => {
	const broken = defineProvider({
		name: 'broken',
		model: 'x',
		async *chat() {
			throw new Error('connection refused');
		},
	});
	const good = scriptedProvider([textStep('hello from server')], 'y');
	const registry = createRegistry([
		{ id: 'pc', provider: broken },
		{ id: 'srv', provider: good, device: { id: 's', kind: 'server' } },
	]);
	const events = [];
	const agent = createAgent({ name: 'test', provider: routedProvider({ router: createRouter(registry, { prefer: ['pc'] }), onEvent: (e) => events.push(e) }) });
	const result = await agent.run('hello');
	assert.equal(result.text, 'hello from server');
	assert.deepEqual(events.map((e) => e.decision.endpoint), ['pc', 'srv']);
	assert.equal(registry.status().find((s) => s.id === 'pc').lastError, 'connection refused');
});

test('a tool loop stays on one model and a session model pins it', async () => {
	const a = scriptedProvider([toolStep('notes.read', {}), textStep('done a'), textStep('pinned b')], 'a');
	const b = scriptedProvider([textStep('pinned b')], 'b');
	const registry = createRegistry([
		{ id: 'pc1', provider: a, models: [{ id: 'a', tier: 'medium' }] },
		{ id: 'pc2', provider: b, models: [{ id: 'b', tier: 'medium' }] },
	]);
	const provider = routedProvider({ router: createRouter(registry, { prefer: ['pc1'] }) });
	const agent = createAgent({ name: 'test', provider, tools: [echoTool] });
	const first = await agent.run('read my note');
	assert.equal(first.text, 'done a');
	assert.equal(a.requests.length, 2);
	assert.equal(b.requests.length, 0);
	const session = await agent.createSession({ model: 'pc2/b' });
	const second = await agent.run('hello', { session });
	assert.equal(second.text, 'pinned b');
	assert.equal(b.requests[0].model, 'b');
	const list = await agent.models();
	assert.ok(list.models.some((m) => m.id === 'auto'));
	assert.ok(list.models.some((m) => m.id === 'pc2/b'));
});

test('a full key pins its endpoint; a model ID may move to another endpoint that serves it', () => {
	const router = createRouter(
		createRegistry([
			{ id: 'pc', provider: fake('m') },
			{ id: 'cloud', provider: fake('m'), device: { id: 'c', kind: 'cloud' } },
		]),
	);
	assert.deepEqual(router.candidates({ pin: 'pc/m', dataClass: 'internal' }).map((m) => m.key), ['pc/m']);
	assert.deepEqual(router.candidates({ pin: 'pc/m', exclude: ['pc/m'] }), [], 'a failed pinned key never moves to the cloud');
	assert.deepEqual(router.candidates({ pin: 'm' }).map((m) => m.key), ['pc/m', 'cloud/m']);
});

test('the endpoint slot is released when the reader stops early', async () => {
	const registry = createRegistry([{ id: 'pc', provider: scriptedProvider([textStep('a long answer in several chunks')], 'm') }]);
	const provider = routedProvider({ router: createRouter(registry) });
	const now = new Date().toISOString();
	for await (const _chunk of provider.chat({ system: '', tools: [], messages: [{ id: 'u1', role: 'user', createdAt: now, content: [{ type: 'text', text: 'hi' }] }] })) break;
	assert.equal(registry.load('pc'), 0);
});
