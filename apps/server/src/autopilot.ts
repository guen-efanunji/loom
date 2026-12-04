import { randomUUID } from "node:crypto";
import type {
	Database,
	PlanRepository,
	repositories,
	TaskRecord,
} from "@loom/db";
import {
	and,
	customAgentSkills,
	customAgents,
	desc,
	eq,
	isNull,
	or,
} from "@loom/db";
import {
	type AutomationService,
	runCommand,
	type TaskOrchestrator,
} from "@loom/orchestrator";
import { taskExecutorSchema } from "@loom/protocol";
import type { ProviderManager } from "@loom/providers";
import type { RuntimeModel } from "@loom/providers/core";
import { Hono } from "hono";
import { z } from "zod";

type Repos = ReturnType<typeof repositories>;

export type EligibleAutopilotAgent = {
	id: string;
	label: string;
	role: string;
	roleDescription: string | null;
	provider: string;
	modelId: string | null;
	systemInstructions: string;
	executionMode: string;
	approvalPolicy: string;
	projectId: string | null;
	skills: Array<{
		id: string;
		name: string;
		instructions: string;
	}>;
};

type TaskMatchInput = {
	id: string;
	title: string;
	description: string;
	suggestedFiles?: string[];
	acceptanceCriteria?: string[];
};

const ROLE_SIGNALS: Record<string, RegExp> = {
	uiux: /\b(ui|ux|design|desain|layout|mockup|wireframe|typography|color|warna|theme|tema|accessibility|a11y|responsive)\b/i,
	frontend:
		/\b(frontend|front-end|svelte|react|vue|component|komponen|page|halaman|view|form|modal|dialog|button|css|tailwind|html|client|browser|route)\b/i,
	backend:
		/\b(backend|back-end|api|endpoint|server|route|hono|database|db|sql|drizzle|schema|migration|migrasi|auth|webhook|cron|queue|service)\b/i,
	fullstack:
		/\b(fullstack|full-stack|full stack|integration|integrasi|end-to-end|e2e|feature|fitur)\b/i,
	qa: /\b(qa|test|testing|uji|unit test|integration test|spec|assert|regression|regresi|verify|verifikasi|lint|typecheck)\b/i,
	pm: /\b(pm|plan|planning|spec|spesifikasi|breakdown|requirements|acceptance|roadmap)\b/i,
};

const FILE_ROLE_HINTS: Array<{
	pattern: RegExp;
	role: string;
	weight: number;
}> = [
	{
		pattern: /\.(svelte|tsx|jsx|vue|css|scss|html)$/i,
		role: "frontend",
		weight: 4,
	},
	{
		pattern: /(?:^|\/)(test|tests|__tests__)\/|\.(test|spec)\.[cm]?[jt]sx?$/i,
		role: "qa",
		weight: 5,
	},
	{
		pattern:
			/(?:^|\/)(server|api|db|schema|migrations|backend|routes\/api)\/|\.sql$/i,
		role: "backend",
		weight: 4,
	},
	{
		pattern: /(?:^|\/)(design|ui|styles|theme)\//i,
		role: "uiux",
		weight: 3,
	},
];

const FALLBACK_ROLE_RANK: Record<string, number> = {
	fullstack: 4,
	backend: 3,
	frontend: 3,
	custom: 2,
	uiux: 1,
	qa: 1,
	pm: 0,
};

function tokenize(text: string): Set<string> {
	return new Set(text.toLowerCase().match(/[a-z0-9]{3,}/g) ?? []);
}

function parseStringArray(value: string | null | undefined): string[] {
	if (!value) return [];
	try {
		const parsed: unknown = JSON.parse(value);
		return Array.isArray(parsed)
			? parsed.filter((item): item is string => typeof item === "string")
			: [];
	} catch {
		return [];
	}
}

/**
 * Loads all active, writable, Kanban-enabled custom agents available to a project.
 */
export async function selectEligibleAutopilotAgents(
	db: Database,
	projectId: string,
	requestedAgentIds?: string[],
): Promise<EligibleAutopilotAgent[]> {
	const rows = await db
		.select()
		.from(customAgents)
		.where(
			and(
				eq(customAgents.status, "active"),
				eq(customAgents.allowKanban, true),
				or(
					eq(customAgents.projectId, projectId),
					isNull(customAgents.projectId),
				),
			),
		)
		.orderBy(desc(customAgents.updatedAt));

	const writable = rows.filter((agent) => agent.approvalPolicy !== "read_only");
	const filtered = requestedAgentIds?.length
		? writable.filter((agent) => requestedAgentIds.includes(agent.id))
		: writable;

	if (requestedAgentIds?.length) {
		const foundIds = new Set(filtered.map((agent) => agent.id));
		const missing = requestedAgentIds.filter((id) => !foundIds.has(id));
		if (missing.length) {
			throw new Error(
				"One or more selected agents are disabled, read-only, or unavailable for Kanban in this project.",
			);
		}
	}

	const result: EligibleAutopilotAgent[] = [];
	for (const agent of filtered) {
		const skills = await db
			.select()
			.from(customAgentSkills)
			.where(eq(customAgentSkills.agentId, agent.id))
			.orderBy(customAgentSkills.sortOrder);
		result.push({
			id: agent.id,
			label: agent.label,
			role: agent.role,
			roleDescription: agent.roleDescription,
			provider: agent.provider,
			modelId: agent.modelId,
			systemInstructions: agent.systemInstructions,
			executionMode: agent.executionMode,
			approvalPolicy: agent.approvalPolicy,
			projectId: agent.projectId,
			skills: skills
				.filter((skill) => skill.enabled && skill.allowKanban)
				.map((skill) => ({
					id: skill.id,
					name: skill.name,
					instructions: skill.instructions,
				})),
		});
	}
	return result;
}

/**
 * Matches a converted Kanban task to the best eligible registered agent based on
 * role keywords, suggested file paths, agent label/skills, and load balancing.
 */
export function matchAgentToTask(
	task: TaskMatchInput,
	agents: EligibleAutopilotAgent[],
	assignmentCounts = new Map<string, number>(),
): { agent: EligibleAutopilotAgent; reason: string } {
	if (!agents.length) {
		throw new Error(
			"No active writable Kanban agents are configured for this project.",
		);
	}
	const combinedText = [
		task.title,
		task.description,
		...(task.acceptanceCriteria ?? []),
	].join("\n");
	const taskWords = tokenize(combinedText);
	const files = task.suggestedFiles ?? [];

	const scored = agents.map((agent) => {
		let score = 0;
		const reasons: string[] = [];
		const role = agent.role.toLowerCase();

		const roleRegex = ROLE_SIGNALS[role];
		if (roleRegex?.test(combinedText)) {
			score += 4;
			reasons.push(`role:${role}`);
		}
		for (const file of files) {
			for (const hint of FILE_ROLE_HINTS) {
				if (hint.pattern.test(file) && hint.role === role) {
					score += hint.weight;
					reasons.push(`file:${role}`);
				}
			}
		}

		const labelLower = agent.label.toLowerCase();
		if (
			labelLower.length >= 2 &&
			combinedText.toLowerCase().includes(labelLower)
		) {
			score += 5;
			reasons.push(`label:${agent.label}`);
		}

		const profileWords = tokenize(
			[
				agent.roleDescription ?? "",
				...agent.skills.map((s) => `${s.name} ${s.instructions}`),
			].join(" "),
		);
		let overlap = 0;
		for (const word of profileWords) {
			if (taskWords.has(word)) overlap += 1;
		}
		if (overlap > 0) {
			score += Math.min(overlap, 6);
			reasons.push("skills");
		}

		// When a task has no specialized keywords, fullstack/general agents rank slightly higher.
		const roleBias = FALLBACK_ROLE_RANK[role] ?? 1;
		const load = assignmentCounts.get(agent.id) ?? 0;

		return { agent, score, roleBias, load, reasons };
	});

	scored.sort((a, b) => {
		if (b.score !== a.score) return b.score - a.score;
		// When both have zero or equal signal match, prefer balancing load across agents first,
		// then fallback role rank, then label.
		if (a.load !== b.load) return a.load - b.load;
		if (b.roleBias !== a.roleBias) return b.roleBias - a.roleBias;
		return a.agent.label.localeCompare(b.agent.label);
	});

	const winner = scored[0]!;
	return {
		agent: winner.agent,
		reason: winner.reasons[0] ?? `fallback:${winner.agent.role}`,
	};
}

function topologicalOrder(
	tasks: TaskRecord[],
	depsByTask: Map<string, string[]>,
): TaskRecord[] {
	const byId = new Map(tasks.map((task) => [task.id, task]));
	const visited = new Set<string>();
	const ordered: TaskRecord[] = [];
	const visit = (id: string) => {
		if (visited.has(id)) return;
		visited.add(id);
		for (const depId of depsByTask.get(id) ?? []) {
			if (byId.has(depId)) visit(depId);
		}
		const task = byId.get(id);
		if (task) ordered.push(task);
	};
	for (const task of tasks) visit(task.id);
	return ordered;
}

const autopilotLaunchSchema = z.object({
	task: z.string().trim().min(1, "Task description is required").max(20000),
	agentIds: z.array(z.string().min(1)).max(50).optional(),
	model: z
		.object({
			providerID: z.string().min(1),
			modelID: z.string().min(1),
		})
		.optional(),
	targetBranch: z.string().trim().min(1).max(200).optional(),
	autoMerge: z.boolean().default(false),
});

const autopilotReviseSchema = z.object({
	feedback: z
		.string()
		.trim()
		.min(1, "Revision instructions are required")
		.max(20000),
	agentIds: z.array(z.string().min(1)).max(50).optional(),
	model: z
		.object({
			providerID: z.string().min(1),
			modelID: z.string().min(1),
		})
		.optional(),
	autoMerge: z.boolean().optional(),
});

export type AutopilotCoordinatorOptions = {
	db: Database;
	repos: Repos;
	planStore: PlanRepository;
	automation: () => AutomationService;
	orchestrator: TaskOrchestrator;
	providers: ProviderManager;
	resolvePlannerModel: (
		requested?: RuntimeModel,
	) => Promise<RuntimeModel | undefined>;
	validateTargetBranch?: (projectId: string, branch?: string) => Promise<void>;
	errorResponse: (
		c: { json: (body: unknown, status?: number) => Response },
		err: unknown,
	) => Response;
};

export function createAutopilotCoordinator(
	options: AutopilotCoordinatorOptions,
) {
	const planPreferences = new Map<
		string,
		{ agentIds?: string[]; targetBranch?: string }
	>();
	const finalizingPlans = new Set<string>();

	function isPlanAutoMerge(sourceMessageId: string): boolean {
		return sourceMessageId.startsWith("autopilot-automerge-");
	}

	async function mergeReadyTasksInPlan(planId: string) {
		if (finalizingPlans.has(planId)) {
			return { merged: [] as string[], conflicts: [], errors: [] };
		}
		finalizingPlans.add(planId);
		try {
			const plan = await options.planStore.get(planId);
			if (!plan) throw new Error("Plan not found");
			const projectTasks = await options.repos.tasks.listByProject(
				plan.projectId,
			);
			const planTasks = projectTasks.filter((task) => task.planId === planId);
			const depsByTask = new Map<string, string[]>();
			for (const task of planTasks) {
				const deps = await options.planStore.dependencies(task.id);
				depsByTask.set(
					task.id,
					deps.map((dep) => dep.dependsOnTaskId),
				);
			}
			const ordered = topologicalOrder(planTasks, depsByTask);
			const merged: string[] = [];
			const conflicts: Array<{ taskId: string; files: string[] }> = [];
			const errors: Array<{ taskId: string; message: string }> = [];

			for (const task of ordered) {
				if (task.status !== "ready_to_merge") continue;
				try {
					const approved = await options.repos.taskReviews.latestApproved(
						task.id,
					);
					if (!approved) {
						await options.orchestrator.approveReview(task.id, "local-user", {
							forceManual: true,
						});
					}
					const result = await options.orchestrator.merge(task.id);
					if (result.merged) {
						merged.push(task.id);
					} else {
						conflicts.push(result.conflict);
					}
				} catch (error) {
					errors.push({
						taskId: task.id,
						message: error instanceof Error ? error.message : String(error),
					});
				}
			}
			return { merged, conflicts, errors };
		} finally {
			finalizingPlans.delete(planId);
		}
	}

	async function autoMergePlan(input: {
		planId: string;
		sourceMessageId: string;
	}) {
		if (!isPlanAutoMerge(input.sourceMessageId)) return;
		await mergeReadyTasksInPlan(input.planId);
	}

	async function assignConvertedTasks(input: {
		planId: string;
		projectId: string;
		taskIds: string[];
		automationMode: string;
	}) {
		const pref = planPreferences.get(input.planId);
		if (!pref && input.automationMode !== "auto-start") return;
		const agents = await selectEligibleAutopilotAgents(
			options.db,
			input.projectId,
			pref?.agentIds,
		).catch((error) => {
			if (pref) throw error;
			return [] as EligibleAutopilotAgent[];
		});
		if (!agents.length) {
			if (pref) {
				throw new Error(
					"No active writable Kanban agents are available to execute this autopilot run.",
				);
			}
			return;
		}
		const counts = new Map<string, number>();
		for (const taskId of input.taskIds) {
			const task = await options.repos.tasks.getById(taskId);
			if (!task || task.executorConfig) continue;
			const { agent } = matchAgentToTask(
				{
					id: task.id,
					title: task.title,
					description: task.description || task.prompt,
					suggestedFiles: parseStringArray(task.suggestedFiles),
					acceptanceCriteria: parseStringArray(task.acceptanceCriteria),
				},
				agents,
				counts,
			);
			counts.set(agent.id, (counts.get(agent.id) ?? 0) + 1);
			await options.repos.tasks.update(task.id, {
				executorConfig: JSON.stringify({ kind: "agent", agentId: agent.id }),
				...(pref?.targetBranch ? { targetBranch: pref.targetBranch } : {}),
			});
			await options.db
				.update(customAgents)
				.set({ lastUsedAt: new Date() })
				.where(eq(customAgents.id, agent.id));
		}
		planPreferences.delete(input.planId);
	}

	async function enrichTask(
		task: TaskRecord,
		agentMap: Map<string, EligibleAutopilotAgent>,
	) {
		let assignedAgent: {
			id: string;
			label: string;
			role: string;
			provider: string;
			modelId: string | null;
			approvalPolicy: string;
		} | null = null;
		if (task.executorConfig) {
			try {
				const parsed = taskExecutorSchema.parse(
					JSON.parse(task.executorConfig),
				);
				if (parsed.kind === "agent") {
					const found =
						agentMap.get(parsed.agentId) ??
						(await options.db.query.customAgents.findFirst({
							where: eq(customAgents.id, parsed.agentId),
						}));
					if (found) {
						assignedAgent = {
							id: found.id,
							label: found.label,
							role: found.role,
							provider: found.provider,
							modelId: found.modelId,
							approvalPolicy: found.approvalPolicy,
						};
					}
				}
			} catch {
				// Ignore malformed legacy executor config.
			}
		}
		const latestRun = await options.repos.agentRuns.getByTaskId(task.id);
		const reviews = await options.repos.taskReviews.list(task.id);
		return {
			id: task.id,
			projectId: task.projectId,
			planId: task.planId,
			title: task.title,
			description: task.description,
			prompt: task.prompt,
			status: task.status,
			priority: task.priority,
			targetBranch: task.targetBranch ?? null,
			acceptanceCriteria: parseStringArray(task.acceptanceCriteria),
			suggestedFiles: parseStringArray(task.suggestedFiles),
			assignedAgent,
			latestRun: latestRun
				? {
						id: latestRun.id,
						status: latestRun.status,
						effectiveProvider: latestRun.effectiveProvider ?? null,
						effectiveModel: latestRun.effectiveModel ?? null,
						outputSha: latestRun.outputSha ?? null,
						errorMessage: latestRun.errorMessage ?? null,
						startedAt: latestRun.startedAt?.toISOString() ?? null,
						completedAt: latestRun.completedAt?.toISOString() ?? null,
					}
				: null,
			latestReview: reviews[0]
				? {
						id: reviews[0].id,
						status: reviews[0].status,
						reviewerIdentity: reviews[0].reviewerIdentity,
						createdAt: reviews[0].createdAt.toISOString(),
					}
				: null,
			errorMessage: task.errorMessage ?? null,
			createdAt: task.createdAt.toISOString(),
			startedAt: task.startedAt?.toISOString() ?? null,
			completedAt: task.completedAt?.toISOString() ?? null,
		};
	}

	async function buildPlanSnapshot(planId: string) {
		const detail = await options.automation().detail(planId);
		const eligible = await selectEligibleAutopilotAgents(
			options.db,
			detail.plan.projectId,
		);
		const agentMap = new Map(eligible.map((agent) => [agent.id, agent]));
		const tasks = await Promise.all(
			detail.tasks.map(async (task) => ({
				...(await enrichTask(task, agentMap)),
				blockedBy: ["completed", "ready_to_merge", "merge_conflict"].includes(
					task.status,
				)
					? []
					: task.blockedBy,
			})),
		);
		return {
			plan: {
				...detail.plan,
				autoMerge: isPlanAutoMerge(detail.plan.sourceMessageId),
				startedAt: detail.plan.startedAt?.toISOString() ?? null,
				cancelledAt: detail.plan.cancelledAt?.toISOString() ?? null,
				convertedAt: detail.plan.convertedAt?.toISOString() ?? null,
				approvedAt: detail.plan.approvedAt?.toISOString() ?? null,
				createdAt: detail.plan.createdAt.toISOString(),
			},
			draft: detail.draft,
			tasks,
			progress: detail.progress,
			activity: detail.activity,
		};
	}

	async function resolveAutopilotPlannerModel(
		agents: EligibleAutopilotAgent[],
		requested?: RuntimeModel,
	): Promise<RuntimeModel | undefined> {
		if (requested) return options.resolvePlannerModel(requested);
		for (const agent of agents) {
			if (options.providers.get(agent.provider)?.status !== "connected") {
				continue;
			}
			if (agent.modelId) {
				try {
					return await options.resolvePlannerModel({
						providerID: agent.provider,
						modelID: agent.modelId,
					});
				} catch {
					// Fall through to general planner model resolution.
				}
			}
		}
		return options.resolvePlannerModel(undefined);
	}

	const app = new Hono();

	app.get("/projects/:projectId/autopilot", async (c) => {
		try {
			const projectId = c.req.param("projectId");
			const project = await options.repos.projects.getById(projectId);
			if (!project)
				return c.json({ error: { message: "Project not found" } }, 404);
			const [agents, plans] = await Promise.all([
				selectEligibleAutopilotAgents(options.db, projectId),
				options.automation().list(projectId),
			]);
			const autopilotPlans = plans.filter(
				(plan) =>
					plan.automationMode === "auto-start" ||
					plan.sourceMessageId.startsWith("autopilot-"),
			);
			const runs = await Promise.all(
				autopilotPlans.slice(0, 20).map((plan) => buildPlanSnapshot(plan.id)),
			);
			return c.json({ agents, runs });
		} catch (error) {
			return options.errorResponse(c, error);
		}
	});

	app.post("/projects/:projectId/autopilot", async (c) => {
		try {
			const projectId = c.req.param("projectId");
			const project = await options.repos.projects.getById(projectId);
			if (!project)
				return c.json({ error: { message: "Project not found" } }, 404);
			const body = autopilotLaunchSchema.parse(
				await c.req.json().catch(() => ({})),
			);
			if (options.validateTargetBranch) {
				await options.validateTargetBranch(projectId, body.targetBranch);
			}
			const agents = await selectEligibleAutopilotAgents(
				options.db,
				projectId,
				body.agentIds,
			);
			if (!agents.length) {
				return c.json(
					{
						error: {
							message:
								"No active writable Kanban agents found. Create or enable at least one coding agent in Settings → Agents.",
						},
					},
					400,
				);
			}
			const model = await resolveAutopilotPlannerModel(agents, body.model);
			const prefix = body.autoMerge ? "autopilot-automerge" : "autopilot";
			const created = await options.automation().createPlan({
				projectId,
				sourceMessageId: `${prefix}-${randomUUID()}`,
				message: body.task,
				automationMode: "auto-start",
				model,
			});
			planPreferences.set(created.planId, {
				agentIds: body.agentIds,
				targetBranch: body.targetBranch,
			});
			return c.json(
				{
					planId: created.planId,
					status: created.status,
					agents: agents.map((a) => ({
						id: a.id,
						label: a.label,
						role: a.role,
					})),
				},
				202,
			);
		} catch (error) {
			return options.errorResponse(c, error);
		}
	});

	app.get("/autopilot/:planId", async (c) => {
		try {
			return c.json(await buildPlanSnapshot(c.req.param("planId")));
		} catch (error) {
			return options.errorResponse(c, error);
		}
	});

	app.post("/autopilot/:planId/cancel", async (c) => {
		try {
			const planId = c.req.param("planId");
			planPreferences.delete(planId);
			await options.automation().cancel(planId);
			return c.json({ cancelled: true });
		} catch (error) {
			return options.errorResponse(c, error);
		}
	});

	app.post("/autopilot/:planId/retry", async (c) => {
		try {
			const planId = c.req.param("planId");
			const plan = await options.planStore.get(planId);
			if (!plan) return c.json({ error: { message: "Plan not found" } }, 404);
			if (plan.status === "failed" && !plan.convertedAt) {
				const agents = await selectEligibleAutopilotAgents(
					options.db,
					plan.projectId,
				);
				if (!agents.length) {
					return c.json(
						{
							error: {
								message:
									"No active writable Kanban agents found for this project.",
							},
						},
						400,
					);
				}
				const model = await resolveAutopilotPlannerModel(agents);
				await options.automation().retryPlan(planId, model);
				return c.json({ retried: "plan", planId }, 202);
			}
			if (plan.cancelledAt || plan.status === "failed") {
				await options.planStore.update(planId, {
					cancelledAt: null,
					errorMessage: null,
					status: "executing",
				});
			}
			const projectTasks = await options.repos.tasks.listByProject(
				plan.projectId,
			);
			const planTasks = projectTasks.filter((task) => task.planId === planId);
			const depsByTask = new Map<string, string[]>();
			for (const task of planTasks) {
				const deps = await options.planStore.dependencies(task.id);
				depsByTask.set(
					task.id,
					deps.map((dep) => dep.dependsOnTaskId),
				);
			}
			const retryable = topologicalOrder(
				planTasks.filter((task) =>
					["failed", "cancelled"].includes(task.status),
				),
				depsByTask,
			);
			const retriedTaskIds: string[] = [];
			for (const task of retryable) {
				try {
					await options.orchestrator.retry(task.id);
					retriedTaskIds.push(task.id);
				} catch (err) {
					const message = err instanceof Error ? err.message : String(err);
					if (message.includes("Retry dependencies first")) {
						await options.repos.tasks.update(task.id, {
							status: "blocked",
							errorMessage: null,
							startedAt: null,
							completedAt: null,
						});
						continue;
					}
					throw err;
				}
			}
			const afterRetry = await options.repos.tasks.listByProject(
				plan.projectId,
			);
			for (const task of afterRetry) {
				if (task.planId === planId && task.status === "blocked") {
					await options.orchestrator
						.refreshEligibility(task.id)
						.catch(() => false);
				}
			}
			const refreshed = await options.repos.tasks.listByProject(plan.projectId);
			for (const task of refreshed) {
				if (
					task.planId === planId &&
					["ready", "queued"].includes(task.status)
				) {
					await options.orchestrator.enqueue(task.id).catch(() => {});
				}
			}
			return c.json({ retried: "tasks", taskIds: retriedTaskIds }, 202);
		} catch (error) {
			return options.errorResponse(c, error);
		}
	});

	app.post("/autopilot/:planId/tasks/:taskId/retry", async (c) => {
		try {
			const planId = c.req.param("planId");
			const taskId = c.req.param("taskId");
			const plan = await options.planStore.get(planId);
			if (!plan) return c.json({ error: { message: "Plan not found" } }, 404);
			const task = await options.repos.tasks.getById(taskId);
			if (!task || task.planId !== planId) {
				return c.json({ error: { message: "Task not found in plan" } }, 404);
			}
			if (plan.cancelledAt || plan.status === "failed") {
				await options.planStore.update(planId, {
					cancelledAt: null,
					errorMessage: null,
					status: "executing",
				});
			}
			await options.orchestrator.retry(taskId);
			return c.json({ retried: true, taskId }, 202);
		} catch (error) {
			return options.errorResponse(c, error);
		}
	});

	app.delete("/autopilot/:planId", async (c) => {
		try {
			const planId = c.req.param("planId");
			const plan = await options.planStore.get(planId);
			if (!plan) return c.json({ error: { message: "Plan not found" } }, 404);
			const planTasks = (
				await options.repos.tasks.listByProject(plan.projectId)
			).filter((task) => task.planId === planId);
			const activeTask = planTasks.find((task) =>
				["running", "preparing"].includes(task.status),
			);
			if (activeTask) {
				return c.json(
					{
						error: {
							message:
								"Run masih berjalan; klik Cancel Run terlebih dahulu sebelum menghapus.",
						},
					},
					409,
				);
			}
			if (!plan.convertedAt && plan.status === "draft" && !plan.cancelledAt) {
				await options.automation().cancel(planId).catch(() => {});
			}
			planPreferences.delete(planId);
			for (const task of planTasks) {
				await options.orchestrator.removeTask(task.id, { force: true });
			}
			await options.planStore.delete(planId);
			return c.json({ deleted: true, planId });
		} catch (error) {
			return options.errorResponse(c, error);
		}
	});

	app.post("/autopilot/:planId/resume", async (c) => {
		try {
			const planId = c.req.param("planId");
			const plan = await options.planStore.get(planId);
			if (!plan) return c.json({ error: { message: "Plan not found" } }, 404);
			if (plan.cancelledAt) {
				return c.json(
					{ error: { message: "Cancelled autopilot runs cannot be resumed" } },
					409,
				);
			}
			const initialTasks = await options.repos.tasks.listByProject(
				plan.projectId,
			);
			for (const task of initialTasks) {
				if (task.planId !== planId) continue;
				if (task.status === "blocked") {
					await options.orchestrator
						.refreshEligibility(task.id)
						.catch(() => false);
				}
			}
			const currentTasks = await options.repos.tasks.listByProject(
				plan.projectId,
			);
			const startedTaskIds: string[] = [];
			for (const task of currentTasks) {
				if (
					task.planId === planId &&
					["ready", "queued"].includes(task.status)
				) {
					try {
						await options.orchestrator.enqueue(task.id);
						startedTaskIds.push(task.id);
					} catch {
						// Ignore already-scheduled tasks.
					}
				}
			}
			await options.orchestrator.getScheduler().dispatch();
			return c.json({ resumed: true, startedTaskIds }, 202);
		} catch (error) {
			return options.errorResponse(c, error);
		}
	});

	app.post("/autopilot/agents/:agentId/auto-write", async (c) => {
		try {
			const agentId = c.req.param("agentId");
			const agent = await options.db.query.customAgents.findFirst({
				where: eq(customAgents.id, agentId),
			});
			if (!agent) return c.json({ error: { message: "Agent not found" } }, 404);
			if (agent.approvalPolicy === "read_only") {
				return c.json(
					{
						error: {
							message:
								"Read-only agents must be updated from Settings → Agents.",
						},
					},
					409,
				);
			}
			await options.db
				.update(customAgents)
				.set({ approvalPolicy: "task_scoped_write", updatedAt: new Date() })
				.where(eq(customAgents.id, agentId));
			return c.json({ id: agentId, approvalPolicy: "task_scoped_write" });
		} catch (error) {
			return options.errorResponse(c, error);
		}
	});

	app.post("/autopilot/:planId/tasks/:taskId/approve-and-merge", async (c) => {
		try {
			const planId = c.req.param("planId");
			const taskId = c.req.param("taskId");
			const task = await options.repos.tasks.getById(taskId);
			if (!task || task.planId !== planId) {
				return c.json(
					{ error: { message: "Task does not belong to this autopilot run" } },
					404,
				);
			}
			if (task.status === "completed" && !task.workspaceId) {
				return c.json({ merged: true, alreadyCompleted: true });
			}
			if (task.status === "completed" && task.workspaceId) {
				await options.orchestrator.checkpoint(taskId);
			}
			const existingApproved =
				await options.repos.taskReviews.latestApproved(taskId);
			if (!existingApproved) {
				await options.orchestrator.approveReview(taskId, "local-user", {
					forceManual: true,
				});
			}
			const result = await options.orchestrator.merge(taskId);
			return c.json(result);
		} catch (error) {
			return options.errorResponse(c, error);
		}
	});

	app.post("/autopilot/:planId/merge-all", async (c) => {
		try {
			return c.json(await mergeReadyTasksInPlan(c.req.param("planId")));
		} catch (error) {
			return options.errorResponse(c, error);
		}
	});

	app.post("/autopilot/:planId/auto-merge", async (c) => {
		try {
			const planId = c.req.param("planId");
			const body = z
				.object({ enabled: z.boolean() })
				.parse(await c.req.json().catch(() => ({})));
			const plan = await options.planStore.get(planId);
			if (!plan) return c.json({ error: { message: "Plan not found" } }, 404);
			const nextSourceId = body.enabled
				? plan.sourceMessageId.startsWith("autopilot-automerge-")
					? plan.sourceMessageId
					: `autopilot-automerge-${plan.id}`
				: `autopilot-${plan.id}`;
			await options.planStore.update(planId, {
				sourceMessageId: nextSourceId,
			});
			let mergeResult:
				| Awaited<ReturnType<typeof mergeReadyTasksInPlan>>
				| undefined;
			if (body.enabled) {
				const rows = (
					await options.repos.tasks.listByProject(plan.projectId)
				).filter((row) => row.planId === planId);
				if (
					rows.length &&
					rows.every((row) =>
						["ready_to_merge", "completed"].includes(row.status),
					) &&
					rows.some((row) => row.status === "ready_to_merge")
				) {
					mergeResult = await mergeReadyTasksInPlan(planId);
				}
			}
			return c.json({ autoMerge: body.enabled, mergeResult });
		} catch (error) {
			return options.errorResponse(c, error);
		}
	});

	app.get("/autopilot/:planId/changes", async (c) => {
		try {
			const planId = c.req.param("planId");
			const plan = await options.planStore.get(planId);
			if (!plan) return c.json({ error: { message: "Plan not found" } }, 404);
			const project = await options.repos.projects.getById(plan.projectId);
			if (!project)
				return c.json({ error: { message: "Project not found" } }, 404);
			const projectTasks = await options.repos.tasks.listByProject(
				plan.projectId,
			);
			const planTasks = projectTasks.filter((task) => task.planId === planId);
			const fileMap = new Map<
				string,
				{ path: string; taskTitle: string; taskStatus: string }
			>();
			const taskDiffs: Array<{
				taskId: string;
				title: string;
				status: string;
				diff: string;
				files: string[];
			}> = [];

			for (const task of planTasks) {
				let diff = "";
				if (task.workspaceId) {
					diff = await options.orchestrator.diff(task.id).catch(() => "");
				} else if (task.status === "completed") {
					const run = await options.repos.agentRuns.getByTaskId(task.id);
					if (run?.baseSha && run?.outputSha && run.baseSha !== run.outputSha) {
						const res = await runCommand(
							"git",
							["diff", "--no-ext-diff", `${run.baseSha}..${run.outputSha}`],
							project.path,
						);
						if (res.exitCode === 0) diff = res.output;
					}
				}
				const files = [...diff.matchAll(/^diff --git a\/(.+?) b\/(.+)$/gm)].map(
					(match) => match[2] ?? match[1] ?? "",
				);
				for (const path of files) {
					if (!path) continue;
					fileMap.set(path, {
						path,
						taskTitle: task.title,
						taskStatus: task.status,
					});
				}
				if (diff.trim() || files.length) {
					taskDiffs.push({
						taskId: task.id,
						title: task.title,
						status: task.status,
						diff,
						files,
					});
				}
			}

			return c.json({
				totalFiles: fileMap.size,
				files: [...fileMap.values()],
				taskDiffs,
			});
		} catch (error) {
			return options.errorResponse(c, error);
		}
	});

	app.post("/autopilot/:planId/revise", async (c) => {
		try {
			const planId = c.req.param("planId");
			const plan = await options.planStore.get(planId);
			if (!plan) return c.json({ error: { message: "Plan not found" } }, 404);
			const body = autopilotReviseSchema.parse(
				await c.req.json().catch(() => ({})),
			);
			const agents = await selectEligibleAutopilotAgents(
				options.db,
				plan.projectId,
				body.agentIds,
			);
			if (!agents.length) {
				return c.json(
					{
						error: {
							message:
								"No active writable Kanban agents found for this project.",
						},
					},
					400,
				);
			}
			const existingTasks = (
				await options.repos.tasks.listByProject(plan.projectId)
			).filter((t) => t.planId === planId);
			const contextLines = existingTasks
				.map((t) => `- ${t.title} (${t.status})`)
				.join("\n");
			const revisionPrompt = [
				`Revision / bugfix request for previous autopilot run "${plan.title}":`,
				"",
				body.feedback,
				"",
				"Previous run context:",
				`Original request: ${plan.sourceMessage}`,
				contextLines ? `Completed/existing tasks:\n${contextLines}` : "",
				"",
				"Focus only on fixing the reported issues or requested adjustments. Keep independent page fixes parallel.",
			]
				.filter(Boolean)
				.join("\n");

			const autoMerge = body.autoMerge ?? isPlanAutoMerge(plan.sourceMessageId);
			const model = await resolveAutopilotPlannerModel(agents, body.model);
			const prefix = autoMerge ? "autopilot-automerge" : "autopilot";
			const created = await options.automation().createPlan({
				projectId: plan.projectId,
				sourceMessageId: `${prefix}-${randomUUID()}`,
				message: revisionPrompt,
				automationMode: "auto-start",
				model,
			});
			planPreferences.set(created.planId, {
				agentIds: body.agentIds,
			});
			return c.json(
				{
					planId: created.planId,
					status: created.status,
				},
				202,
			);
		} catch (error) {
			return options.errorResponse(c, error);
		}
	});

	return {
		app,
		assignConvertedTasks,
		autoMergePlan,
	};
}
