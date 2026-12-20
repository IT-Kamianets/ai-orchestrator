/**
 * routedProvider: one ai-core provider in front of the whole registry. An existing agent passes it to
 * createAgent instead of a single provider and gets routing, balancing and fallback with no other
 * change. A session that names a model pins it.
 */
import { defineProvider, type Provider, type ProviderChunk, type ProviderRequest } from '@wawjs/ai-core';
import type { ModelInfo } from '@wawjs/ai-core';
import { classify, RoutingError, type Classifier, type Router } from './route.js';
import type { DataClass, ModelNeed, OrchestratorEvent, RoutingDecision } from './types.js';

export interface RoutedProviderOptions {
	router: Router;
	/** The provider name apps see. Default `routed`. */
	name?: string;
	/** Data class of the agent's conversations. Default `internal`. */
	dataClass?: DataClass;
	/** The device the prompts come from, for the phone rule. */
	origin?: string;
	/** Classifies the last user message to choose a tier. Default: the rule classifier. */
	classifier?: Classifier;
	/** Override what a call needs, such as vision for a photo request. */
	need?: (request: ProviderRequest, base: ModelNeed) => ModelNeed | Promise<ModelNeed>;
	/** Other models to try when the chosen one fails before it answers. Default 2. */
	fallbacks?: number;
	onEvent?: (event: OrchestratorEvent) => void;
}

/** The model ID meaning "let the router choose". */
export const AUTO_MODEL = 'auto';

const lastUser = (request: ProviderRequest) => [...request.messages].reverse().find((m) => m.role === 'user');

export function routedProvider(options: RoutedProviderOptions): Provider {
	const { router } = options;
	const fallbacks = options.fallbacks ?? 2;
	/** The model a turn started on, by the ID of its user message, so a tool loop stays on one model. */
	const sticky = new Map<string, string>();

	const needFor = async (request: ProviderRequest): Promise<ModelNeed> => {
		const user = lastUser(request);
		const text = (user?.content ?? []).map((p) => (p.type === 'text' ? p.text : '')).join('\n');
		const c = await classify(text, options.classifier);
		const base: ModelNeed = {
			capabilities: request.tools.length ? ['chat', 'tools'] : ['chat'],
			tier: c.tier,
			dataClass: options.dataClass ?? 'internal',
			...(options.origin ? { origin: options.origin } : {}),
			...(request.model && request.model !== AUTO_MODEL ? { pin: request.model } : {}),
		};
		return options.need ? options.need(request, base) : base;
	};

	return defineProvider({
		name: options.name ?? 'routed',
		model: AUTO_MODEL,
		async models(): Promise<ModelInfo[]> {
			const seen = new Set<string>();
			const out: ModelInfo[] = [{ id: AUTO_MODEL, label: 'Automatic: the router chooses' }];
			for (const m of router.registry.models()) {
				if (!seen.has(m.id)) {
					seen.add(m.id);
					out.push({ id: m.id, label: `${m.id} (${m.tier})` });
				}
				out.push({ id: m.key, label: `${m.id} on ${m.endpoint}` });
			}
			return out;
		},
		async *chat(request): AsyncIterable<ProviderChunk> {
			const need = await needFor(request);
			const user = lastUser(request);
			const stickyKey = user ? sticky.get(user.id) : undefined;
			const tried: string[] = [];
			let lastError: unknown;
			for (let i = 0; i <= fallbacks; i++) {
				let decision: RoutingDecision;
				try {
					const preferSticky = i === 0 && stickyKey && !need.pin ? router.candidates({ ...need, pin: stickyKey }).length > 0 : false;
					decision = router.select({ ...need, ...(preferSticky ? { pin: stickyKey } : {}), exclude: [...(need.exclude ?? []), ...tried] });
				} catch (error) {
					if (lastError && error instanceof RoutingError) break;
					throw error;
				}
				options.onEvent?.({ type: 'route', decision });
				if (user) {
					sticky.set(user.id, decision.key);
					while (sticky.size > 500) sticky.delete(sticky.keys().next().value!);
				}
				const release = router.registry.acquire(decision.endpoint);
				const provider = router.registry.provider(decision.endpoint);
				let started = false;
				let outcome: { ok: boolean; error?: string } = { ok: true };
				try {
					for await (const chunk of provider.chat({ ...request, model: decision.model })) {
						started = true;
						yield chunk;
					}
					return;
				} catch (error) {
					outcome = { ok: false, error: error instanceof Error ? error.message : String(error) };
					// Half an answer cannot be taken back: only a call that failed before it answered moves on.
					if (started || request.signal?.aborted) throw error;
					lastError = error;
					tried.push(decision.key);
				} finally {
					// Also when the consumer stops reading early: the slot never stays taken.
					release(outcome);
				}
			}
			throw lastError instanceof Error ? lastError : new Error(String(lastError));
		},
	});
}
