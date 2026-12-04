<script lang="ts">
	import {
		Activity,
		Bot,
		Bug,
		CheckCircle2,
		CircleAlert,
		Layout,
		LoaderCircle,
		Network,
		Pause,
		Play,
		Radio,
		RefreshCw,
		RotateCcw,
		Server,
		ShieldAlert,
		ShieldCheck,
		SkipForward,
	} from "@lucide/svelte";
	import { onDestroy, onMount } from "svelte";
	import { toast } from "svelte-sonner";
	import { Badge } from "$lib/components/ui/badge";
	import { Button } from "$lib/components/ui/button";
	import { ScrollArea } from "$lib/components/ui/scroll-area";
	import * as Tabs from "$lib/components/ui/tabs";
	import {
		type AutopilotAgent,
		type AutopilotRun,
		type AutopilotTask,
		type CustomAgentMonitorItem,
		type CustomAgentRunMonitorItem,
		daemon,
		type PermissionRequest,
		type Project,
		parseDaemonEvent,
		provisionDaemonToken,
		type SchedulerState,
		type Task,
		websocketProtocols,
		websocketUrl,
	} from "$lib/daemon";
	import { cn } from "$lib/utils";

	type AgentLaneKey = "fullstack" | "frontend" | "qa";
	type NodeState = "waiting" | "active" | "done" | "error";
	type PipeId = "fs-fe" | "fe-qa" | "fs-qa";

	type LiveActivity = {
		id: string;
		tool: string;
		status: "running" | "completed" | "error";
		input?: Record<string, unknown>;
		output?: string;
		error?: string;
	};

	type LiveProgress = {
		id: string;
		stage: string;
		message: string;
		timestamp: string;
	};

	type FlowLogItem = {
		id: string;
		ts: string;
		agent: string;
		badge: string;
		tone: "primary" | "success" | "error" | "neutral";
		msg: string;
	};

	type SimLaneSnapshot = {
		state: NodeState;
		task: string;
		metric: string;
	};

	type SimStep = {
		stage: string;
		fs: SimLaneSnapshot;
		fe: SimLaneSnapshot;
		qa: SimLaneSnapshot;
		pipes: PipeId[];
		log: {
			agent: string;
			badge: string;
			tone: FlowLogItem["tone"];
			msg: string;
		};
	};

	type LaneView = {
		key: AgentLaneKey;
		title: string;
		subtitle: string;
		state: NodeState;
		taskSummary: string;
		metric: string;
		artifacts: string[];
		handoffText: string;
		pendingPermissions: PermissionRequest[];
		outputTail: string;
	};

	const SIM_STEPS: SimStep[] = [
		{
			stage: "fullstack",
			fs: {
				state: "active" as NodeState,
				task: "Menyusun endpoint REST /api/orders & skema migrasi DB.",
				metric: "3 file · 1.4s",
			},
			fe: {
				state: "waiting" as NodeState,
				task: "Menunggu kontrak API dari Fullstack Agent.",
				metric: "0 file · —",
			},
			qa: {
				state: "waiting" as NodeState,
				task: "Siap menguji integrasi API Fullstack dan UI Frontend.",
				metric: "0/14 uji · —",
			},
			pipes: ["fs-fe"] as PipeId[],
			log: {
				agent: "Fullstack",
				badge: "Memproses",
				tone: "primary" as const,
				msg: "Membuat endpoint POST /api/orders & schema.sql",
			},
		},
		{
			stage: "frontend",
			fs: {
				state: "done" as NodeState,
				task: "Endpoint & kontrak JSON selesai dikirim ke Frontend.",
				metric: "3 file · 1.8s",
			},
			fe: {
				state: "active" as NodeState,
				task: "Membangun form checkout & mengikat state ke API.",
				metric: "4 komponen · 1.2s",
			},
			qa: {
				state: "waiting" as NodeState,
				task: "Menerima kontrak backend sebagai acuan test suite.",
				metric: "0/14 uji · —",
			},
			pipes: ["fe-qa", "fs-qa"] as PipeId[],
			log: {
				agent: "Frontend",
				badge: "Handoff",
				tone: "primary" as const,
				msg: "Menerima kontrak API; merakit komponen CheckoutForm",
			},
		},
		{
			stage: "qa",
			fs: {
				state: "done" as NodeState,
				task: "Endpoint terverifikasi dan siap diuji end-to-end.",
				metric: "3 file · 1.8s",
			},
			fe: {
				state: "done" as NodeState,
				task: "Komponen UI & validasi form selesai dibangun.",
				metric: "4 komponen · 2.1s",
			},
			qa: {
				state: "active" as NodeState,
				task: "Menjalankan 14 skenario uji integrasi & E2E.",
				metric: "11/14 uji · 1.5s",
			},
			pipes: ["fs-qa", "fe-qa"] as PipeId[],
			log: {
				agent: "Tester / QA",
				badge: "Menguji",
				tone: "primary" as const,
				msg: "Menjalankan Playwright E2E + audit respons API",
			},
		},
		{
			stage: "done",
			fs: {
				state: "done" as NodeState,
				task: "Lolos audit kontrak & performa respons API.",
				metric: "3 file · 1.8s",
			},
			fe: {
				state: "done" as NodeState,
				task: "Lolos audit aksesibilitas & state loading/error.",
				metric: "4 komponen · 2.1s",
			},
			qa: {
				state: "done" as NodeState,
				task: "Semua 14 skenario uji Fullstack + Frontend lolos.",
				metric: "14/14 uji · 2.3s",
			},
			pipes: [] as PipeId[],
			log: {
				agent: "Tester / QA",
				badge: "Lolos QA",
				tone: "success" as const,
				msg: "14/14 skenario lulus. Siap deploy ke staging.",
			},
		},
	];

	const SIM_FAIL_STEP: SimStep = {
		stage: "qa-fail",
		fs: {
			state: "done" as NodeState,
			task: "Endpoint mengembalikan status 422 untuk input kosong.",
			metric: "3 file · 1.8s",
		},
		fe: {
			state: "error" as NodeState,
			task: "Perlu revisi: pesan error 422 belum tampil di UI.",
			metric: "4 komponen · 2.1s",
		},
		qa: {
			state: "error" as NodeState,
			task: "Ditemukan 1 kegagalan di validasi form Frontend.",
			metric: "13/14 uji · 2.2s",
		},
		pipes: ["fe-qa"] as PipeId[],
		log: {
			agent: "Tester / QA",
			badge: "Perlu Revisi",
			tone: "error" as const,
			msg: "Gagal pada test #12: Frontend belum tangani error 422",
		},
	};

	const SIM_META: Record<
		AgentLaneKey,
		{
			title: string;
			subtitle: string;
			inspectorTitle: string;
			inspectorRole: string;
			artifacts: string[];
			handoff: string;
		}
	> = {
		fullstack: {
			title: "Fullstack Agent",
			subtitle: "Backend, API & Database",
			inspectorTitle: "Inspektor: Fullstack Agent",
			inspectorRole:
				"Menangani skema data, endpoint API, dan kontrak respons.",
			artifacts: [
				"• POST /api/v1/orders — skema Zod siap",
				"• migration_014_orders.sql — terverifikasi",
				"• openapi-contract.json — dikirim ke Frontend",
			],
			handoff:
				"Payload kontrak JSON diteruskan ke Frontend Agent dan dicatat oleh Tester / QA Agent sebagai acuan test suite.",
		},
		frontend: {
			title: "Frontend Agent",
			subtitle: "Komponen UI & State",
			inspectorTitle: "Inspektor: Frontend Agent",
			inspectorRole:
				"Merakit komponen UI, state manajemen, dan penanganan error.",
			artifacts: [
				"• CheckoutForm.svelte — terikat ke API",
				"• useOrderMutation.ts — loading & retry state",
				"• a11y-check.json — kontras & fokus keyboard lolos",
			],
			handoff:
				"Menerima kontrak API dari Fullstack Agent, lalu menyerahkan build komponen ke Tester / QA Agent untuk uji E2E.",
		},
		qa: {
			title: "Tester / QA Agent",
			subtitle: "Audit Hasil 2 Agent",
			inspectorTitle: "Inspektor: Tester / QA Agent",
			inspectorRole:
				"Menguji dan memvalidasi hasil kerja Fullstack & Frontend Agent.",
			artifacts: [
				"• e2e/checkout.spec.ts — 14 skenario integrasi",
				"• api-contract.test.ts — validasi status & payload",
				"• qa-report-latest.json — ringkasan audit 2 agent",
			],
			handoff:
				"Memverifikasi kesesuaian kontrak backend dan perilaku UI. Jika ada temuan, mengembalikan tugas revisi ke agent terkait.",
		},
	};

	let { project }: { project: Project } = $props();

	let viewMode = $state<"live" | "sim">("live");
	let selectedAgent = $state<AgentLaneKey>("fullstack");

	// Live daemon state
	let autopilotAgents = $state<AutopilotAgent[]>([]);
	let autopilotRuns = $state<AutopilotRun[]>([]);
	let allTasks = $state<Task[]>([]);
	let customAgents = $state<CustomAgentMonitorItem[]>([]);
	let customAgentRuns = $state<CustomAgentRunMonitorItem[]>([]);
	let scheduler = $state<SchedulerState>({ running: [], queued: [] });
	let permissions = $state<PermissionRequest[]>([]);
	let liveActivitiesByTask = $state<Record<string, LiveActivity[]>>({});
	let liveProgressByTask = $state<Record<string, LiveProgress[]>>({});
	let liveOutputByTask = $state<Record<string, string>>({});
	let liveLogs = $state<FlowLogItem[]>([]);
	let loading = $state(true);
	let refreshing = $state(false);
	let error = $state("");
	let wsConnected = $state(false);
	let permissionBusyId = $state("");
	let nowMs = $state(Date.now());

	// Simulation state
	let simStepIndex = $state(0);
	let simPlaying = $state(true);
	let simFailMode = $state(false);
	let simElapsedTenths = $state(12);
	let simLogs = $state<FlowLogItem[]>([
		{
			id: "sim-init",
			ts: "00:01.2s",
			agent: SIM_STEPS[0].log.agent,
			badge: SIM_STEPS[0].log.badge,
			tone: SIM_STEPS[0].log.tone,
			msg: SIM_STEPS[0].log.msg,
		},
	]);

	// Packet bezier animation coordinates
	let packetProgress = $state(0);
	let ws: WebSocket | null = null;
	let refreshTimer: ReturnType<typeof setTimeout> | null = null;
	let pollTimer: ReturnType<typeof setInterval> | null = null;
	let simTimer: ReturnType<typeof setInterval> | null = null;
	let tickTimer: ReturnType<typeof setInterval> | null = null;
	let rafId: number | null = null;
	let destroyed = false;

	const projectTasks = $derived(
		allTasks.filter((task) => task.projectId === project.id),
	);

	const autopilotTaskMap = $derived.by(() => {
		const map = new Map<
			string,
			{ task: AutopilotTask; planTitle: string }
		>();
		for (const run of autopilotRuns) {
			for (const task of run.tasks) {
				map.set(task.id, { task, planTitle: run.plan.title });
			}
		}
		return map;
	});

	const pendingPermissionsByTask = $derived.by(() => {
		const map = new Map<string, PermissionRequest[]>();
		for (const perm of permissions) {
			if (perm.status !== "pending") continue;
			const list = map.get(perm.taskId) ?? [];
			list.push(perm);
			map.set(perm.taskId, list);
		}
		return map;
	});

	const hasLiveActivity = $derived(
		projectTasks.length > 0 || customAgentRuns.length > 0,
	);

	function classifyTaskLane(task: Task): AgentLaneKey {
		const auto = autopilotTaskMap.get(task.id)?.task;
		const executorId =
			task.executor?.kind === "agent" ? task.executor.agentId : null;
		const customAgent = executorId
			? customAgents.find((a) => a.id === executorId)
			: null;
		const autoAgent = executorId
			? autopilotAgents.find((a) => a.id === executorId)
			: null;

		const roleText = [
			auto?.assignedAgent?.role,
			auto?.assignedAgent?.label,
			autoAgent?.role,
			autoAgent?.label,
			customAgent?.role,
			customAgent?.label,
			task.title,
		]
			.filter(Boolean)
			.join(" ")
			.toLowerCase();

		if (
			/\b(qa|test|tester|review|audit|verify|e2e|check)\b/.test(roleText)
		) {
			return "qa";
		}
		if (
			/\b(frontend|front-end|ui|ux|svelte|web|component|page|design|css)\b/.test(
				roleText,
			)
		) {
			return "frontend";
		}
		return "fullstack";
	}

	function computeLaneState(tasks: Task[]): NodeState {
		if (tasks.length === 0) return "waiting";
		if (
			tasks.some(
				(t) =>
					t.status === "failed" ||
					t.status === "merge_conflict" ||
					(pendingPermissionsByTask.get(t.id)?.length ?? 0) > 0,
			)
		) {
			return "error";
		}
		if (
			tasks.some((t) => t.status === "running" || t.status === "preparing")
		) {
			return "active";
		}
		if (
			tasks.every(
				(t) => t.status === "completed" || t.status === "ready_to_merge",
			)
		) {
			return "done";
		}
		return "waiting";
	}

	function formatTenths(tenths: number): string {
		const secs = Math.floor(tenths / 10);
		const rem = tenths % 10;
		const mm = String(Math.floor(secs / 60)).padStart(2, "0");
		const ss = String(secs % 60).padStart(2, "0");
		return `${mm}:${ss}.${rem}s`;
	}

	function formatElapsed(start: string | null, end: string | null): string {
		if (!start) return "—";
		const s = new Date(start).getTime();
		const e = end ? new Date(end).getTime() : nowMs;
		if (!Number.isFinite(s) || !Number.isFinite(e)) return "—";
		const sec = Math.max(0, (e - s) / 1000);
		return `${sec.toFixed(1)}s`;
	}

	function formatToolLine(act: LiveActivity): string {
		const input = act.input ?? {};
		const pathVal =
			typeof input.path === "string"
				? input.path
				: typeof input.Path === "string"
					? input.Path
					: typeof input.filePath === "string"
						? input.filePath
						: "";
		const cmdVal =
			typeof input.command === "string"
				? input.command
				: typeof input.CommandLine === "string"
					? input.CommandLine
					: "";
		const detail = pathVal
			? pathVal.split("/").slice(-2).join("/")
			: cmdVal.slice(0, 44);
		const prefix =
			act.status === "running" ? "⟳" : act.status === "error" ? "✕" : "✓";
		return detail ? `${prefix} ${act.tool} — ${detail}` : `${prefix} ${act.tool}`;
	}

	function buildLiveLane(key: AgentLaneKey, tasks: Task[]): LaneView {
		const meta = SIM_META[key];
		const state = computeLaneState(tasks);
		const activeTask =
			tasks.find((t) => t.status === "running" || t.status === "preparing") ??
			tasks.find(
				(t) => t.status === "failed" || t.status === "merge_conflict",
			) ??
			tasks[0] ??
			null;

		const auto = activeTask ? autopilotTaskMap.get(activeTask.id)?.task : null;
		const acts = activeTask ? (liveActivitiesByTask[activeTask.id] ?? []) : [];
		const progress = activeTask
			? (liveProgressByTask[activeTask.id] ?? []).at(-1)
			: null;
		const rawOut = activeTask ? (liveOutputByTask[activeTask.id] ?? "") : "";
		const outputTail = rawOut
			.split(/\r?\n/)
			.map((l) => l.trimEnd())
			.filter(Boolean)
			.slice(-3)
			.join("\n");

		const pending = tasks.flatMap(
			(t) => pendingPermissionsByTask.get(t.id) ?? [],
		);

		const fileCount = new Set(
			tasks.flatMap((t) => t.suggestedFiles ?? []),
		).size;

		const taskSummary = activeTask
			? progress?.message || activeTask.title
			: key === "fullstack"
				? "Menunggu task Backend / API di Autopilot atau Kanban."
				: key === "frontend"
					? "Menunggu kontrak API / task UI untuk dirakit."
					: "Siap menguji & me-review hasil Fullstack dan Frontend.";

		const metric = activeTask
			? `${tasks.length} task · ${
					fileCount > 0
						? `${fileCount} file`
						: formatElapsed(
								auto?.latestRun?.startedAt ?? activeTask.startedAt,
								auto?.latestRun?.completedAt ?? activeTask.completedAt,
							)
				}`
			: "0 task · —";

		const artifacts: string[] = [];
		for (const act of acts.slice(-4)) {
			artifacts.push(formatToolLine(act));
		}
		if (artifacts.length === 0) {
			for (const t of tasks.slice(0, 3)) {
				const files = t.suggestedFiles?.slice(0, 2).join(", ");
				artifacts.push(
					`• ${t.title}${files ? ` (${files})` : ""}`,
				);
			}
		}
		if (artifacts.length === 0) {
			artifacts.push("• Belum ada artefak atau tool call aktif");
		}

		let handoffText = meta.handoff;
		if (pending.length > 0) {
			handoffText = `Menunggu izin eksekusi: ${pending[0].reason || pending[0].command}`;
		} else if (auto?.latestReview) {
			handoffText = `Review (${auto.latestReview.reviewerIdentity}): status ${auto.latestReview.status}.`;
		} else if (progress) {
			handoffText = `${progress.stage}: ${progress.message}`;
		} else if (activeTask) {
			handoffText = `Status task "${activeTask.title}": ${activeTask.status}.`;
		}

		return {
			key,
			title: meta.title,
			subtitle: meta.subtitle,
			state,
			taskSummary,
			metric,
			artifacts,
			handoffText,
			pendingPermissions: pending,
			outputTail,
		};
	}

	const liveLanes = $derived.by(() => {
		const buckets: Record<AgentLaneKey, Task[]> = {
			fullstack: [],
			frontend: [],
			qa: [],
		};
		for (const task of projectTasks) {
			buckets[classifyTaskLane(task)].push(task);
		}
		return {
			fullstack: buildLiveLane("fullstack", buckets.fullstack),
			frontend: buildLiveLane("frontend", buckets.frontend),
			qa: buildLiveLane("qa", buckets.qa),
		};
	});

	const activeSimStep = $derived(
		simFailMode && simStepIndex === 3 ? SIM_FAIL_STEP : SIM_STEPS[simStepIndex],
	);

	const simLanes = $derived.by((): Record<AgentLaneKey, LaneView> => {
		const s = activeSimStep;
		return {
			fullstack: {
				key: "fullstack",
				title: SIM_META.fullstack.title,
				subtitle: SIM_META.fullstack.subtitle,
				state: s.fs.state,
				taskSummary: s.fs.task,
				metric: s.fs.metric,
				artifacts: SIM_META.fullstack.artifacts,
				handoffText: SIM_META.fullstack.handoff,
				pendingPermissions: [],
				outputTail: "",
			},
			frontend: {
				key: "frontend",
				title: SIM_META.frontend.title,
				subtitle: SIM_META.frontend.subtitle,
				state: s.fe.state,
				taskSummary: s.fe.task,
				metric: s.fe.metric,
				artifacts: SIM_META.frontend.artifacts,
				handoffText: SIM_META.frontend.handoff,
				pendingPermissions: [],
				outputTail: "",
			},
			qa: {
				key: "qa",
				title: SIM_META.qa.title,
				subtitle: SIM_META.qa.subtitle,
				state: s.qa.state,
				taskSummary: s.qa.task,
				metric: s.qa.metric,
				artifacts: SIM_META.qa.artifacts,
				handoffText: SIM_META.qa.handoff,
				pendingPermissions: [],
				outputTail: "",
			},
		};
	});

	const lanes = $derived(viewMode === "sim" ? simLanes : liveLanes);

	const activePipes = $derived.by((): PipeId[] => {
		if (viewMode === "sim") return activeSimStep.pipes;
		const pipes: PipeId[] = [];
		const fs = liveLanes.fullstack.state;
		const fe = liveLanes.frontend.state;
		const qa = liveLanes.qa.state;
		if ((fs === "active" || fs === "done") && (fe === "active" || fe === "waiting") && projectTasks.length > 0) {
			pipes.push("fs-fe");
		}
		if ((fe === "active" || fe === "done" || fe === "error") && (qa === "active" || qa === "waiting" || qa === "error") && projectTasks.length > 0) {
			pipes.push("fe-qa");
		}
		if (qa === "active" || (fs === "done" && fe === "active")) {
			pipes.push("fs-qa");
		}
		return pipes;
	});

	const inspectorLane = $derived(lanes[selectedAgent]);
	const inspectorMeta = $derived(SIM_META[selectedAgent]);

	const activeFeedLogs = $derived(viewMode === "sim" ? simLogs : liveLogs);

	const summaryStage = $derived.by(() => {
		if (viewMode === "sim") {
			return `${Math.min(simStepIndex + 1, 3)} / 3`;
		}
		if (lanes.qa.state === "active" || lanes.qa.state === "done" || lanes.qa.state === "error") {
			return "3 / 3";
		}
		if (lanes.frontend.state === "active" || lanes.frontend.state === "done") {
			return "2 / 3";
		}
		if (lanes.fullstack.state === "active" || lanes.fullstack.state === "done") {
			return "1 / 3";
		}
		return "0 / 3";
	});

	const summaryQa = $derived.by(() => {
		if (lanes.qa.state === "error" || lanes.frontend.state === "error" || lanes.fullstack.state === "error") {
			return { text: "Perlu Revisi", tone: "error" as const };
		}
		if (lanes.qa.state === "done") {
			return { text: "Lolos QA", tone: "success" as const };
		}
		if (lanes.qa.state === "active") {
			return { text: "Menguji", tone: "primary" as const };
		}
		return { text: "Menunggu", tone: "neutral" as const };
	});

	const globalBadge = $derived.by(() => {
		if (summaryQa.tone === "error") {
			return {
				text: viewMode === "sim" ? "Temuan QA" : "Butuh Perhatian",
				tone: "error" as const,
			};
		}
		if (summaryQa.tone === "success") {
			return { text: "Selesai & Lolos", tone: "success" as const };
		}
		if (viewMode === "sim") {
			return {
				text: simPlaying ? "Pipeline Aktif" : "Dijeda",
				tone: "primary" as const,
			};
		}
		if (
			lanes.fullstack.state === "active" ||
			lanes.frontend.state === "active" ||
			lanes.qa.state === "active"
		) {
			return { text: "Pipeline Aktif", tone: "primary" as const };
		}
		return {
			text: wsConnected ? "Siaga · Live" : "Siaga · Polling",
			tone: "neutral" as const,
		};
	});

	const liveTimerDisplay = $derived.by(() => {
		if (viewMode === "sim") return formatTenths(simElapsedTenths);
		const running = projectTasks.find(
			(t) => t.status === "running" || t.status === "preparing",
		);
		if (running?.startedAt) {
			return formatElapsed(running.startedAt, null);
		}
		return `${scheduler.running.filter((s) => s.projectId === project.id).length} aktif`;
	});

	function bezier(
		p0: number,
		p1: number,
		p2: number,
		p3: number,
		u: number,
	): number {
		const inv = 1 - u;
		return (
			inv * inv * inv * p0 +
			3 * inv * inv * u * p1 +
			3 * inv * u * u * p2 +
			u * u * u * p3
		);
	}

	const pktFsFe = $derived({
		x: bezier(140, 210, 330, 390, packetProgress),
		y: 52,
	});
	const pktFeQa = $derived({
		x: bezier(410, 480, 590, 660, packetProgress),
		y: 52,
	});
	const pktFsQa = $derived({
		x: bezier(135, 240, 560, 665, packetProgress),
		y: bezier(44, 6, 6, 44, packetProgress),
	});

	onMount(() => {
		void loadAll();
		void connectEvents();

		pollTimer = setInterval(() => {
			void refreshState();
		}, 4500);

		tickTimer = setInterval(() => {
			nowMs = Date.now();
		}, 1000);

		simTimer = setInterval(() => {
			if (viewMode !== "sim" || !simPlaying) return;
			simElapsedTenths += 1;
			if (simElapsedTenths % 28 === 0) {
				advanceSimStep();
			}
		}, 100);

		const stepPackets = () => {
			if (viewMode === "sim" ? simPlaying : activePipes.length > 0) {
				packetProgress = (packetProgress + 0.015) % 1;
			}
			rafId = requestAnimationFrame(stepPackets);
		};
		rafId = requestAnimationFrame(stepPackets);
	});

	onDestroy(() => {
		destroyed = true;
		if (refreshTimer) clearTimeout(refreshTimer);
		if (pollTimer) clearInterval(pollTimer);
		if (simTimer) clearInterval(simTimer);
		if (tickTimer) clearInterval(tickTimer);
		if (rafId !== null) cancelAnimationFrame(rafId);
		if (ws) {
			ws.close();
			ws = null;
		}
	});

	function pushSimLog(step: SimStep) {
		const last = simLogs[0];
		if (last && last.msg === step.log.msg && last.badge === step.log.badge) {
			return;
		}
		simLogs = [
			{
				id: `sim-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
				ts: formatTenths(simElapsedTenths),
				agent: step.log.agent,
				badge: step.log.badge,
				tone: step.log.tone,
				msg: step.log.msg,
			},
			...simLogs,
		].slice(0, 12);
	}

	function advanceSimStep() {
		const nextIdx = (simStepIndex + 1) % 4;
		simStepIndex = nextIdx;
		if (nextIdx === 0) {
			simElapsedTenths = 0;
		}
		const step =
			simFailMode && nextIdx === 3 ? SIM_FAIL_STEP : SIM_STEPS[nextIdx];
		pushSimLog(step);
	}

	function resetSimulation() {
		simStepIndex = 0;
		simElapsedTenths = 0;
		simLogs = [
			{
				id: `sim-reset-${Date.now()}`,
				ts: "00:00.0s",
				agent: SIM_STEPS[0].log.agent,
				badge: SIM_STEPS[0].log.badge,
				tone: SIM_STEPS[0].log.tone,
				msg: SIM_STEPS[0].log.msg,
			},
		];
	}

	function togglePlayPause() {
		simPlaying = !simPlaying;
	}

	function toggleQaMode() {
		simFailMode = !simFailMode;
		if (simStepIndex === 3) {
			const step = simFailMode ? SIM_FAIL_STEP : SIM_STEPS[3];
			pushSimLog(step);
		}
	}

	function pushLiveLog(item: Omit<FlowLogItem, "id">) {
		const last = liveLogs[0];
		if (last && last.msg === item.msg && last.badge === item.badge) return;
		liveLogs = [
			{
				...item,
				id: `live-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
			},
			...liveLogs,
		].slice(0, 30);
	}

	function taskLaneLabel(taskId: string): string {
		const task = allTasks.find((t) => t.id === taskId);
		if (!task) return "Agent";
		const lane = classifyTaskLane(task);
		return lane === "frontend"
			? "Frontend"
			: lane === "qa"
				? "Tester / QA"
				: "Fullstack";
	}

	function taskTitleForId(taskId: string): string {
		const task = allTasks.find((t) => t.id === taskId);
		return task?.title ?? `Task ${taskId.slice(0, 8)}`;
	}

	function shortTime(iso: string): string {
		try {
			return new Date(iso).toLocaleTimeString([], {
				hour: "2-digit",
				minute: "2-digit",
				second: "2-digit",
			});
		} catch {
			return iso;
		}
	}

	async function hydrateActiveOutputs(tasks: Task[]) {
		const active = tasks
			.filter(
				(task) =>
					task.projectId === project.id &&
					(task.status === "running" || task.status === "preparing"),
			)
			.slice(0, 6);
		await Promise.all(
			active.map(async (task) => {
				try {
					const res = await daemon.getOutput(task.id);
					if (res.output) {
						liveOutputByTask = {
							...liveOutputByTask,
							[task.id]: res.output.slice(-6000),
						};
					}
					if (res.activities?.length) {
						liveActivitiesByTask = {
							...liveActivitiesByTask,
							[task.id]: res.activities as LiveActivity[],
						};
					}
				} catch {
					// Ignore transient output errors.
				}
			}),
		);
	}

	async function loadAll() {
		loading = true;
		try {
			const [autopilot, tasks, cAgents, cRuns, sched, perms] =
				await Promise.all([
					daemon
						.getProjectAutopilot(project.id)
						.catch(() => ({ agents: [], runs: [] })),
					daemon.listTasks().catch(() => [] as Task[]),
					daemon
						.listCustomAgents(project.id)
						.catch(() => [] as CustomAgentMonitorItem[]),
					daemon
						.listCustomAgentRuns(project.id)
						.catch(() => [] as CustomAgentRunMonitorItem[]),
					daemon
						.getScheduler()
						.catch(() => ({ running: [], queued: [] })),
					daemon.getPermissions().catch(() => [] as PermissionRequest[]),
				]);

			autopilotAgents = autopilot.agents;
			autopilotRuns = autopilot.runs;
			allTasks = tasks;
			customAgents = cAgents;
			customAgentRuns = cRuns;
			scheduler = sched;
			permissions = perms;
			error = "";

			await hydrateActiveOutputs(tasks);
		} catch (reason) {
			error =
				reason instanceof Error
					? reason.message
					: "Unable to load pipeline telemetry";
		} finally {
			loading = false;
		}
	}

	async function refreshState(manual = false) {
		if (manual) refreshing = true;
		try {
			const [autopilot, tasks, cAgents, cRuns, sched, perms] =
				await Promise.all([
					daemon
						.getProjectAutopilot(project.id)
						.catch(() => ({ agents: autopilotAgents, runs: autopilotRuns })),
					daemon.listTasks().catch(() => allTasks),
					daemon.listCustomAgents(project.id).catch(() => customAgents),
					daemon
						.listCustomAgentRuns(project.id)
						.catch(() => customAgentRuns),
					daemon.getScheduler().catch(() => scheduler),
					daemon.getPermissions().catch(() => permissions),
				]);

			autopilotAgents = autopilot.agents;
			autopilotRuns = autopilot.runs;
			allTasks = tasks;
			customAgents = cAgents;
			customAgentRuns = cRuns;
			scheduler = sched;
			permissions = perms;
		} finally {
			if (manual) refreshing = false;
		}
	}

	function scheduleRefresh() {
		if (refreshTimer) return;
		refreshTimer = setTimeout(() => {
			refreshTimer = null;
			void refreshState();
		}, 250);
	}

	async function connectEvents() {
		try {
			await provisionDaemonToken();
			if (destroyed) return;
			const socket = new WebSocket(websocketUrl(), websocketProtocols());
			ws = socket;
			socket.onopen = () => {
				wsConnected = true;
			};
			socket.onmessage = (event) => {
				try {
					const parsed = parseDaemonEvent(JSON.parse(String(event.data)));
					const nowIso = new Date().toISOString();

					if (parsed.type === "run.output") {
						if (parsed.output) {
							const prev = liveOutputByTask[parsed.taskId] ?? "";
							liveOutputByTask = {
								...liveOutputByTask,
								[parsed.taskId]: `${prev}${parsed.output}`.slice(-8000),
							};
						}
						if (parsed.activities?.length) {
							liveActivitiesByTask = {
								...liveActivitiesByTask,
								[parsed.taskId]: parsed.activities as LiveActivity[],
							};
						}
						return;
					}

					if (parsed.type === "run.progress") {
						const current = liveProgressByTask[parsed.taskId] ?? [];
						const item: LiveProgress = {
							id: `${parsed.taskId}-${parsed.timestamp}-${current.length}`,
							stage: parsed.stage,
							message: parsed.message,
							timestamp: parsed.timestamp,
						};
						liveProgressByTask = {
							...liveProgressByTask,
							[parsed.taskId]: [...current, item].slice(-20),
						};
						pushLiveLog({
							ts: shortTime(parsed.timestamp),
							agent: taskLaneLabel(parsed.taskId),
							badge: parsed.stage.includes("review") ? "Menguji" : "Handoff",
							tone: parsed.stage.includes("blocked") ? "error" : "primary",
							msg: `${taskTitleForId(parsed.taskId)}: ${parsed.message}`,
						});
						return;
					}

					if (parsed.type === "run.started") {
						pushLiveLog({
							ts: shortTime(parsed.timestamp),
							agent: taskLaneLabel(parsed.taskId),
							badge: "Memproses",
							tone: "primary",
							msg: `Memulai task: ${taskTitleForId(parsed.taskId)}`,
						});
						scheduleRefresh();
						return;
					}

					if (parsed.type === "run.completed") {
						pushLiveLog({
							ts: shortTime(parsed.timestamp),
							agent: taskLaneLabel(parsed.taskId),
							badge: "Selesai",
							tone: "success",
							msg: `Selesai mengerjakan: ${taskTitleForId(parsed.taskId)}`,
						});
						scheduleRefresh();
						return;
					}

					if (parsed.type === "run.failed") {
						pushLiveLog({
							ts: shortTime(parsed.timestamp),
							agent: taskLaneLabel(parsed.taskId),
							badge: "Perlu Revisi",
							tone: "error",
							msg: `${taskTitleForId(parsed.taskId)}: ${parsed.message}`,
						});
						scheduleRefresh();
						return;
					}

					if (parsed.type === "run.waiting_permission") {
						pushLiveLog({
							ts: shortTime(parsed.timestamp),
							agent: taskLaneLabel(parsed.taskId),
							badge: "Izin",
							tone: "error",
							msg: `${taskTitleForId(parsed.taskId)} butuh izin: ${parsed.request.reason || parsed.request.command}`,
						});
						scheduleRefresh();
						return;
					}

					if (parsed.type === "merge.ready") {
						pushLiveLog({
							ts: shortTime(parsed.timestamp),
							agent: "Tester / QA",
							badge: "Lolos QA",
							tone: "success",
							msg: `Siap di-merge: ${taskTitleForId(parsed.taskId)}`,
						});
						scheduleRefresh();
						return;
					}

					if (parsed.type === "merge_conflict.detected") {
						pushLiveLog({
							ts: shortTime(parsed.timestamp),
							agent: "Tester / QA",
							badge: "Konflik",
							tone: "error",
							msg: `Merge conflict pada ${taskTitleForId(parsed.conflict.taskId)}`,
						});
						scheduleRefresh();
						return;
					}

					if (
						parsed.type === "task.started" ||
						parsed.type === "task.completed" ||
						parsed.type === "task.failed" ||
						parsed.type === "task.merged"
					) {
						pushLiveLog({
							ts: shortTime(nowIso),
							agent: taskLaneLabel(parsed.taskId),
							badge:
								parsed.type === "task.failed"
									? "Gagal"
									: parsed.type === "task.started"
										? "Memproses"
										: "Selesai",
							tone:
								parsed.type === "task.failed"
									? "error"
									: parsed.type === "task.started"
										? "primary"
										: "success",
							msg:
								parsed.type === "task.failed"
									? `${taskTitleForId(parsed.taskId)}: ${parsed.message}`
									: `${taskTitleForId(parsed.taskId)} (${parsed.type})`,
						});
						scheduleRefresh();
						return;
					}

					if (
						parsed.type.startsWith("plan.") ||
						parsed.type.startsWith("task.") ||
						parsed.type.startsWith("run.") ||
						parsed.type.startsWith("agent.run.") ||
						parsed.type.startsWith("permission.") ||
						parsed.type === "scheduler.changed"
					) {
						scheduleRefresh();
					}
				} catch {
					// Ignore malformed frames.
				}
			};
			socket.onclose = () => {
				if (ws === socket) {
					ws = null;
					wsConnected = false;
				}
			};
		} catch {
			wsConnected = false;
		}
	}

	async function decidePermission(
		permId: string,
		decision: "allow_once" | "allow" | "deny",
	) {
		if (permissionBusyId) return;
		permissionBusyId = permId;
		try {
			await daemon.decidePermission(permId, decision);
			toast.success(
				decision === "deny" ? "Permission denied" : "Permission granted",
			);
			await refreshState();
		} catch (reason) {
			toast.error(
				reason instanceof Error
					? reason.message
					: "Failed to submit permission decision",
			);
		} finally {
			permissionBusyId = "";
		}
	}

	function stateBadgeLabel(state: NodeState): string {
		if (state === "active") return "Memproses";
		if (state === "done") return "Selesai";
		if (state === "error") return "Perlu Revisi";
		return "Menunggu";
	}

	function laneIcon(key: AgentLaneKey) {
		if (key === "fullstack") return Server;
		if (key === "frontend") return Layout;
		return ShieldCheck;
	}
</script>

<div class="flex min-h-0 flex-1 flex-col overflow-y-auto">
	{#if error}
		<p
			role="alert"
			class="border-b border-destructive/30 bg-destructive/10 px-6 py-3 text-sm text-destructive"
		>
			{error}
		</p>
	{/if}

	<!-- Top Control Bar -->
	<header class="sticky top-0 z-10 border-b border-border bg-background/95 backdrop-blur">
		<div
			class="mx-auto flex w-full max-w-[1440px] flex-wrap items-center justify-between gap-4 px-4 py-3.5 sm:px-6"
		>
			<div class="flex items-center gap-3">
				<div
					class="flex size-9 shrink-0 items-center justify-center rounded-lg bg-rose-600 text-white"
				>
					<Network size={18} />
				</div>
				<div class="flex flex-col">
					<h1 class="text-base font-semibold tracking-tight text-foreground">
						AgentFlow
					</h1>
					<p class="text-xs text-muted-foreground">
						Orkestrasi Pipeline 3-Agent AI
					</p>
				</div>
			</div>

			<!-- Controls: Live vs Simulation -->
			<div class="flex flex-wrap items-center gap-2">
				<Tabs.Root bind:value={viewMode}>
					<Tabs.List>
						<Tabs.Trigger value="live" class="gap-1.5 text-xs">
							<Radio size={13} />
							Live Data
						</Tabs.Trigger>
						<Tabs.Trigger value="sim" class="gap-1.5 text-xs">
							<Activity size={13} />
							Simulasi 3-Agent
						</Tabs.Trigger>
					</Tabs.List>
				</Tabs.Root>

				{#if viewMode === "sim"}
					<Button variant="outline" size="sm" onclick={toggleQaMode}>
						<Bug data-icon="inline-start" />
						{simFailMode ? "Mode: Uji Revisi" : "Mode: Lolos QA"}
					</Button>
					<Button
						variant="outline"
						size="icon-sm"
						aria-label="Reset simulasi"
						title="Reset simulasi"
						onclick={resetSimulation}
					>
						<RotateCcw />
					</Button>
					<Button
						size="sm"
						class="bg-rose-600 text-white hover:bg-rose-700"
						onclick={togglePlayPause}
					>
						{#if simPlaying}
							<Pause data-icon="inline-start" />
							Jeda Simulasi
						{:else}
							<Play data-icon="inline-start" />
							Jalankan Pipeline
						{/if}
					</Button>
				{:else}
					<Button
						variant="outline"
						size="sm"
						onclick={() => void refreshState(true)}
						disabled={refreshing}
					>
						<RefreshCw
							data-icon="inline-start"
							class={cn(refreshing && "animate-spin")}
						/>
						Refresh
					</Button>
					<Button size="sm" href={`/project/${project.id}/autopilot`}>
						<Bot data-icon="inline-start" />
						Buka Autopilot
					</Button>
				{/if}
			</div>
		</div>
	</header>

	<!-- Main 70/30 Split Workspace -->
	<main
		class="mx-auto grid w-full max-w-[1440px] flex-1 grid-cols-1 items-start gap-6 px-4 py-6 sm:px-6 lg:grid-cols-12"
	>
		<!-- Left Stage: Animated Pipeline + Agent Inspector (8 cols) -->
		<section
			class="flex flex-col gap-6 lg:col-span-8"
			aria-label="Kanvas Pipeline Animasi"
		>
			<!-- Idle Helper Banner in Live Mode -->
			{#if viewMode === "live" && !loading && !hasLiveActivity}
				<div
					class="flex flex-wrap items-center justify-between gap-3 rounded-xl border border-dashed border-border bg-card/40 px-4 py-3"
				>
					<div class="flex flex-col gap-0.5">
						<span class="text-xs font-medium text-foreground">
							Belum ada task aktif pada project ini
						</span>
						<span class="text-xs text-muted-foreground">
							Jalankan Autopilot untuk melihat alur kerja real-time, atau coba mode
							Simulasi 3-Agent untuk melihat pratinjau animasi pipeline.
						</span>
					</div>
					<Button
						size="sm"
						variant="secondary"
						onclick={() => (viewMode = "sim")}
					>
						<Play data-icon="inline-start" />
						Preview Simulasi
					</Button>
				</div>
			{/if}

			<!-- Pipeline Stage Container -->
			<div
				class="flex flex-col gap-6 rounded-xl border border-border bg-card p-6"
			>
				<div class="flex flex-wrap items-center justify-between gap-4">
					<div class="flex flex-col gap-1">
						<h2 class="text-xl font-semibold tracking-tight text-foreground">
							Alur Kerja 3-Agent AI
						</h2>
						<p class="text-xs text-muted-foreground">
							Fullstack Agent menyiapkan API, Frontend Agent merakit UI, lalu
							Tester / QA Agent menguji hasil keduanya.
						</p>
					</div>

					<div class="flex items-center gap-2">
						<span
							role="status"
							class={cn(
								"inline-flex items-center gap-1.5 rounded-full px-3 py-1 text-xs font-medium",
								globalBadge.tone === "primary"
									? "bg-rose-600 text-white"
									: globalBadge.tone === "success"
										? "bg-emerald-500/20 text-emerald-300"
										: globalBadge.tone === "error"
											? "bg-destructive/20 text-destructive"
											: "bg-muted text-muted-foreground",
							)}
						>
							{#if globalBadge.tone === "primary"}
								<span
									class="agent-pulse-dot size-1.5 rounded-full bg-white"
									aria-hidden="true"
								></span>
							{:else if globalBadge.tone === "success"}
								<CheckCircle2 size={13} />
							{:else if globalBadge.tone === "error"}
								<CircleAlert size={13} />
							{:else}
								<span
									class="size-1.5 rounded-full bg-emerald-400"
									aria-hidden="true"
								></span>
							{/if}
							<span>{globalBadge.text}</span>
						</span>

						<span
							class="rounded-md border border-border bg-background px-2.5 py-1 font-mono text-xs tabular-nums text-muted-foreground"
						>
							{liveTimerDisplay}
						</span>
					</div>
				</div>

				<!-- Animated SVG Connector + 3 Agent Cards -->
				<div class="relative py-2">
					<!-- SVG Flow Layer (Desktop Horizontal) -->
					<svg
						class="mb-2 hidden h-20 w-full overflow-visible md:block"
						viewBox="0 0 800 80"
						fill="none"
						aria-hidden="true"
					>
						<!-- Base static tracks -->
						<path
							d="M 140 52 C 210 52, 330 52, 390 52"
							stroke="currentColor"
							class="text-border"
							stroke-width="2"
							stroke-linecap="round"
						></path>
						<path
							d="M 410 52 C 480 52, 590 52, 660 52"
							stroke="currentColor"
							class="text-border"
							stroke-width="2"
							stroke-linecap="round"
						></path>
						<path
							d="M 135 44 C 240 6, 560 6, 665 44"
							stroke="currentColor"
							class="text-border"
							stroke-width="1.5"
							stroke-dasharray="4 4"
							stroke-linecap="round"
						></path>

						<!-- Active animated overlays -->
						<path
							d="M 140 52 C 210 52, 330 52, 390 52"
							stroke="#e11d48"
							stroke-width="2.5"
							stroke-linecap="round"
							class={cn(
								"transition-opacity duration-150",
								activePipes.includes("fs-fe")
									? "pipe-line-active opacity-100"
									: "opacity-0",
							)}
						></path>
						<path
							d="M 410 52 C 480 52, 590 52, 660 52"
							stroke="#e11d48"
							stroke-width="2.5"
							stroke-linecap="round"
							class={cn(
								"transition-opacity duration-150",
								activePipes.includes("fe-qa")
									? "pipe-line-active opacity-100"
									: "opacity-0",
							)}
						></path>
						<path
							d="M 135 44 C 240 6, 560 6, 665 44"
							stroke="#10b981"
							stroke-width="2"
							stroke-linecap="round"
							class={cn(
								"transition-opacity duration-150",
								activePipes.includes("fs-qa")
									? "pipe-line-active opacity-100"
									: "opacity-0",
							)}
						></path>

						<!-- Labels on arcs -->
						<rect
							x="215"
							y="40"
							width="100"
							height="22"
							rx="11"
							fill="var(--background)"
							stroke="var(--border)"
						></rect>
						<text
							x="265"
							y="55"
							text-anchor="middle"
							fill="var(--muted-foreground)"
							font-family="monospace"
							font-size="10"
						>
							API &amp; Schema
						</text>

						<rect
							x="485"
							y="40"
							width="100"
							height="22"
							rx="11"
							fill="var(--background)"
							stroke="var(--border)"
						></rect>
						<text
							x="535"
							y="55"
							text-anchor="middle"
							fill="var(--muted-foreground)"
							font-family="monospace"
							font-size="10"
						>
							Build UI + API
						</text>

						<rect
							x="332"
							y="4"
							width="136"
							height="20"
							rx="10"
							fill="var(--background)"
							stroke="var(--border)"
						></rect>
						<text
							x="400"
							y="17"
							text-anchor="middle"
							fill="var(--muted-foreground)"
							font-family="monospace"
							font-size="10"
						>
							Audit Kontrak Backend
						</text>

						<!-- Moving Data Packets -->
						<circle
							cx={pktFsFe.x}
							cy={pktFsFe.y}
							r="5"
							fill="#f43f5e"
							class={cn(
								"packet-dot transition-opacity duration-150",
								activePipes.includes("fs-fe") ? "opacity-100" : "opacity-0",
							)}
						></circle>
						<circle
							cx={pktFeQa.x}
							cy={pktFeQa.y}
							r="5"
							fill="#f43f5e"
							class={cn(
								"packet-dot transition-opacity duration-150",
								activePipes.includes("fe-qa") ? "opacity-100" : "opacity-0",
							)}
						></circle>
						<circle
							cx={pktFsQa.x}
							cy={pktFsQa.y}
							r="4.5"
							fill="#10b981"
							class={cn(
								"packet-dot transition-opacity duration-150",
								activePipes.includes("fs-qa") ? "opacity-100" : "opacity-0",
							)}
						></circle>
					</svg>

					<!-- 3 Agent Nodes Grid -->
					<div class="grid grid-cols-1 items-stretch gap-4 md:grid-cols-3">
						{#each ["fullstack", "frontend", "qa"] as AgentLaneKey[] as key (key)}
							{@const lane = lanes[key]}
							{@const Icon = laneIcon(key)}
							{@const isSelected = selectedAgent === key}
							<button
								type="button"
								onclick={() => (selectedAgent = key)}
								class={cn(
									"flex h-full cursor-pointer flex-col justify-between gap-4 rounded-xl bg-background/70 p-4 text-left transition-colors duration-150 focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-rose-500",
									isSelected || lane.state === "active"
										? "border-2 border-rose-500"
										: lane.state === "error"
											? "border-2 border-destructive"
											: lane.state === "done"
												? "border border-emerald-500/40 hover:border-rose-500"
												: "border border-border hover:border-rose-500/70",
								)}
							>
								<div class="flex flex-col gap-3">
									<div class="flex items-start justify-between gap-2">
										<div
											class={cn(
												"flex size-10 items-center justify-center rounded-lg border",
												lane.state === "active"
													? "border-rose-500/40 bg-rose-500/10 text-rose-400"
													: lane.state === "done"
														? "border-emerald-500/40 bg-emerald-500/10 text-emerald-400"
														: lane.state === "error"
															? "border-destructive/40 bg-destructive/10 text-destructive"
															: "border-border bg-muted/40 text-muted-foreground",
											)}
										>
											<Icon size={18} />
										</div>

										<span
											role="status"
											class={cn(
												"inline-flex items-center gap-1.5 rounded-full px-2.5 py-1 text-[11px] font-medium",
												lane.state === "active"
													? "bg-rose-600 text-white"
													: lane.state === "done"
														? "bg-emerald-500/20 text-emerald-300"
														: lane.state === "error"
															? "bg-destructive/20 text-destructive"
															: "bg-muted text-muted-foreground",
											)}
										>
											{#if lane.state === "active"}
												<span
													class="agent-pulse-dot size-1.5 rounded-full bg-white"
													aria-hidden="true"
												></span>
											{:else if lane.state === "done"}
												<CheckCircle2 size={12} />
											{:else if lane.state === "error"}
												<CircleAlert size={12} />
											{:else}
												<span
													class="size-1.5 rounded-full bg-muted-foreground/70"
													aria-hidden="true"
												></span>
											{/if}
											<span>{stateBadgeLabel(lane.state)}</span>
										</span>
									</div>

									<div class="flex flex-col gap-0.5">
										<h3 class="text-sm font-semibold text-foreground">
											{lane.title}
										</h3>
										<p class="text-xs text-muted-foreground">{lane.subtitle}</p>
									</div>

									<p class="text-xs leading-relaxed text-foreground/90">
										{lane.taskSummary}
									</p>
								</div>

								<div
									class="flex items-center justify-between gap-2 border-t border-border pt-3"
								>
									<span
										class="font-mono text-xs tabular-nums text-muted-foreground"
									>
										{lane.metric}
									</span>
									<span
										class={cn(
											"text-xs font-medium",
											isSelected ? "text-rose-400" : "text-muted-foreground",
										)}
									>
										Inspeksi
									</span>
								</div>
							</button>
						{/each}
					</div>
				</div>
			</div>

			<!-- Selected Agent Live Inspector -->
			<article
				class="flex flex-col gap-4 rounded-xl border border-border bg-card p-6"
			>
				<header
					class="flex flex-wrap items-center justify-between gap-4 border-b border-border pb-4"
				>
					<div class="flex items-center gap-3">
						{#if selectedAgent === "fullstack"}
							<Server size={20} class="text-rose-400" />
						{:else if selectedAgent === "frontend"}
							<Layout size={20} class="text-rose-400" />
						{:else}
							<ShieldCheck size={20} class="text-rose-400" />
						{/if}
						<div class="flex flex-col gap-0.5">
							<h2 class="text-base font-semibold text-foreground">
								{inspectorMeta.inspectorTitle}
							</h2>
							<p class="text-xs text-muted-foreground">
								{inspectorMeta.inspectorRole}
							</p>
						</div>
					</div>

					{#if viewMode === "sim"}
						<Button variant="outline" size="sm" onclick={advanceSimStep}>
							<SkipForward data-icon="inline-start" />
							Lompat Tahap
						</Button>
					{/if}
				</header>

				<div class="grid grid-cols-1 gap-4 md:grid-cols-2">
					<div
						class="flex flex-col gap-2 rounded-lg border border-border bg-background/60 p-4"
					>
						<span class="text-xs font-medium text-muted-foreground">
							Task Aktif &amp; Artefak
						</span>
						<ul class="flex flex-col gap-1.5 font-mono text-xs text-foreground">
							{#each inspectorLane.artifacts as artifact, idx (`${selectedAgent}-${idx}`)}
								<li class="truncate">{artifact}</li>
							{/each}
						</ul>
					</div>

					<div
						class="flex flex-col gap-2 rounded-lg border border-border bg-background/60 p-4"
					>
						<span class="text-xs font-medium text-muted-foreground">
							Status Handoff &amp; Validasi
						</span>
						<p class="text-xs leading-relaxed text-foreground/90">
							{inspectorLane.handoffText}
						</p>
						{#if inspectorLane.outputTail}
							<pre
								class="max-h-20 overflow-hidden rounded border border-border bg-background px-2.5 py-1.5 font-mono text-[11px] whitespace-pre-wrap text-muted-foreground"
							>{inspectorLane.outputTail}</pre>
						{/if}
					</div>
				</div>

				{#if inspectorLane.pendingPermissions.length > 0}
					<div class="flex flex-col gap-2">
						{#each inspectorLane.pendingPermissions as perm (perm.id)}
							<div
								class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 px-4 py-2.5"
							>
								<div class="flex min-w-0 items-center gap-2">
									<ShieldAlert size={16} class="shrink-0 text-amber-400" />
									<div class="flex min-w-0 flex-col">
										<span class="text-xs font-medium text-amber-200">
											{perm.reason || "Izin eksekusi dibutuhkan"}
										</span>
										<span class="truncate font-mono text-[11px] text-amber-200/80">
											{perm.command}
										</span>
									</div>
								</div>
								<div class="flex items-center gap-1.5">
									<Button
										size="xs"
										variant="outline"
										disabled={permissionBusyId === perm.id}
										onclick={() => void decidePermission(perm.id, "deny")}
									>
										Deny
									</Button>
									<Button
										size="xs"
										variant="secondary"
										disabled={permissionBusyId === perm.id}
										onclick={() => void decidePermission(perm.id, "allow_once")}
									>
										Allow Once
									</Button>
									<Button
										size="xs"
										disabled={permissionBusyId === perm.id}
										onclick={() => void decidePermission(perm.id, "allow")}
									>
										Allow
									</Button>
								</div>
							</div>
						{/each}
					</div>
				{/if}
			</article>
		</section>

		<!-- Right Column: Live Handoff & QA Activity Feed (4 cols) -->
		<aside
			class="flex flex-col gap-4 rounded-xl border border-border bg-card p-6 lg:col-span-4"
			aria-label="Log Handoff dan QA"
		>
			<header
				class="flex items-center justify-between gap-2 border-b border-border pb-4"
			>
				<div class="flex flex-col gap-0.5">
					<h2 class="text-base font-semibold text-foreground">
						Log Handoff &amp; QA
					</h2>
					<p class="text-xs text-muted-foreground">
						Aliran tugas antar-agent secara real-time
					</p>
				</div>
				<Badge variant="secondary" class="font-mono tabular-nums">
					{activeFeedLogs.length}
				</Badge>
			</header>

			<!-- Compact Summary Metrics -->
			<div class="grid grid-cols-2 gap-2.5">
				<div
					class="flex flex-col gap-1 rounded-lg border border-border bg-background/60 p-3"
				>
					<span class="text-[11px] font-medium text-muted-foreground">
						Tahap Saat Ini
					</span>
					<span class="text-base font-semibold tabular-nums text-foreground">
						{summaryStage}
					</span>
				</div>
				<div
					class="flex flex-col gap-1 rounded-lg border border-border bg-background/60 p-3"
				>
					<span class="text-[11px] font-medium text-muted-foreground">
						Hasil QA
					</span>
					<span
						class={cn(
							"text-base font-semibold tabular-nums",
							summaryQa.tone === "success"
								? "text-emerald-400"
								: summaryQa.tone === "error"
									? "text-destructive"
									: summaryQa.tone === "primary"
										? "text-rose-400"
										: "text-foreground",
						)}
					>
						{summaryQa.text}
					</span>
				</div>
			</div>

			<!-- Live Stream Feed -->
			{#if activeFeedLogs.length === 0}
				<div
					class="flex flex-col items-center justify-center gap-2 rounded-lg border border-dashed border-border py-12 text-center"
				>
					<LoaderCircle size={18} class="text-muted-foreground" />
					<p class="px-4 text-xs text-muted-foreground">
						Menunggu event handoff dari daemon… atau beralih ke tab
						<strong>Simulasi 3-Agent</strong> untuk melihat aliran live.
					</p>
				</div>
			{:else}
				<ScrollArea class="h-[460px] pr-2">
					<div class="flex flex-col gap-2" aria-live="polite">
						{#each activeFeedLogs as item (item.id)}
							<div
								class="feed-entry flex flex-col gap-1.5 rounded-lg border border-border bg-background/60 p-3"
							>
								<div class="flex items-center justify-between gap-2">
									<span class="text-xs font-semibold text-foreground">
										{item.agent}
									</span>
									<div class="flex items-center gap-1.5">
										<span
											class={cn(
												"rounded-full px-2 py-0.5 text-[11px] font-medium",
												item.tone === "primary"
													? "bg-rose-600 text-white"
													: item.tone === "success"
														? "bg-emerald-500/20 text-emerald-300"
														: item.tone === "error"
															? "bg-destructive/20 text-destructive"
															: "bg-muted text-muted-foreground",
											)}
										>
											{item.badge}
										</span>
										<span
											class="font-mono text-[11px] tabular-nums text-muted-foreground"
										>
											{item.ts}
										</span>
									</div>
								</div>
								<p class="text-xs leading-relaxed text-muted-foreground">
									{item.msg}
								</p>
							</div>
						{/each}
					</div>
				</ScrollArea>
			{/if}
		</aside>
	</main>
</div>

<style>
	@keyframes dashFlow {
		to {
			stroke-dashoffset: -24;
		}
	}

	@keyframes packetPulse {
		0%,
		100% {
			transform: scale(1);
			opacity: 1;
		}
		50% {
			transform: scale(1.25);
			opacity: 0.85;
		}
	}

	@keyframes ringPulse {
		0%,
		100% {
			opacity: 0.9;
			transform: scale(1);
		}
		50% {
			opacity: 0.35;
			transform: scale(1.1);
		}
	}

	@keyframes feedEnter {
		from {
			opacity: 0;
			transform: translateY(-4px);
		}
		to {
			opacity: 1;
			transform: translateY(0);
		}
	}

	.pipe-line-active {
		stroke-dasharray: 6 6;
		animation: dashFlow 0.7s linear infinite;
	}

	.packet-dot {
		transform-box: fill-box;
		transform-origin: center;
		animation: packetPulse 1s ease-in-out infinite;
	}

	.agent-pulse-dot {
		transform-box: fill-box;
		transform-origin: center;
		animation: ringPulse 1.4s ease-in-out infinite;
	}

	.feed-entry {
		animation: feedEnter 200ms ease-out;
	}

	@media (prefers-reduced-motion: reduce) {
		.pipe-line-active,
		.packet-dot,
		.agent-pulse-dot,
		.feed-entry {
			animation: none;
		}
	}
</style>
