/**
 * The model registry: configured inference endpoints, the models they serve, their health and their
 * load. With one endpoint everything goes there; with more, the router balances between them.
 */
import type { Provider } from '@wawjs/ai-core';
import { DATA_CLASSES, type DataClass, type Device, type ModelEntry, type ModelSpec, type Tier } from './types.js';

export interface EndpointDefinition {
	/** Stable ID, such as `pc-ollama` or `claude`. */
	id: string;
	/** An ai-core provider (`ollama({ host })`, `anthropic()`), configured for this endpoint. */
	provider: Provider;
	/** Where it runs. Default: this PC. */
	device?: Device;
	/** The models it serves. Default: the provider's default model with chat and tools. */
	models?: ModelSpec[];
	/** Requests it runs at once. Default 1 for PCs and phones, 4 for servers and cloud. */
	maxConcurrent?: number;
	/**
	 * The most sensitive data it may receive. Default `restricted` for devices of the user and
	 * `internal` for cloud endpoints.
	 */
	maxDataClass?: DataClass;
	/** Health probe. Default: the provider's `models()`, or always healthy when it has none. */
	health?: () => Promise<boolean>;
}

export interface EndpointStatus {
	id: string;
	provider: string;
	device: Device;
	available: boolean;
	active: number;
	maxConcurrent: number;
	failures: number;
	/** Rolling average latency of finished calls, in milliseconds. */
	latencyMs?: number;
	lastError?: string;
}

interface EndpointRecord {
	def: EndpointDefinition;
	device: Device;
	models: ModelSpec[];
	maxConcurrent: number;
	maxDataClass: DataClass;
	available: boolean;
	active: number;
	/** Attempts routed here that are scheduled but have not taken a slot yet. */
	reserved: number;
	failures: number;
	/** No new work before this time after repeated failures. */
	coolUntil: number;
	latencyMs?: number;
	lastError?: string;
	served: number;
}

const LOCAL_DEVICE: Device = { id: 'local', kind: 'pc' };

const defaultTier = (id: string): Tier => {
	const size = /(\d+(?:\.\d+)?)b\b/i.exec(id);
	if (size) {
		const b = Number(size[1]);
		return b < 6 ? 'small' : b < 30 ? 'medium' : 'large';
	}
	if (/haiku|mini|small/i.test(id)) return 'small';
	if (/sonnet|medium/i.test(id)) return 'medium';
	return 'large';
};

export const dataClassRank = (c: DataClass) => DATA_CLASSES.indexOf(c);

export interface RegistryOptions {
	/** Failures in a row before an endpoint rests. Default 2. */
	failureLimit?: number;
	/** How long a failing endpoint rests, in milliseconds. Default 30 seconds. */
	coolDownMs?: number;
	now?: () => number;
}

export class ModelRegistry {
	readonly #endpoints = new Map<string, EndpointRecord>();
	readonly #failureLimit: number;
	readonly #coolDownMs: number;
	readonly #now: () => number;

	constructor(endpoints: EndpointDefinition[] = [], options: RegistryOptions = {}) {
		this.#failureLimit = options.failureLimit ?? 2;
		this.#coolDownMs = options.coolDownMs ?? 30_000;
		this.#now = options.now ?? Date.now;
		for (const e of endpoints) this.add(e);
	}

	add(def: EndpointDefinition): this {
		if (!def.id?.trim()) throw new Error('registry: an endpoint needs an id');
		if (this.#endpoints.has(def.id)) throw new Error(`registry: two endpoints are named ${def.id}`);
		if (def.provider?.kind !== 'provider') throw new Error(`registry: endpoint ${def.id} needs a provider from defineProvider`);
		const device = def.device ?? LOCAL_DEVICE;
		const shared = device.kind === 'server' || device.kind === 'cloud';
		this.#endpoints.set(def.id, {
			def,
			device,
			models: def.models?.length ? def.models : [{ id: def.provider.model, capabilities: ['chat', 'tools'] }],
			maxConcurrent: Math.max(1, def.maxConcurrent ?? (shared ? 4 : 1)),
			maxDataClass: def.maxDataClass ?? (device.kind === 'cloud' ? 'internal' : 'restricted'),
			available: true,
			active: 0,
			reserved: 0,
			failures: 0,
			coolUntil: 0,
			served: 0,
		});
		return this;
	}

	remove(id: string): boolean {
		return this.#endpoints.delete(id);
	}

	get size(): number {
		return this.#endpoints.size;
	}

	provider(endpoint: string): Provider {
		const record = this.#endpoints.get(endpoint);
		if (!record) throw new Error(`registry: no endpoint ${endpoint}`);
		return record.def.provider;
	}

	/** Every routable model, available or not. */
	models(): ModelEntry[] {
		const now = this.#now();
		const out: ModelEntry[] = [];
		for (const [id, r] of this.#endpoints) {
			for (const m of r.models) {
				out.push({
					key: `${id}/${m.id}`,
					id: m.id,
					endpoint: id,
					provider: r.def.provider.name,
					device: r.device,
					capabilities: m.capabilities?.length ? m.capabilities : ['chat', 'tools'],
					tier: m.tier ?? defaultTier(m.id),
					cost: m.cost ?? (r.device.kind === 'cloud' ? 1 : 0),
					...(m.contextTokens ? { contextTokens: m.contextTokens } : {}),
					maxDataClass: r.maxDataClass,
					available: r.available && r.coolUntil <= now,
				});
			}
		}
		return out;
	}

	status(): EndpointStatus[] {
		return [...this.#endpoints.values()].map((r) => ({
			id: r.def.id,
			provider: r.def.provider.name,
			device: r.device,
			available: r.available && r.coolUntil <= this.#now(),
			active: r.active,
			maxConcurrent: r.maxConcurrent,
			failures: r.failures,
			...(r.latencyMs !== undefined ? { latencyMs: Math.round(r.latencyMs) } : {}),
			...(r.lastError ? { lastError: r.lastError } : {}),
		}));
	}

	/** Load of an endpoint, 0 when idle, 1 or more when full. */
	load(endpoint: string): number {
		const r = this.#endpoints.get(endpoint);
		return r ? (r.active + r.reserved) / r.maxConcurrent : Infinity;
	}

	/**
	 * Counts work routed to an endpoint before its calls start, so tasks scheduled together spread over equal
	 * endpoints. Call the returned function when the work ends.
	 */
	reserve(endpoint: string): () => void {
		const r = this.#endpoints.get(endpoint);
		if (!r) return () => {};
		r.reserved++;
		let done = false;
		return () => {
			if (done) return;
			done = true;
			r.reserved = Math.max(0, r.reserved - 1);
		};
	}

	/** Latency and how many calls an endpoint served, for balancing. */
	stats(endpoint: string): { latencyMs?: number; served: number } {
		const r = this.#endpoints.get(endpoint);
		return { latencyMs: r?.latencyMs, served: r?.served ?? 0 };
	}

	/** Probes every endpoint and records which ones answer. */
	async check(): Promise<EndpointStatus[]> {
		await Promise.all(
			[...this.#endpoints.values()].map(async (r) => {
				try {
					const ok = r.def.health ? await r.def.health() : r.def.provider.models ? (await r.def.provider.models(), true) : true;
					r.available = ok;
					if (ok) {
						r.failures = 0;
						r.coolUntil = 0;
						delete r.lastError;
					}
				} catch (error) {
					r.available = false;
					r.lastError = error instanceof Error ? error.message : String(error);
				}
			}),
		);
		return this.status();
	}

	/** Takes a slot on an endpoint. Call the returned function with the outcome when the call ends. */
	acquire(endpoint: string): (outcome: { ok: boolean; error?: string }) => void {
		const r = this.#endpoints.get(endpoint);
		if (!r) throw new Error(`registry: no endpoint ${endpoint}`);
		r.active++;
		const started = this.#now();
		let released = false;
		return ({ ok, error }) => {
			if (released) return;
			released = true;
			r.active = Math.max(0, r.active - 1);
			r.served++;
			if (ok) {
				const ms = this.#now() - started;
				r.latencyMs = r.latencyMs === undefined ? ms : r.latencyMs * 0.7 + ms * 0.3;
				r.failures = 0;
				delete r.lastError;
			} else {
				r.failures++;
				if (error) r.lastError = error;
				if (r.failures >= this.#failureLimit) r.coolUntil = this.#now() + this.#coolDownMs;
			}
		};
	}
}

export function createRegistry(endpoints: EndpointDefinition[] = [], options?: RegistryOptions): ModelRegistry {
	return new ModelRegistry(endpoints, options);
}
