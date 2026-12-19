/**
 * The shared contracts of AI ITKP orchestration. wawCode, openUnity and other agents build against
 * these types; the orchestrator, the registry and the task store implement them.
 */

/** What a model can do. Agents may add their own names; these are the ones the framework knows. */
export type Capability = 'chat' | 'tools' | 'vision' | 'speech' | 'structured' | 'embedding' | (string & {});

/**
 * How sensitive the data of a request is, from least to most. A model gets a request only when its
 * endpoint allows that class: restricted project content never reaches a cloud model by default.
 */
export type DataClass = 'public' | 'internal' | 'restricted';

export const DATA_CLASSES: readonly DataClass[] = ['public', 'internal', 'restricted'];

/** Model size class, used to pick the simplest capable model. */
export type Tier = 'small' | 'medium' | 'large';

export const TIERS: readonly Tier[] = ['small', 'medium', 'large'];

/** Where an inference endpoint runs. */
export type DeviceKind = 'pc' | 'server' | 'cloud' | 'phone';

export interface Device {
	/** Stable ID of the device, such as `office-pc` or `ivan-phone`. */
	id: string;
	kind: DeviceKind;
	label?: string;
}

/** One model an endpoint serves. */
export interface ModelSpec {
	/** The provider's model ID, such as `qwen3:8b` or `claude-opus-5-5`. */
	id: string;
	capabilities?: Capability[];
	tier?: Tier;
	/** Context window in tokens. */
	contextTokens?: number;
	/** Relative cost of one call, 0 for local models. Lower wins when everything else is equal. */
	cost?: number;
}

/** A routable model: one model on one endpoint. */
export interface ModelEntry extends Required<Pick<ModelSpec, 'id' | 'capabilities' | 'tier' | 'cost'>> {
	/** `<endpoint>/<model>`, stable across restarts. */
	key: string;
	endpoint: string;
	provider: string;
	device: Device;
	contextTokens?: number;
	/** The most sensitive data class this model may receive. */
	maxDataClass: DataClass;
	available: boolean;
}

/** What a request or a task needs from a model. */
export interface ModelNeed {
	capabilities?: Capability[];
	/** The smallest tier that can do the work. Default `small`. */
	tier?: Tier;
	dataClass?: DataClass;
	/** A model the user or agent pinned: a model ID or `<endpoint>/<model>`. */
	pin?: string;
	/** The device the prompt came from. Phones are used only for their own prompts or for what only they can do. */
	origin?: string;
	/** Model keys to leave out, such as ones that just failed. */
	exclude?: string[];
}

/** Why a model was chosen; kept with every attempt. */
export interface RoutingDecision {
	key: string;
	endpoint: string;
	model: string;
	device: string;
	reason: string;
	/** Other models that fit, best first, for fallback. */
	alternatives: string[];
}

/** What kind of request the agent received. */
export type Intent = 'conversation' | 'question' | 'action' | 'complex';

export interface Classification {
	intent: Intent;
	/** 0 to 1. Below the router's threshold the request is treated as the next stronger intent. */
	confidence: number;
	/** The tier a model needs to answer it. */
	tier: Tier;
	reason: string;
}

export type TaskState = 'pending' | 'running' | 'awaiting_approval' | 'succeeded' | 'failed' | 'cancelled' | 'blocked';

export const FINAL_STATES: readonly TaskState[] = ['succeeded', 'failed', 'cancelled', 'blocked'];

/** One check of a task result, such as a test run or a scene read-back. */
export interface Check {
	name: string;
	ok: boolean;
	output?: string;
}

/** What an executor returns for a task. Completion comes from evidence and checks, not from a model's word. */
export interface TaskResult {
	ok: boolean;
	summary: string;
	changedFiles?: string[];
	/** Tool outputs and other facts that show what happened. */
	evidence?: string[];
	checks?: Check[];
	/** What is left or could not be done. */
	unresolved?: string[];
	/** Structured output for dependent tasks. */
	data?: unknown;
}

export interface Usage {
	inputTokens: number;
	outputTokens: number;
}

/** One try of a task. */
export interface Attempt {
	n: number;
	executor: string;
	model?: string;
	endpoint?: string;
	device?: string;
	startedAt: string;
	endedAt?: string;
	ms?: number;
	usage?: Usage;
	outcome?: 'succeeded' | 'failed' | 'cancelled' | 'interrupted';
	error?: string;
}

/** What a planner writes for each step of a complex request. */
export interface TaskSpec {
	/** Short ID, unique in the plan, such as `api` or `t2`. */
	id: string;
	title: string;
	/** What the step must achieve, in plain words. */
	objective: string;
	dependsOn?: string[];
	/** The result the step should produce. */
	expected?: string;
	/** Files, URLs, scene IDs and other context the executor should read. */
	context?: string[];
	/** The executor that runs it. Default: the orchestrator's default executor. */
	executor?: string;
	need?: ModelNeed;
	/** Checks the executor must report as passed, such as `npm test`. */
	checks?: string[];
	/** Locks it holds while running: files, a repository, a Unity scene. Tasks sharing a lock never run at once. */
	locks?: string[];
	/** True when running it twice is harmless, so an interrupted run may simply restart. */
	idempotent?: boolean;
	maxAttempts?: number;
}

export interface Task extends Required<Pick<TaskSpec, 'id' | 'title' | 'objective' | 'dependsOn'>>, Omit<TaskSpec, 'id' | 'title' | 'objective' | 'dependsOn'> {
	state: TaskState;
	attempts: Attempt[];
	result?: TaskResult;
	/** Why it is blocked, failed or waiting. */
	note?: string;
	createdAt: string;
	updatedAt: string;
}

export type PlanState = 'planning' | 'running' | 'succeeded' | 'failed' | 'cancelled' | 'blocked';

/** One user request and its tasks, kept in a local file. */
export interface Plan {
	id: string;
	/** The original request. */
	prompt: string;
	origin?: string;
	dataClass: DataClass;
	classification: Classification;
	state: PlanState;
	tasks: Task[];
	replans: number;
	createdAt: string;
	updatedAt: string;
	/** Free fields an agent keeps with the plan, such as a session or project ID. */
	meta?: Record<string, unknown>;
}

/** Progress events, for terminals, apps and logs. Prompt text stays out of them. */
export type OrchestratorEvent =
	| { type: 'plan'; planId: string; state: PlanState }
	| { type: 'task'; planId: string; taskId: string; state: TaskState; note?: string }
	| { type: 'attempt'; planId: string; taskId: string; attempt: Attempt }
	| { type: 'route'; planId?: string; taskId?: string; decision: RoutingDecision };
