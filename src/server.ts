/**
 * serveTasks: the receiving side of remoteExecutor. Another environment (a server, the PC that hosts
 * Unity) runs tasks it receives with its own executor and tools and answers with the result. It keeps
 * a local record per task, so a task sent twice after a lost reply is not run twice.
 */
import { timingSafeEqual } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { join } from 'node:path';
import type { Approver } from '@wawjs/ai-core';
import type { ExecutionContext, Executor, RemoteTaskReply, RemoteTaskRequest } from './executor.js';
import { RoutingError, type Router } from './route.js';
import type { Plan, RoutingDecision, TaskResult, Usage } from './types.js';

export interface ServeTasksOptions {
	executor: Executor;
	/** Where task records are kept, such as `~/.<agent>/remote-tasks`. */
	folder: string;
	/** Default 53090. 0 picks a free port. */
	port?: number;
	/** Default 127.0.0.1. Any other address needs a token. */
	host?: string;
	token?: string;
	/** For executors that use a model. */
	router?: Router;
	/** Approvals on this host, such as the terminal of the person at that PC. Without one, privileged tools are refused. */
	approve?: Approver;
	/** Largest request body in bytes. Default 1 MB. */
	maxBody?: number;
}

export interface TaskServer {
	server: Server;
	url: string;
	close(): Promise<void>;
}

interface TaskRecord {
	/** unknown: the executor threw, so the attempt may have changed things; it is never replayed. */
	state: 'running' | 'done' | 'unknown';
	error?: string;
	attempt: number;
	result?: TaskResult;
	usage?: Usage;
	updatedAt: string;
}

const LOOPBACK = new Set(['127.0.0.1', '::1', 'localhost']);
const safe = (s: string) => s.replace(/[^\w.-]/g, '_').slice(0, 100);

export async function serveTasks(options: ServeTasksOptions): Promise<TaskServer> {
	const host = options.host ?? '127.0.0.1';
	if (!LOOPBACK.has(host) && !options.token) throw new Error('serveTasks: a token is required when listening beyond this computer');
	// Without a router a model-using executor would choose its model with no data policy.
	if (options.executor.usesModel !== false && !options.router) throw new Error('serveTasks: an executor that uses a model needs a router');
	const maxBody = options.maxBody ?? 1_000_000;
	const running = new Map<string, Promise<RemoteTaskReply>>();
	const file = (planId: string, taskId: string, attempt: number) => join(options.folder, `${safe(planId)}__${safe(taskId)}__${attempt}.json`);

	const read = async (planId: string, taskId: string, attempt: number): Promise<TaskRecord | undefined> => {
		try {
			return JSON.parse(await readFile(file(planId, taskId, attempt), 'utf8')) as TaskRecord;
		} catch {
			return undefined;
		}
	};
	const write = async (planId: string, taskId: string, record: TaskRecord) => {
		await mkdir(options.folder, { recursive: true });
		const target = file(planId, taskId, record.attempt);
		await writeFile(`${target}.tmp`, JSON.stringify(record), 'utf8');
		await rename(`${target}.tmp`, target);
	};

	const authorized = (req: IncomingMessage) => {
		if (!options.token) return true;
		const given = Buffer.from(req.headers.authorization ?? '');
		const wanted = Buffer.from(`Bearer ${options.token}`);
		return given.length === wanted.length && timingSafeEqual(given, wanted);
	};

	const send = (res: ServerResponse, status: number, body: unknown) => {
		res.writeHead(status, { 'content-type': 'application/json' });
		res.end(JSON.stringify(body));
	};

	const body = (req: IncomingMessage) =>
		new Promise<unknown>((resolve, reject) => {
			let size = 0;
			const chunks: Buffer[] = [];
			req.on('data', (c: Buffer) => {
				size += c.length;
				if (size > maxBody) {
					reject(new Error('too large'));
					req.destroy();
				} else chunks.push(c);
			});
			req.on('end', () => {
				try {
					resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
				} catch {
					reject(new Error('bad json'));
				}
			});
			req.on('error', reject);
		});

	class UnknownEffect extends Error {}

	/**
	 * The model for a request, chosen before anything is recorded. A coordinator's decision is pinned: this side runs
	 * that model or refuses, never another one in its name.
	 */
	const choose = (request: RemoteTaskRequest): RoutingDecision | undefined => {
		if (!options.router || options.executor.usesModel === false) return undefined;
		const tier = request.task.need?.tier ?? request.tier ?? 'medium';
		const need = { ...request.task.need, dataClass: request.dataClass, tier, ...(request.decision ? { pin: request.decision.key } : {}) };
		const decision = options.router.select(need);
		if (request.decision && decision.key !== request.decision.key) throw new RoutingError(`${request.decision.key} is not available here`);
		return decision;
	};

	const run = async (request: RemoteTaskRequest, signal: AbortSignal, decision?: RoutingDecision): Promise<RemoteTaskReply> => {
		const { planId, task, attempt } = request;
		const usage: Usage = { inputTokens: 0, outputTokens: 0 };
		await write(planId, task.id, { state: 'running', attempt, updatedAt: new Date().toISOString() });
		const plan: Plan = {
			id: planId,
			prompt: '',
			dataClass: request.dataClass,
			classification: { intent: 'action', confidence: 1, tier: task.need?.tier ?? request.tier ?? 'medium', reason: 'remote task' },
			state: 'running',
			tasks: [task],
			replans: 0,
			createdAt: task.createdAt,
			updatedAt: task.updatedAt,
		};
		const context: ExecutionContext = {
			plan,
			task,
			inputs: request.inputs ?? {},
			signal,
			...(options.router ? { router: options.router } : {}),
			...(options.approve ? { approve: options.approve } : {}),
			usage: (u) => {
				usage.inputTokens += u.inputTokens;
				usage.outputTokens += u.outputTokens;
			},
		};
		if (decision) context.decision = decision;
		let result: TaskResult;
		try {
			result = await options.executor.execute(context);
			const extra = (await options.executor.verify?.(context, result)) ?? [];
			if (extra.length) result = { ...result, checks: [...(result.checks ?? []), ...extra], ok: result.ok && extra.every((c) => c.ok) };
		} catch (error) {
			// A throw may come after a change: keep the effect unknown so nobody runs this attempt again blindly.
			const message = error instanceof Error ? error.message : String(error);
			await write(planId, task.id, { state: 'unknown', attempt, error: message, updatedAt: new Date().toISOString() });
			throw new UnknownEffect(message);
		}
		const reply: RemoteTaskReply = { result, usage };
		await write(planId, task.id, { state: 'done', attempt, result, usage, updatedAt: new Date().toISOString() });
		return reply;
	};

	const server = createServer(async (req, res) => {
		try {
			if (!authorized(req)) return send(res, 401, { error: 'unauthorized' });
			const url = new URL(req.url ?? '/', 'http://local');
			const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
			if (req.method === 'GET' && parts.length === 4 && parts[0] === 'v1' && parts[1] === 'tasks') {
				const attempt = Number(url.searchParams.get('attempt') ?? 1);
				const key = `${parts[2]}/${parts[3]}/${attempt}`;
				const record = await read(parts[2]!, parts[3]!, attempt);
				if (!record) return send(res, 404, { error: 'not_found' });
				// A running record with no run in this process was cut off by a restart: its effect is unknown.
				if (record.state === 'running' && !running.has(key)) return send(res, 200, { ...record, state: 'interrupted' });
				return send(res, 200, record);
			}
			if (req.method === 'POST' && url.pathname === '/v1/tasks') {
				const request = (await body(req)) as RemoteTaskRequest;
				if (!request?.planId || !request.task?.id || !request.task.objective) return send(res, 400, { error: 'bad_request' });
				request.attempt = Number.isInteger(request.attempt) && request.attempt > 0 ? request.attempt : 1;
				const key = `${request.planId}/${request.task.id}/${request.attempt}`;
				const stored = await read(request.planId, request.task.id, request.attempt);
				// A repeated send after a lost reply gets the stored reply, not a second run.
				if (stored?.state === 'done' && stored.result) return send(res, 200, { result: stored.result, usage: stored.usage });
				// Started before a restart and never finished, or failed with an unknown effect: running it again
				// could repeat its changes.
				if (stored?.state === 'unknown') {
					return send(res, 409, { error: 'unknown_effect', message: `This attempt failed with an unknown effect: ${stored.error ?? ''}. Check it, then send a new attempt.` });
				}
				if (stored?.state === 'running' && !running.has(key)) {
					return send(res, 409, { error: 'interrupted', message: 'This attempt was interrupted on this host and its effect is unknown. Check it, then send a new attempt.' });
				}
				let job = running.get(key);
				if (!job) {
					let decision: RoutingDecision | undefined;
					try {
						decision = choose(request);
					} catch (error) {
						// Nothing ran and nothing is recorded: the coordinator may send it elsewhere.
						return send(res, 422, { error: 'unroutable', message: error instanceof Error ? error.message : String(error) });
					}
					const controller = new AbortController();
					job = run(request, controller.signal, decision).finally(() => running.delete(key));
					running.set(key, job);
				}
				try {
					return send(res, 200, await job);
				} catch (error) {
					if (error instanceof UnknownEffect) return send(res, 502, { error: 'unknown_effect', message: error.message });
					throw error;
				}
			}
			send(res, 404, { error: 'not_found' });
		} catch (error) {
			send(res, 400, { error: error instanceof Error ? error.message : 'bad_request' });
		}
	});

	await new Promise<void>((resolve, reject) => {
		server.once('error', reject);
		server.listen(options.port ?? 53090, host, () => resolve());
	});
	const address = server.address() as AddressInfo;
	const shown = address.family === 'IPv6' ? `[${address.address}]` : address.address;
	return {
		server,
		url: `http://${shown}:${address.port}`,
		close: () => new Promise<void>((resolve) => server.close(() => resolve())),
	};
}
