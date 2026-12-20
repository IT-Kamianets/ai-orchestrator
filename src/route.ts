/**
 * Request classification and model routing. The router picks the simplest capable model the data
 * policy allows, balances between endpoints that serve an equal model, and falls back when one fails.
 */
import { dataClassRank, type ModelRegistry } from './registry.js';
import { TIERS, type Classification, type Intent, type ModelEntry, type ModelNeed, type RoutingDecision, type Tier } from './types.js';

export class RoutingError extends Error {
	readonly code = 'no_model';
	constructor(message: string) {
		super(message);
		this.name = 'RoutingError';
	}
}

const tierRank = (t: Tier) => TIERS.indexOf(t);

export interface RouterOptions {
	/** Endpoint IDs to try first when everything else is equal, such as the user's preferred PC. */
	prefer?: string[];
}

export class Router {
	readonly registry: ModelRegistry;
	readonly #prefer: string[];

	constructor(registry: ModelRegistry, options: RouterOptions = {}) {
		this.registry = registry;
		this.#prefer = options.prefer ?? [];
	}

	/** The models that may take this need, best first. Empty when none fits. */
	candidates(need: ModelNeed = {}): ModelEntry[] {
		const caps = need.capabilities ?? [];
		const dataClass = need.dataClass ?? 'internal';
		const exclude = new Set(need.exclude ?? []);
		let fit = this.registry
			.models()
			.filter((m) => m.available && !exclude.has(m.key))
			.filter((m) => caps.every((c) => m.capabilities.includes(c)))
			.filter((m) => dataClassRank(m.maxDataClass) >= dataClassRank(dataClass));

		if (need.pin) {
			const pin = need.pin;
			// A full key (`<endpoint>/<model>`) pins that endpoint: the orchestrator chose it under the plan's data
			// policy, so it never moves. A model ID alone may run on any endpoint that serves it.
			const exact = this.registry.models().some((m) => m.key === pin);
			fit = fit.filter((m) => (exact ? m.key === pin : m.id === pin));
		}

		// Phones take only the prompts they received, or work only a phone can do.
		const others = fit.filter((m) => m.device.kind !== 'phone');
		fit = fit.filter((m) => m.device.kind !== 'phone' || m.device.id === need.origin || others.length === 0);

		const wanted = tierRank(need.tier ?? 'small');
		const strongest = Math.max(-1, ...fit.map((m) => tierRank(m.tier)));
		const target = Math.min(wanted, strongest);
		const preferIndex = (endpoint: string) => {
			const i = this.#prefer.indexOf(endpoint);
			return i < 0 ? this.#prefer.length : i;
		};
		const score = (m: ModelEntry) => {
			const rank = tierRank(m.tier);
			const stats = this.registry.stats(m.endpoint);
			return [
				rank < target ? 1 : 0, // too weak goes last
				Math.abs(rank - target), // the simplest capable model
				m.cost,
				m.device.id === need.origin ? 0 : 1,
				preferIndex(m.endpoint),
				Math.min(1, this.registry.load(m.endpoint)), // balance: a free endpoint before a full one
				stats.latencyMs ?? 0,
				stats.served, // spread equal endpoints round robin
			];
		};
		return fit
			.map((m) => ({ m, s: score(m) }))
			.sort((a, b) => {
				for (let i = 0; i < a.s.length; i++) if (a.s[i] !== b.s[i]) return a.s[i]! - b.s[i]!;
				return a.m.key.localeCompare(b.m.key);
			})
			.map(({ m }) => m);
	}

	/** Picks one model or throws RoutingError saying what blocks the request. */
	select(need: ModelNeed = {}): RoutingDecision {
		const list = this.candidates(need);
		const best = list[0];
		if (!best) throw new RoutingError(this.#why(need));
		const wanted = need.tier ?? 'small';
		const reasons = [
			need.pin ? `pinned ${need.pin}` : `tier ${best.tier} for ${wanted}`,
			need.capabilities?.length ? `needs ${need.capabilities.join(', ')}` : '',
			`data ${need.dataClass ?? 'internal'}`,
			this.registry.size > 1 ? `load ${Math.round(this.registry.load(best.endpoint) * 100)}%` : '',
			tierRank(best.tier) < tierRank(wanted) ? 'weaker than asked: no stronger model is available' : '',
		].filter(Boolean);
		return {
			key: best.key,
			endpoint: best.endpoint,
			model: best.id,
			device: best.device.id,
			reason: reasons.join('; '),
			alternatives: list.slice(1).map((m) => m.key),
		};
	}

	#why(need: ModelNeed): string {
		const all = this.registry.models();
		if (!all.length) return 'No inference endpoint is configured.';
		if (!all.some((m) => m.available)) return 'No inference endpoint is available right now.';
		if (need.pin && !all.some((m) => m.key === need.pin || m.id === need.pin)) return `The pinned model ${need.pin} is not configured.`;
		const caps = need.capabilities ?? [];
		if (!all.some((m) => caps.every((c) => m.capabilities.includes(c)))) return `No model can do: ${caps.join(', ')}.`;
		if (!all.some((m) => dataClassRank(m.maxDataClass) >= dataClassRank(need.dataClass ?? 'internal')))
			return `No endpoint may receive ${need.dataClass} data.`;
		return 'Every model that fits is unavailable or excluded.';
	}
}

export function createRouter(registry: ModelRegistry, options?: RouterOptions): Router {
	return new Router(registry, options);
}

// Classification

export type Classifier = (text: string) => Classification | Promise<Classification>;

const TIER_OF: Record<Intent, Tier> = { conversation: 'small', question: 'medium', action: 'medium', complex: 'large' };
const STRONGER: Record<Intent, Intent> = { conversation: 'question', question: 'action', action: 'complex', complex: 'complex' };

/** Matches whole words in any script: `\b` only knows Latin letters. */
const words = (list: string, opts: { start?: boolean; end?: boolean } = {}) =>
	new RegExp(`${opts.start ? '^' : ''}(?<![\\p{L}\\d_])(${list})(?![\\p{L}\\d_])${opts.end ? '[\\s!.,]*$' : ''}`, 'iu');

const GREETING = words('hi|hello|hey|thanks|thank you|ok|okay|good morning|good evening|привіт|дякую|добрий день|доброго ранку|добрий вечір|ок', { start: true, end: true });
const QUESTION = words('what|how|why|where|which|when|who|can|could|does|do|is|are|should|explain|що|як|чому|де|який|яка|які|коли|хто|чи|поясни', { start: true });
const ACTION = words(
	'add|create|make|fix|change|update|remove|delete|rename|move|place|put|rotate|open|run|install|write|set|deploy|commit|додай|створи|зроби|виправ|зміни|онови|видали|перейменуй|перемісти|постав|поверни|відкрий|запусти|встанови|напиши',
);
const COMPLEX = words(
	'implement|build|refactor|migrate|redesign|integrate|furnish|end to end|whole|entire|all of|step by step|реалізуй|побудуй|перероби|мігруй|інтегруй|облаштуй|умеблюй|повністю',
);

/** A fast rule classifier that needs no model. Good enough to choose a tier; escalate when unsure. */
export const ruleClassifier: Classifier = (raw) => {
	const text = raw.trim();
	const lines = text.split(/\n/).filter((l) => l.trim());
	const listItems = lines.filter((l) => /^\s*([-*]|\d+[.)])\s/.test(l)).length;
	const actions = (text.match(new RegExp(ACTION.source, 'giu')) ?? []).length;
	const make = (intent: Intent, confidence: number, reason: string): Classification => ({ intent, confidence, tier: TIER_OF[intent], reason });

	if (!text) return make('conversation', 1, 'empty');
	if (GREETING.test(text)) return make('conversation', 0.95, 'greeting or thanks');
	if (COMPLEX.test(text) || listItems >= 3 || actions >= 3 || text.length > 600) {
		return make('complex', listItems >= 3 || COMPLEX.test(text) ? 0.8 : 0.6, 'several steps or a large change');
	}
	if (ACTION.test(text) && !/\?\s*$/.test(text)) return make('action', actions >= 2 ? 0.6 : 0.75, 'asks for a change');
	if (/\?\s*$/.test(text) || QUESTION.test(text)) return make('question', 0.75, 'asks a question');
	if (text.length < 40) return make('conversation', 0.5, 'short message');
	return make('question', 0.4, 'no clear signal');
};

/**
 * Classifies a request and moves an uncertain answer one step stronger, so a doubtful request gets
 * the more careful treatment instead of the cheaper one.
 */
export async function classify(text: string, classifier: Classifier = ruleClassifier, threshold = 0.5): Promise<Classification> {
	let c: Classification;
	try {
		c = await classifier(text);
	} catch {
		c = await ruleClassifier(text);
	}
	if (!Object.hasOwn(TIER_OF, c.intent)) c = await ruleClassifier(text);
	if (c.confidence < threshold && c.intent !== 'complex') {
		const intent = STRONGER[c.intent];
		return { intent, confidence: c.confidence, tier: TIER_OF[intent], reason: `${c.reason}; unsure, treated as ${intent}` };
	}
	return { ...c, tier: c.tier ?? TIER_OF[c.intent] };
}

export const tierForIntent = (intent: Intent): Tier => TIER_OF[intent];
