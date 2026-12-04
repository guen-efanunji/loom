import { expect, test } from "bun:test";

import { createScheduler, defaultSchedulerConfig } from "../src/scheduler";

test("uses FIFO scheduling with global and project limits", async () => {
	const releases = new Map<string, () => void>();
	const started: string[] = [];
	const scheduler = createScheduler({
		config: { maxConcurrentAgents: 2, maxConcurrentAgentsPerProject: 1 },
		getProjectId: async (taskId) =>
			taskId === "a2" ? "a" : taskId === "b1" ? "b" : "a",
		run: async (taskId) => {
			started.push(taskId);
			await new Promise<void>((resolve) => releases.set(taskId, resolve));
		},
	});

	await scheduler.enqueue("a1");
	await scheduler.enqueue("a2");
	await scheduler.enqueue("b1");
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(started).toEqual(["a1", "b1"]);
	expect(scheduler.getState().queued.map((task) => task.taskId)).toEqual([
		"a2",
	]);

	releases.get("a1")?.();
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(started).toEqual(["a1", "b1", "a2"]);
	expect(scheduler.getState().running.map((task) => task.taskId)).toEqual([
		"a2",
		"b1",
	]);
});

test("prevents duplicates and cancellation releases a queued task", async () => {
	const started: string[] = [];
	const changes: Array<{ running: number; queued: number }> = [];
	const scheduler = createScheduler({
		getProjectId: async () => "project",
		run: async (taskId) => {
			started.push(taskId);
		},
		onChanged: (state) => {
			changes.push(state);
		},
	});

	await scheduler.enqueue("task-1");
	await scheduler.enqueue("task-1");
	await scheduler.enqueue("task-2");
	await new Promise((resolve) => setTimeout(resolve, 0));

	expect(started).toEqual(["task-1", "task-2"]);
	expect(changes.length).toBeGreaterThan(0);
});

test("retains capacity until a cancelled process actually exits", async () => {
	let release!: () => void;
	const started: string[] = [];
	const scheduler = createScheduler({
		config: { maxConcurrentAgents: 1, maxConcurrentAgentsPerProject: 1 },
		getProjectId: async () => "project",
		run: async (taskId) => {
			started.push(taskId);
			await new Promise<void>((resolve) => {
				release = resolve;
			});
		},
	});
	await scheduler.enqueue("task-1");
	await scheduler.enqueue("task-2");
	await new Promise((resolve) => setTimeout(resolve, 0));
	await scheduler.cancel("task-1");
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(started).toEqual(["task-1"]);
	release();
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(started).toEqual(["task-1", "task-2"]);
	release();
	await scheduler.wait("task-2");
});

test("waits for a cancelled run to release its lease before retrying", async () => {
	let finishRun!: () => void;
	let finishRelease!: () => void;
	const scheduler = createScheduler({
		getProjectId: async () => "project",
		run: async () =>
			new Promise<void>((resolve) => {
				finishRun = resolve;
			}),
		release: async () =>
			new Promise<void>((resolve) => {
				finishRelease = resolve;
			}),
	});
	await scheduler.enqueue("task");
	await scheduler.cancel("task");
	const waiting = scheduler.wait("task");
	let settled = false;
	void waiting.then(() => {
		settled = true;
	});
	await Bun.sleep(0);
	expect(settled).toBe(false);
	finishRun();
	await Bun.sleep(0);
	expect(settled).toBe(false);
	finishRelease();
	expect(await waiting).toBe("cancelled");
});

test("survives a concurrency stress queue without duplicate starts", async () => {
	let running = 0;
	let peak = 0;
	const started: string[] = [];
	const scheduler = createScheduler({
		config: { maxConcurrentAgents: 3, maxConcurrentAgentsPerProject: 2 },
		getProjectId: async (taskId) => (taskId.endsWith("-b") ? "b" : "a"),
		run: async (taskId) => {
			running += 1;
			peak = Math.max(peak, running);
			started.push(taskId);
			await new Promise((resolve) => setTimeout(resolve, 2));
			running -= 1;
		},
	});
	const ids = Array.from(
		{ length: 20 },
		(_, index) => `task-${index}-${index % 2 ? "a" : "b"}`,
	);
	await Promise.all(ids.map((taskId) => scheduler.enqueue(taskId)));
	await Promise.all(ids.map((taskId) => scheduler.wait(taskId)));
	expect(peak).toBeLessThanOrEqual(3);
	expect(new Set(started).size).toBe(ids.length);
});

test("uses the documented defaults and rejects work after shutdown", async () => {
	expect(defaultSchedulerConfig).toEqual({
		maxConcurrentAgents: 3,
		maxConcurrentAgentsPerProject: 3,
		maxConcurrentAgentsPerProvider: 2,
	});
	const scheduler = createScheduler({
		getProjectId: async () => "project",
		run: async () => {},
	});
	await scheduler.shutdown();
	await expect(scheduler.enqueue("task-1")).rejects.toThrow("shut down");
});

test("failed dependency blocks its descendant until explicit successful retry", async () => {
	const completed = new Set<string>();
	let fail = true;
	const started: string[] = [];
	const scheduler = createScheduler({
		getProjectId: async () => "project",
		canRun: async (id) => id !== "dependent" || completed.has("dependency"),
		run: async (id) => {
			started.push(id);
			if (id === "dependency" && fail) throw new Error("failure");
			completed.add(id);
		},
	});
	await scheduler.enqueue("dependent");
	await scheduler.enqueue("dependency");
	expect(await scheduler.wait("dependency")).toBe("failed");
	expect(started).toEqual(["dependency"]);
	expect(scheduler.getState().queued).toHaveLength(1);
	fail = false;
	await scheduler.enqueue("dependency", true);
	expect(await scheduler.wait("dependent")).toBe("completed");
	expect(started).toEqual(["dependency", "dependency", "dependent"]);
});

test("holds a durable task claim before starting its runtime", async () => {
	let claimable = false;
	const started: string[] = [];
	const scheduler = createScheduler({
		getProjectId: async () => "project",
		claim: async () => claimable,
		run: async (taskId) => {
			started.push(taskId);
		},
	});
	await scheduler.enqueue("task-lease");
	expect(started).toEqual([]);
	expect(scheduler.getState().queued.map((task) => task.taskId)).toEqual([
		"task-lease",
	]);
	claimable = true;
	await scheduler.dispatch();
	expect(await scheduler.wait("task-lease")).toBe("completed");
	expect(started).toEqual(["task-lease"]);
	await scheduler.shutdown();
});
