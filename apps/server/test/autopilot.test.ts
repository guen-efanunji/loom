import { describe, expect, test } from "bun:test";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createDb, customAgents, repositories } from "@loom/db";
import type { AgentRunStatus, AgentRuntime } from "@loom/opencode";
import { TaskOrchestrator } from "@loom/orchestrator";
import { WorktreeManager } from "@loom/worktree";
import {
	type EligibleAutopilotAgent,
	matchAgentToTask,
} from "../src/autopilot";
import type { DaemonConfig } from "../src/config";
import { createApp } from "../src/index";

const config: DaemonConfig = {
	port: 4317,
	corsOrigin: "http://localhost:5173",
	token: "test-token",
};

async function runGit(args: string[], cwd: string) {
	const process = Bun.spawn(["git", ...args], {
		cwd,
		stdout: "pipe",
		stderr: "pipe",
	});
	return {
		stdout: await new Response(process.stdout).text(),
		stderr: await new Response(process.stderr).text(),
		exitCode: await process.exited,
	};
}

async function createRepository() {
	const root = await mkdtemp(join(tmpdir(), "loom-autopilot-repo-"));
	await runGit(["init", "-b", "main"], root);
	await runGit(["config", "user.name", "Loom"], root);
	await runGit(["config", "user.email", "loom@example.test"], root);
	await writeFile(join(root, "README.md"), "initial\n");
	await runGit(["add", "README.md"], root);
	await runGit(["commit", "-m", "initial"], root);
	return root;
}

class AutopilotFakeRuntime implements AgentRuntime {
	protected readonly sessions = new Map<
		string,
		{ cwd: string; status: AgentRunStatus; title: string; output?: string }
	>();
	private nextId = 0;

	async createSession(input: { cwd: string; title: string }) {
		const id = `autopilot-session-${++this.nextId}`;
		this.sessions.set(id, {
			cwd: input.cwd,
			status: "queued",
			title: input.title,
		});
		return { id };
	}

	async prompt(input: { sessionId: string; prompt: string }) {
		const session = this.sessions.get(input.sessionId);
		if (!session) throw new Error("Session not found");
		if (session.title === "Loom planner") {
			session.output = JSON.stringify({
				title: "User Profile Feature",
				summary: "Build backend API endpoint and frontend profile page.",
				tasks: [
					{
						key: "profile-api",
						title: "Build profile API endpoint",
						description:
							"Implement backend API route and schema for user profile.",
						priority: "high",
						dependencies: [],
						acceptanceCriteria: ["API endpoint updates profile"],
						suggestedFiles: ["apps/server/src/profile.ts"],
					},
					{
						key: "profile-ui",
						title: "Build profile UI page",
						description:
							"Create Svelte frontend component and form for user profile.",
						priority: "medium",
						dependencies: ["profile-api"],
						acceptanceCriteria: ["Profile form submits to API"],
						suggestedFiles: ["apps/web/src/routes/profile/+page.svelte"],
					},
				],
			});
			session.status = "completed";
			return;
		}
		const slug = session.title
			.toLowerCase()
			.replace(/[^a-z0-9]+/g, "-")
			.replace(/^-|-$/g, "");
		await writeFile(
			join(session.cwd, `${slug || "work"}.txt`),
			`${input.prompt}\n`,
		);
		session.output = `Completed ${session.title}`;
		session.status = "completed";
	}

	async readOutput(sessionId: string) {
		return { output: this.sessions.get(sessionId)?.output ?? "" };
	}

	async status(sessionId: string) {
		const session = this.sessions.get(sessionId);
		if (!session) throw new Error("Session not found");
		return session.status;
	}

	async wait(
		sessionId: string,
	): Promise<
		Exclude<AgentRunStatus, "queued" | "running" | "waiting_permission">
	> {
		const status = await this.status(sessionId);
		if (status === "completed" || status === "failed" || status === "cancelled")
			return status;
		throw new Error("Fake agent did not finish");
	}

	async abort(sessionId: string) {
		const session = this.sessions.get(sessionId);
		if (session) session.status = "cancelled";
	}

	async getDiff() {
		return [];
	}
}

function makeAgent(
	overrides: Partial<EligibleAutopilotAgent> &
		Pick<EligibleAutopilotAgent, "id" | "label" | "role">,
): EligibleAutopilotAgent {
	return {
		roleDescription: null,
		provider: "opencode",
		modelId: null,
		systemInstructions: "",
		executionMode: "on_demand",
		approvalPolicy: "ask_before_write",
		projectId: null,
		skills: [],
		...overrides,
	};
}

describe("autopilot matcher", () => {
	test("matches tasks to agents by role, suggested files, and load balancing", () => {
		const agents: EligibleAutopilotAgent[] = [
			makeAgent({ id: "fe", label: "Frontend Dev", role: "frontend" }),
			makeAgent({ id: "be", label: "Backend Dev", role: "backend" }),
			makeAgent({ id: "qa", label: "QA Engineer", role: "qa" }),
		];

		const bePick = matchAgentToTask(
			{
				id: "t1",
				title: "Create auth API endpoint",
				description: "Add database schema and Hono server route",
				suggestedFiles: ["apps/server/src/auth.ts"],
			},
			agents,
		);
		expect(bePick.agent.id).toBe("be");

		const fePick = matchAgentToTask(
			{
				id: "t2",
				title: "Build login Svelte page",
				description: "Create form component with Tailwind styling",
				suggestedFiles: ["apps/web/src/routes/login/+page.svelte"],
			},
			agents,
		);
		expect(fePick.agent.id).toBe("fe");

		const qaPick = matchAgentToTask(
			{
				id: "t3",
				title: "Add unit tests for login",
				description: "Verify regression suite passes",
				suggestedFiles: ["apps/web/test/login.test.ts"],
			},
			agents,
		);
		expect(qaPick.agent.id).toBe("qa");
	});

	test("balances load across equal-scoring agents", () => {
		const agents: EligibleAutopilotAgent[] = [
			makeAgent({ id: "fs-1", label: "Alpha", role: "fullstack" }),
			makeAgent({ id: "fs-2", label: "Beta", role: "fullstack" }),
		];
		const counts = new Map<string, number>();
		const first = matchAgentToTask(
			{ id: "t1", title: "General chore", description: "Update README" },
			agents,
			counts,
		);
		counts.set(first.agent.id, 1);
		const second = matchAgentToTask(
			{ id: "t2", title: "Another chore", description: "Update changelog" },
			agents,
			counts,
		);
		expect(first.agent.id).not.toBe(second.agent.id);
	});
});

describe("autopilot server workflow", () => {
	test("requires active writable Kanban agents and orchestrates end-to-end through review gate", async () => {
		const root = await createRepository();
		const home = await mkdtemp(join(tmpdir(), "loom-autopilot-home-"));
		const database = createDb({
			DATABASE_URL: `file:${join(home, "state.db")}`,
		});
		const repos = repositories(database);
		const project = await repos.projects.create({
			id: "project-autopilot",
			name: "autopilot-repo",
			path: root,
			defaultBranch: "main",
		});
		const runtime = new AutopilotFakeRuntime();
		const orchestrator = new TaskOrchestrator({
			...repos,
			reviews: repos.taskReviews,
			artifacts: repos.taskArtifacts,
			integrationLeases: repos.integrationLeases,
			worktree: new WorktreeManager({ home }),
			outputLog: { write: async () => {} },
			runtime,
			reviewPolicies: repos.reviewPolicies,
		});
		const daemon = await createApp({
			config,
			database,
			orchestrator,
			plannerRuntime: runtime,
			startOpenCode: false,
			initializeProviders: false,
		});

		const call = (path: string, init: RequestInit = {}) =>
			daemon.app.request(path, {
				...init,
				headers: {
					Authorization: "Bearer test-token",
					...(init.body ? { "Content-Type": "application/json" } : {}),
					...init.headers,
				},
			});

		try {
			// Fails clearly when no active writable Kanban agent exists.
			const emptyLaunch = await call(`/api/projects/${project.id}/autopilot`, {
				method: "POST",
				body: JSON.stringify({ task: "Build profile feature" }),
			});
			expect(emptyLaunch.status).toBe(400);

			// Register backend + frontend agents and a read-only agent (which must be excluded).
			await database.insert(customAgents).values([
				{
					id: "agent-be",
					projectId: project.id,
					label: "Backend Agent",
					role: "backend",
					provider: "opencode",
					status: "active",
					allowKanban: true,
					approvalPolicy: "task_scoped_write",
				},
				{
					id: "agent-fe",
					projectId: project.id,
					label: "Frontend Agent",
					role: "frontend",
					provider: "opencode",
					status: "active",
					allowKanban: true,
					approvalPolicy: "task_scoped_write",
				},
				{
					id: "agent-ro",
					projectId: project.id,
					label: "ReadOnly Agent",
					role: "qa",
					provider: "opencode",
					status: "active",
					allowKanban: true,
					approvalPolicy: "read_only",
				},
			]);

			const overviewRes = await call(`/api/projects/${project.id}/autopilot`);
			expect(overviewRes.status).toBe(200);
			const overview = (await overviewRes.json()) as {
				agents: Array<{ id: string }>;
				runs: unknown[];
			};
			expect(overview.agents.map((a) => a.id).sort()).toEqual([
				"agent-be",
				"agent-fe",
			]);

			const launchRes = await call(`/api/projects/${project.id}/autopilot`, {
				method: "POST",
				body: JSON.stringify({
					task: "Create profile API and Svelte profile UI",
				}),
			});
			expect(launchRes.status).toBe(202);
			const launched = (await launchRes.json()) as { planId: string };

			// Wait until both tasks auto-execute, auto-checkpoint, and pause at ready_to_merge.
			const deadline = Date.now() + 10_000;
			let snapshot!: {
				plan: { status: string };
				tasks: Array<{
					id: string;
					title: string;
					status: string;
					assignedAgent: { id: string } | null;
				}>;
				progress: { total: number; readyToMerge?: number; done: number };
			};
			while (Date.now() < deadline) {
				const res = await call(`/api/autopilot/${launched.planId}`);
				expect(res.status).toBe(200);
				snapshot = (await res.json()) as typeof snapshot;
				if (
					snapshot.tasks.some((t) => t.status === "failed") ||
					(snapshot.tasks.length === 2 &&
						snapshot.tasks.every((t) => t.status === "ready_to_merge"))
				) {
					break;
				}
				await Bun.sleep(50);
			}

			expect(snapshot.tasks).toHaveLength(2);
			const apiTask = snapshot.tasks.find((t) => t.title.includes("API"));
			const uiTask = snapshot.tasks.find((t) => t.title.includes("UI"));
			expect(apiTask?.status, JSON.stringify(snapshot.tasks)).toBe(
				"ready_to_merge",
			);
			expect(uiTask?.status).toBe("ready_to_merge");
			expect(apiTask?.assignedAgent?.id).toBe("agent-be");
			expect(uiTask?.assignedAgent?.id).toBe("agent-fe");
			expect(snapshot.progress.readyToMerge).toBe(2);

			// User approves & merges all ready tasks at the review gate.
			const mergeAllRes = await call(
				`/api/autopilot/${launched.planId}/merge-all`,
				{ method: "POST" },
			);
			expect(mergeAllRes.status).toBe(200);
			const merged = (await mergeAllRes.json()) as {
				merged: string[];
				conflicts: unknown[];
				errors: unknown[];
			};
			expect(merged.merged).toHaveLength(2);
			expect(merged.conflicts).toHaveLength(0);
			expect(merged.errors).toHaveLength(0);

			const finalRes = await call(`/api/autopilot/${launched.planId}`);
			const finalSnapshot = (await finalRes.json()) as typeof snapshot;
			expect(finalSnapshot.plan.status).toBe("completed");
			expect(finalSnapshot.progress.done).toBe(2);
		} finally {
			await daemon.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	test("unlocks and executes dependent tasks even when upstream completes without file changes and supports auto-write & resume", async () => {
		const root = await createRepository();
		const home = await mkdtemp(join(tmpdir(), "loom-autopilot-zero-diff-"));
		const database = createDb({
			DATABASE_URL: `file:${join(home, "state.db")}`,
		});
		const repos = repositories(database);
		const project = await repos.projects.create({
			id: "project-zero-diff",
			name: "zero-diff-repo",
			path: root,
			defaultBranch: "main",
		});

		class NoEditProducerRuntime extends AutopilotFakeRuntime {
			override async prompt(input: { sessionId: string; prompt: string }) {
				const session = this.sessions.get(input.sessionId);
				if (session?.title === "Build profile API endpoint") {
					// Simulate completing without modifying any files (e.g. permission denied or analysis only).
					session.output = "Checked API schema (no file edits)";
					session.status = "completed";
					return;
				}
				await super.prompt(input);
			}
		}

		const runtime = new NoEditProducerRuntime();
		const orchestrator = new TaskOrchestrator({
			...repos,
			reviews: repos.taskReviews,
			artifacts: repos.taskArtifacts,
			integrationLeases: repos.integrationLeases,
			worktree: new WorktreeManager({ home }),
			outputLog: { write: async () => {} },
			runtime,
			reviewPolicies: repos.reviewPolicies,
		});
		const daemon = await createApp({
			config,
			database,
			orchestrator,
			plannerRuntime: runtime,
			startOpenCode: false,
			initializeProviders: false,
		});

		const call = (path: string, init: RequestInit = {}) =>
			daemon.app.request(path, {
				...init,
				headers: {
					Authorization: "Bearer test-token",
					...(init.body ? { "Content-Type": "application/json" } : {}),
					...init.headers,
				},
			});

		try {
			await database.insert(customAgents).values([
				{
					id: "agent-be-ask",
					projectId: project.id,
					label: "Backend Agent",
					role: "backend",
					provider: "opencode",
					status: "active",
					allowKanban: true,
					approvalPolicy: "ask_before_write",
				},
				{
					id: "agent-fe-ask",
					projectId: project.id,
					label: "Frontend Agent",
					role: "frontend",
					provider: "opencode",
					status: "active",
					allowKanban: true,
					approvalPolicy: "ask_before_write",
				},
			]);

			const toggleRes = await call(
				"/api/autopilot/agents/agent-be-ask/auto-write",
				{ method: "POST" },
			);
			expect(toggleRes.status).toBe(200);
			expect(
				((await toggleRes.json()) as { approvalPolicy: string }).approvalPolicy,
			).toBe("task_scoped_write");

			const launchRes = await call(`/api/projects/${project.id}/autopilot`, {
				method: "POST",
				body: JSON.stringify({
					task: "Create profile API and Svelte profile UI",
				}),
			});
			expect(launchRes.status).toBe(202);
			const launched = (await launchRes.json()) as { planId: string };

			const deadline = Date.now() + 10_000;
			let snapshot!: {
				tasks: Array<{ id: string; title: string; status: string }>;
			};
			while (Date.now() < deadline) {
				const res = await call(`/api/autopilot/${launched.planId}`);
				expect(res.status).toBe(200);
				snapshot = (await res.json()) as typeof snapshot;
				const apiTask = snapshot.tasks.find((t) => t.title.includes("API"));
				const uiTask = snapshot.tasks.find((t) => t.title.includes("UI"));
				if (
					apiTask?.status === "completed" &&
					uiTask?.status === "ready_to_merge"
				) {
					break;
				}
				await Bun.sleep(50);
			}

			const apiTask = snapshot.tasks.find((t) => t.title.includes("API"));
			const uiTask = snapshot.tasks.find((t) => t.title.includes("UI"));
			expect(apiTask?.status).toBe("completed");
			expect(uiTask?.status).toBe("ready_to_merge");

			const resumeRes = await call(`/api/autopilot/${launched.planId}/resume`, {
				method: "POST",
			});
			expect(resumeRes.status).toBe(202);
		} finally {
			await daemon.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	test("auto-merges on completion even under automatic review policy, returns unified changes, and launches revisions", async () => {
		const root = await createRepository();
		const home = await mkdtemp(join(tmpdir(), "loom-autopilot-automerge-"));
		const database = createDb({
			DATABASE_URL: `file:${join(home, "state.db")}`,
		});
		const repos = repositories(database);
		const project = await repos.projects.create({
			id: "project-automerge",
			name: "automerge-repo",
			path: root,
			defaultBranch: "main",
		});
		await repos.reviewPolicies.set({
			projectId: project.id,
			mode: "automatic",
			reviewerExecutorJson: null,
			autoMerge: false,
			requiredChecksJson: "[]",
			maxRevisionRounds: 0,
		});
		const runtime = new AutopilotFakeRuntime();
		const orchestrator = new TaskOrchestrator({
			...repos,
			reviews: repos.taskReviews,
			artifacts: repos.taskArtifacts,
			integrationLeases: repos.integrationLeases,
			worktree: new WorktreeManager({ home }),
			outputLog: { write: async () => {} },
			runtime,
			reviewPolicies: repos.reviewPolicies,
		});
		const daemon = await createApp({
			config,
			database,
			orchestrator,
			plannerRuntime: runtime,
			startOpenCode: false,
			initializeProviders: false,
		});

		const call = (path: string, init: RequestInit = {}) =>
			daemon.app.request(path, {
				...init,
				headers: {
					Authorization: "Bearer test-token",
					...(init.body ? { "Content-Type": "application/json" } : {}),
					...init.headers,
				},
			});

		try {
			await database.insert(customAgents).values([
				{
					id: "agent-be-auto",
					projectId: project.id,
					label: "Backend Agent",
					role: "backend",
					provider: "opencode",
					status: "active",
					allowKanban: true,
					approvalPolicy: "task_scoped_write",
				},
				{
					id: "agent-fe-auto",
					projectId: project.id,
					label: "Frontend Agent",
					role: "frontend",
					provider: "opencode",
					status: "active",
					allowKanban: true,
					approvalPolicy: "task_scoped_write",
				},
			]);

			const launchRes = await call(`/api/projects/${project.id}/autopilot`, {
				method: "POST",
				body: JSON.stringify({
					task: "Build profile API and UI",
					autoMerge: true,
				}),
			});
			expect(launchRes.status).toBe(202);
			const launched = (await launchRes.json()) as { planId: string };

			const deadline = Date.now() + 10_000;
			let snapshot!: {
				plan: { status: string; autoMerge: boolean };
				progress: { total: number; done: number };
			};
			while (Date.now() < deadline) {
				const res = await call(`/api/autopilot/${launched.planId}`);
				expect(res.status).toBe(200);
				snapshot = (await res.json()) as typeof snapshot;
				if (snapshot.plan.status === "completed") break;
				await Bun.sleep(50);
			}

			expect(snapshot.plan.status).toBe("completed");
			expect(snapshot.plan.autoMerge).toBe(true);
			expect(snapshot.progress.done).toBe(2);

			const changesRes = await call(
				`/api/autopilot/${launched.planId}/changes`,
			);
			expect(changesRes.status).toBe(200);
			const changes = (await changesRes.json()) as {
				totalFiles: number;
				files: Array<{ path: string }>;
				taskDiffs: Array<{ taskId: string; diff: string }>;
			};
			expect(changes.totalFiles).toBeGreaterThanOrEqual(2);
			expect(changes.taskDiffs).toHaveLength(2);

			const reviseRes = await call(`/api/autopilot/${launched.planId}/revise`, {
				method: "POST",
				body: JSON.stringify({
					feedback: "Fix save button styling on profile UI",
				}),
			});
			expect(reviseRes.status).toBe(202);
			const revised = (await reviseRes.json()) as { planId: string };
			expect(revised.planId).not.toBe(launched.planId);
		} finally {
			await daemon.close();
			await rm(root, { recursive: true, force: true });
		}
	});

	test("retries cancelled autopilot runs and individual cancelled tasks, and deletes finished/cancelled runs", async () => {
		const root = await createRepository();
		const home = await mkdtemp(join(tmpdir(), "loom-autopilot-cancel-retry-"));
		const database = createDb({
			DATABASE_URL: `file:${join(home, "state.db")}`,
		});
		const repos = repositories(database);
		const project = await repos.projects.create({
			id: "project-cancel-retry",
			name: "cancel-retry-repo",
			path: root,
			defaultBranch: "main",
		});
		const runtime = new AutopilotFakeRuntime();
		const orchestrator = new TaskOrchestrator({
			...repos,
			reviews: repos.taskReviews,
			artifacts: repos.taskArtifacts,
			integrationLeases: repos.integrationLeases,
			worktree: new WorktreeManager({ home }),
			outputLog: { write: async () => {} },
			runtime,
			reviewPolicies: repos.reviewPolicies,
		});
		const daemon = await createApp({
			config,
			database,
			orchestrator,
			plannerRuntime: runtime,
			startOpenCode: false,
			initializeProviders: false,
		});

		const call = (path: string, init: RequestInit = {}) =>
			daemon.app.request(path, {
				...init,
				headers: {
					Authorization: "Bearer test-token",
					...(init.body ? { "Content-Type": "application/json" } : {}),
					...init.headers,
				},
			});

		try {
			await database.insert(customAgents).values([
				{
					id: "agent-be-cr",
					projectId: project.id,
					label: "Backend Agent",
					role: "backend",
					provider: "opencode",
					status: "active",
					allowKanban: true,
					approvalPolicy: "task_scoped_write",
				},
				{
					id: "agent-fe-cr",
					projectId: project.id,
					label: "Frontend Agent",
					role: "frontend",
					provider: "opencode",
					status: "active",
					allowKanban: true,
					approvalPolicy: "task_scoped_write",
				},
			]);

			const launchRes = await call(`/api/projects/${project.id}/autopilot`, {
				method: "POST",
				body: JSON.stringify({
					task: "Build profile API and UI",
				}),
			});
			expect(launchRes.status).toBe(202);
			const launched = (await launchRes.json()) as { planId: string };

			// Wait until tasks are created
			let snapshot!: {
				plan: { status: string; cancelledAt: string | null };
				tasks: Array<{ id: string; status: string }>;
			};
			const waitTasksDeadline = Date.now() + 8_000;
			while (Date.now() < waitTasksDeadline) {
				const res = await call(`/api/autopilot/${launched.planId}`);
				expect(res.status).toBe(200);
				snapshot = (await res.json()) as typeof snapshot;
				if (snapshot.tasks.length === 2) break;
				await Bun.sleep(40);
			}
			expect(snapshot.tasks).toHaveLength(2);

			// Cancel the run
			const cancelRes = await call(`/api/autopilot/${launched.planId}/cancel`, {
				method: "POST",
			});
			expect(cancelRes.status).toBe(200);

			// Wait for all active tasks to settle out of running/preparing and scheduler
			const settleDeadline = Date.now() + 8_000;
			while (Date.now() < settleDeadline) {
				const [res, schedRes] = await Promise.all([
					call(`/api/autopilot/${launched.planId}`),
					call("/api/scheduler"),
				]);
				snapshot = (await res.json()) as typeof snapshot;
				const sched = (await schedRes.json()) as {
					running: Array<{ taskId: string }>;
				};
				if (
					snapshot.tasks.every(
						(t) => !["running", "preparing"].includes(t.status),
					) &&
					sched.running.length === 0
				) {
					break;
				}
				await Bun.sleep(40);
			}
			await Bun.sleep(30);
			expect(snapshot.plan.cancelledAt).not.toBeNull();

			// Retrying the cancelled run must clear cancelledAt and NOT throw "Plan was cancelled"
			const retryRes = await call(`/api/autopilot/${launched.planId}/retry`, {
				method: "POST",
			});
			if (retryRes.status !== 202) {
				throw new Error(`Retry failed (${retryRes.status}): ${await retryRes.text()}`);
			}
			expect(retryRes.status).toBe(202);

			// Wait for completion after retry
			const completeDeadline = Date.now() + 3_000;
			while (Date.now() < completeDeadline) {
				const res = await call(`/api/autopilot/${launched.planId}`);
				snapshot = (await res.json()) as typeof snapshot;
				if (
					snapshot.tasks.every(
						(t) => t.status === "ready_to_merge" || t.status === "completed",
					)
				) {
					break;
				}
				await Bun.sleep(50);
			}
			expect(snapshot.plan.cancelledAt).toBeNull();
			expect(
				snapshot.tasks.map((t) => t.status),
			).toEqual(snapshot.tasks.map(() => expect.stringMatching(/^(ready_to_merge|completed)$/)));

			// Delete the autopilot run permanently
			const deleteRes = await call(`/api/autopilot/${launched.planId}`, {
				method: "DELETE",
			});
			expect(deleteRes.status).toBe(200);

			const afterDelete = await call(`/api/autopilot/${launched.planId}`);
			expect(afterDelete.status).toBe(404);
			const remainingTasks = await repos.tasks.listByProject(project.id);
			expect(remainingTasks).toHaveLength(0);
		} finally {
			await daemon.close();
			await rm(root, { recursive: true, force: true });
			await rm(home, { recursive: true, force: true });
		}
	});
});
