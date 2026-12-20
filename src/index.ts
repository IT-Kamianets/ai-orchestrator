/**
 * ai-orchestrator: shared orchestration for IT Kamianets AI Framework (AI ITKP) agents.
 * https://ai.itkamianets.com/packages/ai-orchestrator
 */

export * from './types.js';
export { ModelRegistry, createRegistry, dataClassRank, type EndpointDefinition, type EndpointStatus, type RegistryOptions } from './registry.js';
export { Router, RoutingError, createRouter, classify, ruleClassifier, tierForIntent, type Classifier, type RouterOptions } from './route.js';
export { routedProvider, AUTO_MODEL, type RoutedProviderOptions } from './provider.js';
export { MemoryTaskStore, FileTaskStore, planFolder, type TaskStore } from './store.js';
export {
	defineExecutor,
	agentExecutor,
	remoteExecutor,
	taskPrompt,
	parseReport,
	checksFromEvents,
	runsCheck,
	CHECK_TOOL,
	type Executor,
	type ExecutionContext,
	type Inspection,
	type AgentExecutorOptions,
	type RemoteExecutorOptions,
	type RemoteTaskRequest,
	type RemoteTaskReply,
} from './executor.js';
export { serveTasks, type ServeTasksOptions, type TaskServer } from './server.js';
export {
	modelPlanner,
	parsePlan,
	validatePlan,
	findCycle,
	TASK_SPEC_SCHEMA,
	type Planner,
	type PlannerInput,
	type ReplanInput,
	type ModelPlannerOptions,
} from './planner.js';
export { Orchestrator, createOrchestrator, report, DEFAULT_LIMITS, type Limits, type OrchestratorOptions, type StartOptions, type RunOptions } from './orchestrator.js';
export { orchestratorTools, planTools, type OrchestratorToolsOptions } from './tools.js';

/** The npm name of this package. */
export const packageName = '@wawjs/ai-orchestrator';
