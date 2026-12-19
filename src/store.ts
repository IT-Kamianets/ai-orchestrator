/**
 * Where plans live. Always local files: one JSON file per plan in the agent's folder
 * (`~/.<agent>/plans`). Work sent to another environment comes back as a reply and is stored here.
 */
import { mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { agentFolder } from '@wawjs/ai-core';
import type { Plan } from './types.js';

export interface TaskStore {
	get(id: string): Promise<Plan | undefined>;
	save(plan: Plan): Promise<void>;
	/** Every plan, most recently updated first. */
	list(): Promise<Plan[]>;
	delete(id: string): Promise<void>;
}

const safeId = (id: string) => {
	if (!/^[\w.-]{1,100}$/.test(id) || id.startsWith('.')) throw new Error(`task store: bad plan id ${id}`);
	return id;
};

const byUpdated = (a: Plan, b: Plan) => b.updatedAt.localeCompare(a.updatedAt);

export class MemoryTaskStore implements TaskStore {
	readonly #plans = new Map<string, Plan>();
	async get(id: string) {
		const plan = this.#plans.get(id);
		return plan && structuredClone(plan);
	}
	async save(plan: Plan) {
		this.#plans.set(plan.id, structuredClone(plan));
	}
	async list() {
		return [...this.#plans.values()].map((p) => structuredClone(p)).sort(byUpdated);
	}
	async delete(id: string) {
		this.#plans.delete(id);
	}
}

export class FileTaskStore implements TaskStore {
	readonly folder: string;
	#queue: Promise<unknown> = Promise.resolve();

	constructor(folder: string) {
		this.folder = folder;
	}

	#file(id: string) {
		return join(this.folder, `${safeId(id)}.json`);
	}

	async get(id: string): Promise<Plan | undefined> {
		try {
			return JSON.parse(await readFile(this.#file(id), 'utf8')) as Plan;
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
			throw error;
		}
	}

	/** Writes through a temporary file and a rename, so a crash never leaves half a plan. */
	save(plan: Plan): Promise<void> {
		const run = this.#queue.then(async () => {
			await mkdir(this.folder, { recursive: true });
			const file = this.#file(plan.id);
			const tmp = `${file}.${process.pid}.tmp`;
			await writeFile(tmp, `${JSON.stringify(plan, null, 2)}\n`, 'utf8');
			await rename(tmp, file);
		});
		this.#queue = run.catch(() => undefined);
		return run;
	}

	async list(): Promise<Plan[]> {
		let names: string[];
		try {
			names = await readdir(this.folder);
		} catch (error) {
			if ((error as NodeJS.ErrnoException).code === 'ENOENT') return [];
			throw error;
		}
		const plans: Plan[] = [];
		for (const name of names.filter((n) => n.endsWith('.json'))) {
			try {
				plans.push(JSON.parse(await readFile(join(this.folder, name), 'utf8')) as Plan);
			} catch {
				// A broken file is skipped, not fatal.
			}
		}
		return plans.sort(byUpdated);
	}

	async delete(id: string): Promise<void> {
		await rm(this.#file(id), { force: true });
	}
}

/** `~/.<agent>/plans`: where an agent keeps its plans by default. */
export const planFolder = (agentName: string) => join(agentFolder(agentName), 'plans');
