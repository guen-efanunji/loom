<script lang="ts">
	import {
		Activity,
		Bot,
		Check,
		ChevronDown,
		CircleAlert,
		Clock3,
		Columns3,
		FileCode,
		FileDiff,
		GitBranch,
		GitMerge,
		LoaderCircle,
		MessageSquare,
		Play,
		Plus,
		RefreshCw,
		RotateCcw,
		Send,
		ShieldCheck,
		Sparkles,
		Square,
		Terminal,
		Trash2,
		Workflow,
		X,
	} from "@lucide/svelte";
	import { onDestroy, onMount } from "svelte";
	import { toast } from "svelte-sonner";
	import { page } from "$app/state";
	import TaskRunChat from "$lib/../components/chat/TaskRunChat.svelte";
	import { type Catalog, chat } from "$lib/chat";
	import { Badge } from "$lib/components/ui/badge";
	import * as AlertDialog from "$lib/components/ui/alert-dialog";
	import { Button } from "$lib/components/ui/button";
	import * as Command from "$lib/components/ui/command";
	import * as Popover from "$lib/components/ui/popover";
	import * as Checkbox from "$lib/components/ui/checkbox";
	import { Input } from "$lib/components/ui/input";
	import * as Select from "$lib/components/ui/select/index.js";
	import * as Tabs from "$lib/components/ui/tabs";
	import { Separator } from "$lib/components/ui/separator";
	import { Switch } from "$lib/components/ui/switch";
	import { Textarea } from "$lib/components/ui/textarea";
	import {
		type AutopilotAgent,
		type AutopilotChanges,
		type AutopilotRun,
		type AutopilotTask,
		daemon,
		type PermissionRequest,
		type Project,
		parseDaemonEvent,
		provisionDaemonToken,
		type Task,
		websocketProtocols,
		websocketUrl,
	} from "$lib/daemon";

	type LiveActivity = {
		id: string;
		tool: string;
		status: "running" | "completed" | "error";
		input?: Record<string, unknown>;
		output?: string;
		error?: string;
		metadata?: Record<string, unknown>;
	};

	type LiveProgress = {
		id: string;
		stage: string;
		message: string;
		timestamp: string;
	};

	const id = $derived(page.params.id ?? "");

	let project = $state<Project | null>(null);
	let catalog = $state<Catalog>({
		models: [],
		defaults: {},
		agents: [],
		commands: [],
	});
	let plannerProviders = $state<
		Awaited<ReturnType<typeof daemon.listProviders>>
	>([]);
	let plannerModels = $state<Awaited<ReturnType<typeof daemon.listModels>>>([]);
	let selectedPlannerProvider = $state("__auto");
	let agents = $state<AutopilotAgent[]>([]);
	let runs = $state<AutopilotRun[]>([]);
	let hiddenRunIds = $state<string[]>([]);
	let showHiddenRuns = $state(false);
	let permissions = $state<PermissionRequest[]>([]);
	let selectedPlanId = $state("");
	let branches = $state<string[]>([]);
	let gitAvailable = $state(true);
	let gitMessage = $state("");
	let loading = $state(true);
	let error = $state("");
	let launchError = $state("");

	let taskInput = $state("");
	let extraTasks = $state<string[]>([]);
	let autoMergeOnComplete = $state(true);
	let selectedAgentIds = $state<string[]>([]);
	let agentSelectionInitialized = $state(false);
	let selectedModelKey = $state("__auto");
	let plannerModelOpen = $state(false);
	let plannerModelQuery = $state("");
	let targetBranch = $state("");
	let launching = $state(false);
	let actionBusy = $state(false);
	let deleteTarget = $state<{ id: string; title: string } | null>(null);

	let revisionFeedback = $state("");
	let revising = $state(false);
	let runChanges = $state<Record<string, AutopilotChanges>>({});
	let showAllChanges = $state(false);
	let loadingChanges = $state(false);

	let expandedDiffs = $state<Record<string, string>>({});
	let expandedProgress = $state<Record<string, boolean>>({});
	let loadingPanel = $state<Record<string, boolean>>({});

	let liveOutputByTask = $state<Record<string, string>>({});
	let liveActivitiesByTask = $state<Record<string, LiveActivity[]>>({});
	let liveProgressByTask = $state<Record<string, LiveProgress[]>>({});

	let ws: WebSocket | null = null;
	let refreshTimer: ReturnType<typeof setTimeout> | null = null;
	let pollTimer: ReturnType<typeof setInterval> | null = null;

	const visibleRuns = $derived(
		runs.filter((run) => !hiddenRunIds.includes(run.plan.id)),
	);
	const selectedRun = $derived(
		visibleRuns.find((run) => run.plan.id === selectedPlanId) ??
			visibleRuns[0] ??
			null,
	);
	$effect(() => {
		if (
			visibleRuns.length &&
			!visibleRuns.some((run) => run.plan.id === selectedPlanId)
		)
			selectedPlanId = visibleRuns[0].plan.id;
	});
	function setRunHidden(planId: string, hidden: boolean) {
		hiddenRunIds = hidden
			? [...new Set([...hiddenRunIds, planId])]
			: hiddenRunIds.filter((id) => id !== planId);
		localStorage.setItem(
			`autopilot-hidden-runs:${id}`,
			JSON.stringify(hiddenRunIds),
		);
		if (hidden && selectedPlanId === planId)
			selectedPlanId =
				runs.find((run) => !hiddenRunIds.includes(run.plan.id))?.plan.id ?? "";
	}

	const hasActiveRun = $derived(
		runs.some(
			(run) =>
				run.plan.status === "draft" ||
				run.progress.running > 0 ||
				run.progress.ready > 0,
		),
	);

	const pendingPermissionsByTask = $derived.by(() => {
		const map = new Map<string, PermissionRequest[]>();
		for (const req of permissions) {
			if (req.status !== "pending") continue;
			const list = map.get(req.taskId) ?? [];
			list.push(req);
			map.set(req.taskId, list);
		}
		return map;
	});

	const selectedRunPendingPermissions = $derived.by(() => {
		if (!selectedRun) return [] as PermissionRequest[];
		const taskIds = new Set(selectedRun.tasks.map((task) => task.id));
		return permissions.filter(
			(req) => req.status === "pending" && taskIds.has(req.taskId),
		);
	});

	const workingAgentMap = $derived.by(() => {
		const map = new Map<string, AutopilotTask>();
		for (const run of runs) {
			for (const task of run.tasks) {
				if (
					task.assignedAgent &&
					["preparing", "running", "queued"].includes(task.status)
				) {
					map.set(task.assignedAgent.id, task);
				}
			}
		}
		return map;
	});

	const readyToMergeCount = $derived(
		selectedRun
			? selectedRun.tasks.filter((task) => task.status === "ready_to_merge")
					.length
			: 0,
	);

	const stalledQueueCount = $derived(
		selectedRun
			? selectedRun.tasks.filter(
					(task) => task.status === "ready" || task.status === "queued",
				).length
			: 0,
	);

	const hasStalledQueue = $derived(
		!!selectedRun &&
			selectedRun.plan.status !== "draft" &&
			selectedRun.progress.running === 0 &&
			stalledQueueCount > 0,
	);

	const hasRetryableItems = $derived(
		selectedRun
			? (selectedRun.plan.status === "failed" &&
					!selectedRun.plan.convertedAt) ||
					selectedRun.tasks.some((task) =>
						["failed", "cancelled"].includes(task.status),
					)
			: false,
	);

	const canCancelSelected = $derived(
		selectedRun
			? selectedRun.plan.status === "draft" ||
					selectedRun.tasks.some((task) =>
						["queued", "ready", "blocked", "preparing", "running"].includes(
							task.status,
						),
					)
			: false,
	);

	const canDeleteSelected = $derived(
		selectedRun
			? !selectedRun.tasks.some((task) =>
					["preparing", "running"].includes(task.status),
				)
			: false,
	);

	const selectedModelRef = $derived.by(() => {
		if (!selectedModelKey || selectedModelKey === "__auto") return undefined;
		const slash = selectedModelKey.indexOf("/");
		if (slash <= 0 || slash === selectedModelKey.length - 1) return undefined;
		return {
			providerID: selectedModelKey.slice(0, slash),
			modelID: selectedModelKey.slice(slash + 1),
		};
	});

	const selectedModelLabel = $derived.by(() => {
		if (!selectedModelKey || selectedModelKey === "__auto") {
			return "Auto (from team)";
		}
		const match = plannerModels.find(
			(item) =>
				`${item.providerId}/${String(item.metadata?.modelId ?? item.name)}` ===
				selectedModelKey,
		);
		return match?.displayName ?? selectedModelKey;
	});
	const availablePlannerProviders = $derived(
		plannerProviders.filter(
			(provider) => provider.status === "connected" && provider.authenticated,
		),
	);
	const availablePlannerModels = $derived(
		plannerModels.filter(
			(model) => model.providerId === selectedPlannerProvider,
		),
	);

	const runStageIndex = $derived.by(() => {
		if (!selectedRun) return 0;
		if (selectedRun.plan.status === "draft") return 1;
		if (selectedRun.plan.status === "completed") return 4;
		if (
			selectedRun.progress.running === 0 &&
			selectedRun.progress.ready === 0 &&
			selectedRun.progress.blocked === 0 &&
			readyToMergeCount > 0
		) {
			return 3;
		}
		return 2;
	});

	onMount(() => {
		try {
			hiddenRunIds = JSON.parse(
				localStorage.getItem(`autopilot-hidden-runs:${id}`) ?? "[]",
			);
		} catch {
			hiddenRunIds = [];
		}
		void loadAll();
		void connectEvents();
		pollTimer = setInterval(() => {
			if (hasActiveRun || selectedRunPendingPermissions.length > 0) {
				void refreshAutopilot();
			}
		}, 3000);
	});

	onDestroy(() => {
		if (refreshTimer) clearTimeout(refreshTimer);
		if (pollTimer) clearInterval(pollTimer);
		if (ws) {
			ws.close();
			ws = null;
		}
	});

	function toTaskModel(task: AutopilotTask): Task {
		return {
			id: task.id,
			projectId: task.projectId,
			planId: task.planId,
			title: task.title,
			description: task.description,
			prompt: task.prompt,
			status: task.status,
			priority: task.priority,
			acceptanceCriteria: task.acceptanceCriteria,
			suggestedFiles: task.suggestedFiles,
			source: "planner",
			executor: task.assignedAgent
				? { kind: "agent", agentId: task.assignedAgent.id }
				: null,
			position: null,
			targetBranch: task.targetBranch,
			workspaceId: null,
			sessionId: null,
			createdAt: task.createdAt,
			startedAt: task.startedAt,
			completedAt: task.completedAt,
			blockedBy: task.blockedBy,
		};
	}

	function isTaskExpanded(task: AutopilotTask): boolean {
		if (task.id in expandedProgress) return !!expandedProgress[task.id];
		return (
			["running", "preparing", "failed"].includes(task.status) ||
			(pendingPermissionsByTask.get(task.id)?.length ?? 0) > 0
		);
	}

	function toggleTaskProgress(task: AutopilotTask) {
		expandedProgress = {
			...expandedProgress,
			[task.id]: !isTaskExpanded(task),
		};
	}

	async function loadAll() {
		loading = true;
		try {
			const [proj, cat, branchInfo, autopilot, perms, providers, models] =
				await Promise.all([
					daemon.getProject(id),
					chat.catalog(id).catch(() => ({
						models: [],
						defaults: {},
						agents: [],
						commands: [],
					})),
					daemon.getProjectGit(id).catch((reason) => ({
						gitAvailable: false,
						gitMessage:
							reason instanceof Error
								? reason.message
								: "Git repository is unavailable",
						branch: "",
						branches: [] as string[],
						defaultBranch: "",
					})),
					daemon.getProjectAutopilot(id),
					daemon.getPermissions().catch(() => [] as PermissionRequest[]),
					daemon
						.listProviders()
						.catch(
							() => [] as Awaited<ReturnType<typeof daemon.listProviders>>,
						),
					daemon
						.listModels()
						.catch(() => [] as Awaited<ReturnType<typeof daemon.listModels>>),
				]);
			project = proj;
			catalog = cat;
			plannerProviders = providers;
			plannerModels = models;
			branches = branchInfo.branches;
			gitAvailable =
				branchInfo.gitAvailable !== false && branchInfo.branches.length > 0;
			gitMessage =
				branchInfo.gitMessage ??
				(!branchInfo.branches.length
					? "Repositori Git belum memiliki branch / initial commit."
					: "");
			if (!targetBranch || !branches.includes(targetBranch)) {
				targetBranch = branches.includes(branchInfo.defaultBranch)
					? branchInfo.defaultBranch
					: branches.includes(proj.defaultBranch)
						? proj.defaultBranch
						: (branches[0] ?? "");
			}
			agents = autopilot.agents;
			runs = autopilot.runs;
			permissions = perms;
			if (!agentSelectionInitialized) {
				selectedAgentIds = agents.map((agent) => agent.id);
				agentSelectionInitialized = true;
			}
			if (!selectedPlanId && runs[0]) {
				selectedPlanId = runs[0].plan.id;
			}
			error = "";
		} catch (reason) {
			error =
				reason instanceof Error
					? reason.message
					: "Unable to load autopilot workspace";
		} finally {
			loading = false;
		}
	}

	async function refreshAutopilot() {
		if (!id) return;
		try {
			const [autopilot, perms] = await Promise.all([
				daemon.getProjectAutopilot(id),
				daemon.getPermissions().catch(() => permissions),
			]);
			agents = autopilot.agents;
			runs = autopilot.runs;
			permissions = perms;
			if (!selectedPlanId && runs[0]) {
				selectedPlanId = runs[0].plan.id;
			}
		} catch {
			// Transient refresh errors are ignored during live polling.
		}
	}

	function scheduleRefresh() {
		if (refreshTimer) return;
		refreshTimer = setTimeout(() => {
			refreshTimer = null;
			void refreshAutopilot();
		}, 250);
	}

	function appendLiveProgress(
		taskId: string,
		stage: string,
		message: string,
		timestamp: string,
	) {
		const current = liveProgressByTask[taskId] ?? [];
		const item: LiveProgress = {
			id: `${taskId}-${timestamp}-${current.length}`,
			stage,
			message,
			timestamp,
		};
		liveProgressByTask = {
			...liveProgressByTask,
			[taskId]: [...current, item].slice(-50),
		};
	}

	async function connectEvents() {
		try {
			await provisionDaemonToken();
			const socket = new WebSocket(websocketUrl(), websocketProtocols());
			ws = socket;
			socket.onmessage = (event) => {
				try {
					const parsed = parseDaemonEvent(JSON.parse(String(event.data)));
					if (parsed.type === "run.output") {
						if (parsed.output) {
							const prev = liveOutputByTask[parsed.taskId] ?? "";
							liveOutputByTask = {
								...liveOutputByTask,
								[parsed.taskId]: `${prev}${parsed.output}`.slice(-12000),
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
						appendLiveProgress(
							parsed.taskId,
							parsed.stage,
							parsed.message,
							parsed.timestamp,
						);
						return;
					}
					if (
						parsed.type.startsWith("plan.") ||
						parsed.type.startsWith("task.") ||
						parsed.type.startsWith("run.") ||
						parsed.type.startsWith("permission.")
					) {
						scheduleRefresh();
					}
				} catch {
					// Ignore malformed frames.
				}
			};
			socket.onclose = () => {
				if (ws === socket) ws = null;
			};
		} catch {
			// Fallback interval polling remains active.
		}
	}

	function toggleAgent(agentId: string, checked: boolean) {
		if (checked) {
			if (!selectedAgentIds.includes(agentId)) {
				selectedAgentIds = [...selectedAgentIds, agentId];
			}
		} else {
			selectedAgentIds = selectedAgentIds.filter((item) => item !== agentId);
		}
	}

	async function enableAgentAutoWrite(agent: AutopilotAgent) {
		if (actionBusy) return;
		actionBusy = true;
		try {
			await daemon.enableAgentAutoWrite(agent.id);
			toast.success(
				`${agent.label} sekarang diizinkan menulis otomatis di worktree terisolasi`,
			);
			await refreshAutopilot();
		} catch (reason) {
			toast.error(
				reason instanceof Error
					? reason.message
					: "Gagal memperbarui policy agent",
			);
		} finally {
			actionBusy = false;
		}
	}

	async function decidePermission(
		requestId: string,
		decision: "allow_once" | "allow" | "deny",
	) {
		try {
			await daemon.decidePermission(requestId, decision);
			toast.success(
				decision === "deny"
					? "Izin ditolak"
					: decision === "allow"
						? "Izin diberikan untuk run ini"
						: "Izin diberikan sekali",
			);
			await refreshAutopilot();
		} catch (reason) {
			toast.error(
				reason instanceof Error ? reason.message : "Gagal memproses izin",
			);
		}
	}

	function addExtraTaskField() {
		extraTasks = [...extraTasks, ""];
	}

	function removeExtraTaskField(index: number) {
		extraTasks = extraTasks.filter((_, idx) => idx !== index);
	}

	function buildComposedPrompt(): string {
		const main = taskInput.trim();
		const extras = extraTasks.map((item) => item.trim()).filter(Boolean);
		if (!extras.length) return main;
		const items = [main, ...extras].filter(Boolean);
		return [
			"Kerjakan daftar fitur/task berikut secara independen di branch terpisah masing-masing bila tidak saling bergantung:",
			...items.map((item, idx) => `${idx + 1}. ${item}`),
		].join("\n");
	}

	const canLaunchPrompt = $derived(
		Boolean(taskInput.trim() || extraTasks.some((item) => item.trim())),
	);

	const hasAnyFinishedTask = $derived(
		!!selectedRun &&
			selectedRun.tasks.some((task) =>
				["ready_to_merge", "completed"].includes(task.status),
			),
	);

	const selectedRunChanges = $derived(
		selectedRun ? (runChanges[selectedRun.plan.id] ?? null) : null,
	);

	async function loadAllChanges(force = false) {
		if (!selectedRun) return;
		const planId = selectedRun.plan.id;
		if (!force && showAllChanges && runChanges[planId]) {
			showAllChanges = false;
			return;
		}
		loadingChanges = true;
		try {
			const changes = await daemon.getAutopilotChanges(planId);
			runChanges = { ...runChanges, [planId]: changes };
			showAllChanges = true;
		} catch (reason) {
			toast.error(
				reason instanceof Error
					? reason.message
					: "Gagal memuat ringkasan perubahan",
			);
		} finally {
			loadingChanges = false;
		}
	}

	async function toggleRunAutoMerge(enabled: boolean) {
		if (!selectedRun || actionBusy) return;
		actionBusy = true;
		try {
			await daemon.setAutopilotAutoMerge(selectedRun.plan.id, enabled);
			toast.success(
				enabled
					? "Auto-merge diaktifkan untuk run ini"
					: "Auto-merge dimatikan (berhenti di review gate)",
			);
			await refreshAutopilot();
		} catch (reason) {
			toast.error(
				reason instanceof Error
					? reason.message
					: "Gagal mengubah mode auto-merge",
			);
		} finally {
			actionBusy = false;
		}
	}

	async function sendRevision() {
		if (!selectedRun || revising) return;
		const feedback = revisionFeedback.trim();
		if (!feedback) return;
		revising = true;
		try {
			const result = await daemon.reviseAutopilotRun(selectedRun.plan.id, {
				feedback,
				agentIds: selectedAgentIds.length ? selectedAgentIds : undefined,
				model: selectedModelRef,
				autoMerge: selectedRun.plan.autoMerge ?? autoMergeOnComplete,
			});
			revisionFeedback = "";
			selectedPlanId = result.planId;
			showAllChanges = false;
			toast.success(
				"Revisi dikirim ke tim agent — dikerjakan di worktree terpisah",
			);
			await refreshAutopilot();
		} catch (reason) {
			toast.error(
				reason instanceof Error ? reason.message : "Gagal mengirim revisi",
			);
		} finally {
			revising = false;
		}
	}

	async function launch() {
		const prompt = buildComposedPrompt();
		if (!prompt || launching) return;
		launchError = "";
		if (!selectedAgentIds.length) {
			launchError = "Pilih minimal 1 agent untuk menjalankan autopilot.";
			toast.error(launchError);
			return;
		}
		launching = true;
		try {
			const result = await daemon.launchAutopilot(id, {
				task: prompt,
				agentIds: selectedAgentIds,
				model: selectedModelRef,
				targetBranch:
					targetBranch && branches.includes(targetBranch)
						? targetBranch
						: undefined,
				autoMerge: autoMergeOnComplete,
			});
			taskInput = "";
			extraTasks = [];
			selectedPlanId = result.planId;
			showAllChanges = false;
			toast.success(
				"Autopilot dimulai — tim agent sedang memecah ke branch terpisah & mengerjakan task",
			);
			await refreshAutopilot();
		} catch (reason) {
			launchError =
				reason instanceof Error
					? reason.message
					: "Gagal menjalankan autopilot";
			toast.error(launchError);
		} finally {
			launching = false;
		}
	}

	async function cancelRun() {
		if (!selectedRun || actionBusy) return;
		actionBusy = true;
		try {
			await daemon.cancelAutopilotRun(selectedRun.plan.id);
			toast.success("Autopilot run dibatalkan");
			await refreshAutopilot();
		} catch (reason) {
			toast.error(
				reason instanceof Error ? reason.message : "Gagal membatalkan run",
			);
		} finally {
			actionBusy = false;
		}
	}

	async function retryRun() {
		if (!selectedRun || actionBusy) return;
		actionBusy = true;
		try {
			await daemon.retryAutopilotRun(selectedRun.plan.id);
			toast.success("Autopilot run dijalankan ulang");
			await refreshAutopilot();
		} catch (reason) {
			toast.error(
				reason instanceof Error ? reason.message : "Gagal mengulang run",
			);
		} finally {
			actionBusy = false;
		}
	}

	async function resumeRun() {
		if (!selectedRun || actionBusy) return;
		actionBusy = true;
		try {
			const result = await daemon.resumeAutopilotRun(selectedRun.plan.id);
			if (result.startedTaskIds.length) {
				toast.success(
					`${result.startedTaskIds.length} task di antrian dilanjutkan`,
				);
			} else {
				toast.info(
					"Antrian diperbarui — task menunggu dependensi atau sedang berjalan",
				);
			}
			await refreshAutopilot();
		} catch (reason) {
			toast.error(
				reason instanceof Error ? reason.message : "Gagal melanjutkan antrian",
			);
		} finally {
			actionBusy = false;
		}
	}

	async function mergeAllReady() {
		if (!selectedRun || actionBusy) return;
		actionBusy = true;
		try {
			const result = await daemon.mergeAllAutopilotRun(selectedRun.plan.id);
			if (result.merged.length) {
				toast.success(
					`${result.merged.length} task berhasil di-approve & merge`,
				);
			}
			if (result.conflicts.length) {
				toast.warning(
					`${result.conflicts.length} task memiliki merge conflict — periksa di Kanban`,
				);
			}
			if (result.errors.length) {
				toast.error(
					result.errors[0]?.message ?? "Sebagian task gagal di-merge",
				);
			}
			await refreshAutopilot();
		} catch (reason) {
			toast.error(
				reason instanceof Error ? reason.message : "Gagal merge tasks",
			);
		} finally {
			actionBusy = false;
		}
	}

	async function approveAndMergeTask(task: AutopilotTask) {
		if (!selectedRun || actionBusy) return;
		actionBusy = true;
		try {
			const result = await daemon.approveAndMergeAutopilotTask(
				selectedRun.plan.id,
				task.id,
			);
			if (result.merged) {
				toast.success(`"${task.title}" di-approve & merge`);
			} else {
				toast.warning(
					`Merge conflict pada ${result.conflict.files.join(", ") || "task"}`,
				);
			}
			await refreshAutopilot();
		} catch (reason) {
			toast.error(
				reason instanceof Error ? reason.message : "Gagal approve & merge task",
			);
		} finally {
			actionBusy = false;
		}
	}

	async function discardTask(task: AutopilotTask) {
		if (actionBusy) return;
		actionBusy = true;
		try {
			await daemon.discardTask(task.id);
			toast.success(`Perubahan "${task.title}" dibatalkan`);
			await refreshAutopilot();
		} catch (reason) {
			toast.error(
				reason instanceof Error ? reason.message : "Gagal discard task",
			);
		} finally {
			actionBusy = false;
		}
	}

	async function startSingleTask(task: AutopilotTask) {
		if (actionBusy) return;
		actionBusy = true;
		try {
			await daemon.startTask(task.id);
			toast.success(`"${task.title}" dimulai`);
			await refreshAutopilot();
		} catch (reason) {
			toast.error(
				reason instanceof Error ? reason.message : "Gagal memulai task",
			);
		} finally {
			actionBusy = false;
		}
	}

	async function confirmDeleteRun() {
		if (!deleteTarget || actionBusy) return;
		const target = deleteTarget;
		actionBusy = true;
		try {
			await daemon.deleteAutopilotRun(target.id);
			setRunHidden(target.id, false);
			if (selectedPlanId === target.id) {
				selectedPlanId =
					visibleRuns.find((run) => run.plan.id !== target.id)?.plan.id ?? "";
			}
			deleteTarget = null;
			toast.success(`Run "${target.title}" dihapus permanen`);
			await refreshAutopilot();
		} catch (reason) {
			toast.error(
				reason instanceof Error ? reason.message : "Gagal menghapus run",
			);
		} finally {
			actionBusy = false;
		}
	}

	async function retrySingleTask(task: AutopilotTask) {
		if (!selectedRun || actionBusy) return;
		actionBusy = true;
		try {
			await daemon.retryAutopilotTask(selectedRun.plan.id, task.id);
			toast.success(`"${task.title}" dijalankan ulang`);
			await refreshAutopilot();
		} catch (reason) {
			toast.error(
				reason instanceof Error ? reason.message : "Gagal retry task",
			);
		} finally {
			actionBusy = false;
		}
	}

	async function cancelSingleTask(task: AutopilotTask) {
		if (actionBusy) return;
		actionBusy = true;
		try {
			await daemon.cancelTask(task.id);
			toast.success(`"${task.title}" dibatalkan`);
			await refreshAutopilot();
		} catch (reason) {
			toast.error(
				reason instanceof Error ? reason.message : "Gagal membatalkan task",
			);
		} finally {
			actionBusy = false;
		}
	}

	async function reassignTaskAgent(task: AutopilotTask, agentId: string) {
		if (actionBusy) return;
		actionBusy = true;
		try {
			await daemon.renameTask(task.id, {
				executor: { kind: "agent", agentId },
			});
			toast.success("Agent tugas diperbarui");
			await refreshAutopilot();
		} catch (reason) {
			toast.error(
				reason instanceof Error ? reason.message : "Gagal mengganti agent",
			);
		} finally {
			actionBusy = false;
		}
	}

	async function toggleDiff(taskId: string) {
		if (taskId in expandedDiffs) {
			const next = { ...expandedDiffs };
			delete next[taskId];
			expandedDiffs = next;
			return;
		}
		loadingPanel = { ...loadingPanel, [`diff:${taskId}`]: true };
		try {
			const result = await daemon.getDiff(taskId);
			expandedDiffs = {
				...expandedDiffs,
				[taskId]: result.diff || "(Tidak ada perubahan file yang tercatat)",
			};
		} catch (reason) {
			toast.error(
				reason instanceof Error ? reason.message : "Gagal memuat diff",
			);
		} finally {
			loadingPanel = { ...loadingPanel, [`diff:${taskId}`]: false };
		}
	}

	function phaseLabel(phase: string | undefined): string {
		switch (phase) {
			case "context":
				return "Membaca konteks proyek…";
			case "validating":
				return "Memvalidasi dependensi task…";
			case "repairing":
				return "Memperbaiki struktur rencana…";
			default:
				return "Memecah task untuk tim agent…";
		}
	}

	function statusLabel(task: AutopilotTask): string {
		if ((pendingPermissionsByTask.get(task.id)?.length ?? 0) > 0) {
			return "Menunggu Izin";
		}
		switch (task.status) {
			case "ready_to_merge":
				return "Siap Review & Merge";
			case "merge_conflict":
				return "Merge Conflict";
			case "preparing":
				return "Menyiapkan Worktree";
			case "running":
				return "Agent Bekerja";
			case "completed":
				return "Selesai & Ter-merge";
			case "blocked":
				return "Menunggu Task Lain";
			case "ready":
				return "Siap Dijalankan";
			case "queued":
				return "Dalam Antrian";
			case "failed":
				return "Gagal";
			case "cancelled":
				return "Dibatalkan";
			default:
				return task.status;
		}
	}

	function statusVariant(
		task: AutopilotTask,
	): "default" | "secondary" | "destructive" | "outline" {
		if ((pendingPermissionsByTask.get(task.id)?.length ?? 0) > 0) {
			return "destructive";
		}
		if (task.status === "failed" || task.status === "merge_conflict") {
			return "destructive";
		}
		if (
			task.status === "running" ||
			task.status === "preparing" ||
			task.status === "ready_to_merge"
		) {
			return "default";
		}
		if (task.status === "completed") return "secondary";
		return "outline";
	}

	function planStatusText(run: AutopilotRun): string {
		if (run.plan.status === "draft") return "Planning";
		if (run.plan.status === "completed") return "Completed";
		if (run.plan.status === "failed") return "Failed";
		if (
			selectedRunPendingPermissions.length > 0 &&
			run.plan.id === selectedRun?.plan.id
		) {
			return "Waiting Permission";
		}
		if (
			run.progress.running === 0 &&
			run.progress.ready === 0 &&
			run.progress.blocked === 0 &&
			run.tasks.some((t) => t.status === "ready_to_merge")
		) {
			return "Ready for Review";
		}
		return "Executing";
	}

	function handleComposerKeydown(event: KeyboardEvent) {
		if ((event.metaKey || event.ctrlKey) && event.key === "Enter") {
			event.preventDefault();
			void launch();
		}
	}
</script>

<svelte:head>
	<title
		>{project
			? `${project.name} · Autopilot · Loom`
			: "Autopilot · Loom"}</title
	>
</svelte:head>

{#if loading}
	<main
		class="flex min-h-svh items-center justify-center text-sm text-muted-foreground"
	>
		<LoaderCircle class="mr-2 size-4 animate-spin" />
		Loading autopilot workspace…
	</main>
{:else if project}
	<div class="flex min-h-svh bg-background text-foreground">
		<aside
			class="hidden w-60 shrink-0 flex-col border-r border-border bg-sidebar px-3 py-4 lg:flex"
			aria-label="Workspace sidebar"
		>
			<a
				href="/"
				class="flex items-center gap-2 px-3 pb-8 text-sm font-semibold"
				><img
					src="/loom-mark.webp"
					alt=""
					class="size-6 object-contain"
				/>loom</a
			>
			<p class="px-3 pb-2 text-xs font-medium text-muted-foreground">
				{project.name}
			</p>
			<nav aria-label="Workspace views" class="flex flex-col gap-1 text-sm">
				<a
					href={`/?project=${project.id}`}
					class="flex items-center gap-2 rounded-lg px-3 py-2 text-muted-foreground hover:bg-accent hover:text-foreground"
					><MessageSquare size={16} />Chat</a
				>
				<a
					href={`/?project=${project.id}&view=kanban`}
					class="flex items-center gap-2 rounded-lg px-3 py-2 text-muted-foreground hover:bg-accent hover:text-foreground"
					><Columns3 size={16} />Kanban</a
				>
				<a
					href={`/project/${project.id}/canvas`}
					class="flex items-center gap-2 rounded-lg px-3 py-2 text-muted-foreground hover:bg-accent hover:text-foreground"
					><Sparkles size={16} />Canvas</a
				>
				<a
					href={`/project/${project.id}/pipeline`}
					class="flex items-center gap-2 rounded-lg px-3 py-2 text-muted-foreground hover:bg-accent hover:text-foreground"
					><Workflow size={16} />Pipeline</a
				>
				<span
					aria-current="page"
					class="flex items-center gap-2 rounded-lg bg-accent px-3 py-2 font-medium text-accent-foreground"
					><Bot size={16} />Autopilot</span
				>
			</nav>
		</aside>
		<div class="flex min-w-0 flex-1 flex-col">
			<header
				class="flex min-h-[72px] flex-wrap items-center gap-3 border-b border-border px-4 py-3 sm:px-6 lg:px-8"
			>
				<nav
					aria-label="Breadcrumb"
					class="flex min-w-0 flex-1 items-center gap-2 text-sm"
				>
					<a
						href="/"
						class="shrink-0 text-muted-foreground hover:text-foreground"
						>Workspace</a
					>
					<span aria-hidden="true" class="text-muted-foreground">/</span>
					<a
						href={`/?project=${project.id}`}
						class="min-w-0 truncate text-muted-foreground hover:text-foreground"
						title={project.name}>{project.name}</a
					>
					<span aria-hidden="true" class="text-muted-foreground">/</span>
					<span aria-current="page" class="shrink-0 font-medium">Autopilot</span
					>
				</nav>
				<nav
					aria-label="Workspace views"
					class="flex w-full items-center gap-1 overflow-x-auto lg:hidden"
				>
					<a
						href={`/?project=${project.id}`}
						class="shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
						>Chat</a
					>
					<a
						href={`/?project=${project.id}&view=kanban`}
						class="shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
						>Kanban</a
					>
					<a
						href={`/project/${project.id}/canvas`}
						class="shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
						>Canvas</a
					>
					<a
						href={`/project/${project.id}/pipeline`}
						class="shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent"
						>Pipeline</a
					>
					<span
						aria-current="page"
						class="shrink-0 rounded-md bg-accent px-2 py-1 text-xs font-medium"
						>Autopilot</span
					>
				</nav>
			</header>

			{#if error}
				<p
					role="alert"
					class="border-b border-destructive/30 bg-destructive/10 px-6 py-3 text-sm text-destructive"
				>
					{error}
				</p>
			{/if}

			<div
				class="grid w-full flex-1 content-start gap-6 px-4 py-6 sm:px-6 lg:grid-cols-[minmax(320px,380px)_minmax(0,1fr)] lg:px-8"
			>
				<!-- Left column: Task Input & Agent Team -->
				<aside class="flex flex-col gap-6">
					<section
						aria-label="Autopilot task launcher"
						class="flex flex-col gap-4 rounded-xl border border-border bg-card p-5 shadow-sm"
					>
						<div class="flex flex-col gap-1">
							<div class="flex items-center gap-2">
								<Bot size={18} class="text-primary" />
								<h1 class="text-base font-semibold">Agent Autopilot</h1>
							</div>
							<p class="text-xs text-muted-foreground">
								Masukkan task atau fitur yang ingin dikerjakan. Tim agent akan
								otomatis memecah task, memilih agent sesuai role, mengeksekusi
								di worktree terisolasi, lalu berhenti di review gate untuk
								persetujuan Anda.
							</p>
						</div>

						<div class="flex flex-col gap-2">
							<div class="flex items-center justify-between gap-2">
								<label class="text-xs font-medium" for="autopilot-task-input"
									>Task / Daftar Fitur</label
								>
								<Button
									type="button"
									variant="ghost"
									size="sm"
									class="h-7 px-2 text-xs"
									onclick={addExtraTaskField}
								>
									<Plus data-icon="inline-start" />
									Tambah Task Terpisah
								</Button>
							</div>
							<Textarea
								id="autopilot-task-input"
								bind:value={taskInput}
								onkeydown={handleComposerKeydown}
								rows={4}
								placeholder="Contoh: Buatkan halaman Laboratorium, halaman Rawat Inap, dan halaman Rawat Jalan (otomatis dipecah ke branch paralel masing-masing)."
							/>
							{#each extraTasks as extra, idx}
								<div class="flex items-center gap-2">
									<Input
										value={extra}
										oninput={(event) => {
											const next = [...extraTasks];
											next[idx] = event.currentTarget.value;
											extraTasks = next;
										}}
										placeholder={`Task ${idx + 2} (contoh: Halaman ${idx === 0 ? "Rawat Inap" : "Rawat Jalan"})`}
									/>
									<Button
										type="button"
										variant="ghost"
										size="icon"
										aria-label="Hapus task"
										onclick={() => removeExtraTaskField(idx)}
									>
										<X size={14} />
									</Button>
								</div>
							{/each}
							<p class="text-[11px] text-muted-foreground">
								Setiap task independen otomatis dijalankan di Git branch &amp;
								worktree terpisah secara paralel.
							</p>
						</div>

						<label
							class="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 px-3 py-2.5 text-xs"
						>
							<div class="flex flex-col gap-0.5">
								<span class="font-medium">Auto-merge saat semua selesai</span>
								<span class="text-[11px] text-muted-foreground">
									{autoMergeOnComplete
										? "Gabungkan semua branch otomatis setelah selesai agar bisa langsung preview"
										: "Berhenti di review gate untuk cek diff sebelum merge"}
								</span>
							</div>
							<Switch
								checked={autoMergeOnComplete}
								onCheckedChange={(value) => (autoMergeOnComplete = value)}
								aria-label="Auto-merge saat semua selesai"
							/>
						</label>

						<div class="grid gap-3 sm:grid-cols-2">
							{#if branches.length}
								<div class="flex min-w-0 flex-col gap-1.5">
									<label
										class="text-xs font-medium text-muted-foreground"
										for="autopilot-branch">Target branch</label
									>
									<Select.Root
										type="single"
										value={targetBranch}
										onValueChange={(value) => (targetBranch = value)}
									>
										<Select.Trigger
											id="autopilot-branch"
											class="h-9 w-full min-w-0"
										>
											<GitBranch data-icon="inline-start" />
											<span class="truncate"
												>{targetBranch || "Default branch"}</span
											>
										</Select.Trigger>
										<Select.Content
											class="max-h-64 max-w-[min(24rem,calc(100vw-2rem))]"
										>
											<Select.Group>
												{#each branches as branch}
													<Select.Item
														value={branch}
														class="min-w-0 [&_span]:min-w-0 [&_span]:overflow-hidden [&_span]:text-ellipsis"
														title={branch}>{branch}</Select.Item
													>
												{/each}
											</Select.Group>
										</Select.Content>
									</Select.Root>
								</div>
							{/if}

							<div class="flex min-w-0 flex-col gap-1.5">
								<label
									class="text-xs font-medium text-muted-foreground"
									for="autopilot-planner-provider">Planner provider</label
								>
								<Select.Root
									type="single"
									value={selectedPlannerProvider}
									onValueChange={(value) => {
										selectedPlannerProvider = value;
										plannerModelQuery = "";
										const first = plannerModels.find(
											(model) => model.providerId === value,
										);
										selectedModelKey = first
											? `${value}/${String(first.metadata?.modelId ?? first.name)}`
											: "__auto";
									}}
								>
									<Select.Trigger
										id="autopilot-planner-provider"
										class="h-9 w-full min-w-0"
										><span class="truncate"
											>{selectedPlannerProvider === "__auto"
												? "Auto (from team)"
												: (availablePlannerProviders.find(
														(provider) =>
															provider.providerId === selectedPlannerProvider,
													)?.name ?? selectedPlannerProvider)}</span
										></Select.Trigger
									>
									<Select.Content
										class="max-h-64 max-w-[min(24rem,calc(100vw-2rem))]"
										><Select.Group
											><Select.Item value="__auto">Auto (from team)</Select.Item
											>{#each availablePlannerProviders as provider}<Select.Item
													value={provider.providerId}
													>{provider.name}</Select.Item
												>{/each}</Select.Group
										></Select.Content
									>
								</Select.Root>
							</div>
							<div class="flex min-w-0 flex-col gap-1.5">
								<label
									class="text-xs font-medium text-muted-foreground"
									for="autopilot-planner-model">Planner model</label
								>
								<Popover.Root bind:open={plannerModelOpen}>
									<Popover.Trigger
										id="autopilot-planner-model"
										class="flex h-9 w-full min-w-0 items-center justify-between gap-2 rounded-md border border-input bg-background px-3 text-left text-sm"
										disabled={selectedPlannerProvider === "__auto"}
									>
										<span class="min-w-0 truncate"
											>{selectedPlannerProvider === "__auto"
												? "Choose provider first"
												: selectedModelLabel}</span
										><ChevronDown class="size-4 shrink-0 opacity-60" />
									</Popover.Trigger>
									<Popover.Content
										class="w-[var(--bits-popover-anchor-width)] min-w-64 max-w-[calc(100vw-2rem)] p-0"
										align="start"
									>
										<Command.Root>
											<Command.Input
												bind:value={plannerModelQuery}
												placeholder="Search planner models…"
											/>
											<Command.List class="max-h-64">
												<Command.Empty>No models found.</Command.Empty>
												<Command.Group heading="Models">
													{#each availablePlannerModels as item}{@const modelId =
															String(
																item.metadata?.modelId ?? item.name,
															)}{@const key = `${item.providerId}/${modelId}`}
														<Command.Item
															value={`${item.displayName} ${modelId}`}
															onSelect={() => {
																selectedModelKey = key;
																plannerModelOpen = false;
																plannerModelQuery = "";
															}}
														>
															<span class="min-w-0 flex-1 truncate"
																>{item.displayName}</span
															>
															{#if selectedModelKey === key}<Check
																	class="ml-auto size-4 shrink-0"
																/>{/if}
														</Command.Item>
													{/each}
												</Command.Group>
											</Command.List>
										</Command.Root>
									</Popover.Content>
								</Popover.Root>
							</div>
						</div>

						{#if !gitAvailable}
							<div
								role="alert"
								class="flex items-start gap-2 rounded-lg border border-amber-500/30 bg-amber-500/10 p-3 text-xs text-amber-200"
							>
								<CircleAlert class="mt-0.5 size-4 shrink-0 text-amber-300" />
								<div class="flex flex-col gap-0.5">
									<span class="font-medium">Repositori Git belum siap</span>
									<span class="text-amber-200/80">
										{gitMessage ||
											"Inisialisasi Git dan buat minimal 1 commit di folder project ini agar agent bisa bekerja di worktree terisolasi."}
									</span>
								</div>
							</div>
						{/if}

						{#if launchError}
							<div
								role="alert"
								class="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive"
							>
								<CircleAlert class="mt-0.5 size-4 shrink-0" />
								<span>{launchError}</span>
							</div>
						{/if}

						<div class="flex items-center justify-between gap-2 pt-1">
							<span class="text-[11px] text-muted-foreground">
								{selectedAgentIds.length} dari {agents.length} agent aktif dipilih
							</span>
							<Button
								onclick={() => void launch()}
								disabled={launching || !canLaunchPrompt || !agents.length}
							>
								{#if launching}
									<LoaderCircle data-icon="inline-start" class="animate-spin" />
									Memulai…
								{:else}
									<Play data-icon="inline-start" />
									Jalankan Autopilot
								{/if}
							</Button>
						</div>
					</section>

					<section
						aria-label="Registered agent team"
						class="flex flex-col gap-3 rounded-xl border border-border bg-card p-5 shadow-sm"
					>
						<div class="flex items-center justify-between gap-2">
							<div>
								<h2 class="text-sm font-semibold">Tim Agent Tersedia</h2>
								<p class="text-xs text-muted-foreground">
									Agent aktif dengan izin tulis Kanban
								</p>
							</div>
							<Button
								href={`/settings/agents?projectId=${encodeURIComponent(project.id)}`}
								variant="outline"
								size="sm"
							>
								Kelola Agent
							</Button>
						</div>

						{#if !agents.length}
							<div
								class="flex flex-col gap-2 rounded-lg border border-dashed border-border p-4 text-xs text-muted-foreground"
							>
								<p class="font-medium text-foreground">
									Belum ada agent Kanban yang aktif &amp; writable.
								</p>
								<p>
									Buat atau aktifkan agent di Settings → Agents dengan mode
									approval selain read-only agar autopilot dapat menugaskan
									task.
								</p>
							</div>
						{:else}
							<div class="flex flex-col gap-2">
								{#each agents as agent (agent.id)}
									{@const workingTask = workingAgentMap.get(agent.id)}
									{@const checked = selectedAgentIds.includes(agent.id)}
									<div
										class="flex flex-col gap-2 rounded-lg border border-border bg-background/60 p-3 transition hover:bg-muted/30"
									>
										<label class="flex cursor-pointer items-start gap-3">
											<Checkbox.Root
												{checked}
												aria-label={`Pilih agent ${agent.label}`}
												onCheckedChange={(value) =>
													toggleAgent(agent.id, value === true)}
												class="mt-0.5"
											/>
											<div class="min-w-0 flex-1 flex flex-col gap-1">
												<div class="flex flex-wrap items-center gap-1.5">
													<span class="truncate text-xs font-semibold"
														>{agent.label}</span
													>
													<Badge variant="secondary" class="text-[10px]"
														>{agent.role}</Badge
													>
													{#if workingTask}
														<Badge variant="default" class="text-[10px]"
															>Working</Badge
														>
													{:else}
														<Badge variant="outline" class="text-[10px]"
															>Idle</Badge
														>
													{/if}
												</div>
												<p class="truncate text-[11px] text-muted-foreground">
													{agent.provider}{agent.modelId
														? ` / ${agent.modelId}`
														: ""}
													{#if agent.skills.length}
														· {agent.skills.length} skills
													{/if}
												</p>
												{#if workingTask}
													<p class="truncate text-[11px] text-primary">
														Mengerjakan: {workingTask.title}
													</p>
												{/if}
											</div>
										</label>
										<div
											class="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2 text-[11px]"
										>
											{#if agent.approvalPolicy === "task_scoped_write"}
												<span class="flex items-center gap-1 text-emerald-400">
													<ShieldCheck size={12} />
													Auto-Write Worktree
												</span>
											{:else}
												<span class="text-amber-300">
													Minta izin per edit ({agent.approvalPolicy})
												</span>
												<Button
													size="sm"
													variant="outline"
													class="h-6 px-2 text-[11px]"
													disabled={actionBusy}
													onclick={() => void enableAgentAutoWrite(agent)}
												>
													Aktifkan Auto-Write
												</Button>
											{/if}
										</div>
									</div>
								{/each}
							</div>
						{/if}
					</section>
				</aside>

				<!-- Right column: Active Autopilot Runs & Review Gate -->
				<main class="flex min-w-0 flex-col gap-5">
					{#if runs.length > 0}
						<Tabs.Root bind:value={selectedPlanId} class="min-w-0">
							<div class="flex items-center justify-between gap-2">
								<span class="text-xs text-muted-foreground"
									>Riwayat run ({visibleRuns.length})</span
								>
								{#if hiddenRunIds.length}<Button
										size="sm"
										variant="ghost"
										onclick={() => (showHiddenRuns = !showHiddenRuns)}
										>{showHiddenRuns
											? "Tutup arsip"
											: `Arsip (${hiddenRunIds.length})`}</Button
									>{/if}
							</div>
							<Tabs.List
								aria-label="Autopilot runs"
								class="grid h-auto w-full grid-cols-1 gap-1 bg-transparent p-0 sm:grid-cols-2 xl:grid-cols-3"
							>
								{#each visibleRuns as run (run.plan.id)}
									<div class="relative min-w-0">
										<Tabs.Trigger
											value={run.plan.id}
											title={run.plan.title}
											class="h-10 w-full min-w-0 justify-between border border-border bg-card px-3 pr-9 data-active:border-primary/50"
										>
											<span class="min-w-0 truncate text-left"
												>{run.plan.title}</span
											>
											<Badge variant="secondary" class="shrink-0 text-[10px]"
												>{run.progress.done}/{run.progress.total}</Badge
											>
										</Tabs.Trigger>
										<button
											type="button"
											class="absolute right-1 top-1/2 grid size-7 -translate-y-1/2 place-items-center rounded-md text-muted-foreground hover:bg-accent hover:text-foreground"
											title={`Sembunyikan "${run.plan.title}" ke Arsip`}
											aria-label={`Sembunyikan "${run.plan.title}" ke Arsip`}
											onclick={() => setRunHidden(run.plan.id, true)}
											><X size={14} /></button
										>
									</div>
								{/each}
							</Tabs.List>
							{#if showHiddenRuns}<div
									class="flex flex-col gap-1 rounded-lg border border-border p-2"
								>
									{#each runs.filter( (run) => hiddenRunIds.includes(run.plan.id) ) as run (run.plan.id)}<div
											class="flex items-center justify-between gap-2 text-xs"
										>
											<span class="min-w-0 truncate" title={run.plan.title}
												>{run.plan.title}</span
											>
											<div class="flex shrink-0 items-center gap-1">
												<Button
													size="sm"
													variant="ghost"
													onclick={() => setRunHidden(run.plan.id, false)}
													>Pulihkan</Button
												>
												<Button
													size="sm"
													variant="ghost"
													class="text-destructive hover:text-destructive"
													disabled={run.tasks.some((t) =>
														["preparing", "running"].includes(t.status),
													)}
													onclick={() =>
														(deleteTarget = {
															id: run.plan.id,
															title: run.plan.title,
														})}
												>
													<Trash2 data-icon="inline-start" />
													Hapus
												</Button>
											</div>
										</div>{/each}
								</div>{/if}
						</Tabs.Root>
					{/if}

					{#if !selectedRun}
						<section
							class="flex flex-1 flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-border p-12 text-center"
						>
							<Bot size={32} class="text-muted-foreground" />
							<h2 class="text-base font-semibold">Belum ada Autopilot Run</h2>
							<p class="max-w-md text-xs text-muted-foreground">
								Masukkan task di panel sebelah kiri lalu klik "Jalankan
								Autopilot". Para agent yang sudah Anda buat akan otomatis
								merencanakan dan mengerjakan task tersebut.
							</p>
						</section>
					{:else}
						<section
							aria-label="Active autopilot run"
							class="flex flex-col gap-4 rounded-xl border border-border bg-card p-5 shadow-sm"
						>
							<div class="flex min-w-0 flex-col gap-4">
								<div class="flex min-w-0 flex-col gap-1">
									<div class="flex flex-wrap items-center gap-2">
										<h2 class="text-base font-semibold">
											{selectedRun.plan.title}
										</h2>
										<Badge variant="outline">
											{planStatusText(selectedRun)}
										</Badge>
									</div>
									{#if selectedRun.plan.summary}
										<p class="text-xs text-muted-foreground">
											{selectedRun.plan.summary}
										</p>
									{/if}
									{#if selectedRun.plan.sourceMessage}
										<p
											class="mt-1 max-h-52 overflow-y-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/30 px-3 py-2 text-xs text-muted-foreground"
										>
											Prompt: {selectedRun.plan.sourceMessage}
										</p>
									{/if}
								</div>

								<div
									class="flex flex-wrap items-center gap-2 border-t border-border pt-3"
								>
									<Button
										size="sm"
										variant="outline"
										onclick={() => void refreshAutopilot()}
										disabled={actionBusy}
									>
										<RefreshCw data-icon="inline-start" />
										Refresh
									</Button>
									<Button
										size="sm"
										variant="outline"
										href={`/?project=${project.id}&view=kanban`}
									>
										<Columns3 data-icon="inline-start" />
										Lihat Kanban
									</Button>
									{#if hasStalledQueue}
										<Button
											size="sm"
											onclick={() => void resumeRun()}
											disabled={actionBusy}
										>
											<Play data-icon="inline-start" />
											Lanjutkan Antrian ({stalledQueueCount})
										</Button>
									{/if}
									{#if hasRetryableItems}
										<Button
											size="sm"
											variant="outline"
											onclick={() => void retryRun()}
											disabled={actionBusy}
										>
											<RotateCcw data-icon="inline-start" />
											Coba Lagi yang Gagal
										</Button>
									{/if}
									{#if canCancelSelected}
										<Button
											size="sm"
											variant="outline"
											onclick={() => void cancelRun()}
											disabled={actionBusy}
										>
											<Square data-icon="inline-start" />
											Cancel Run
										</Button>
									{/if}
									{#if canDeleteSelected}
										<Button
											size="sm"
											variant="outline"
											class="text-destructive hover:text-destructive"
											onclick={() =>
												(deleteTarget = {
													id: selectedRun.plan.id,
													title: selectedRun.plan.title,
												})}
											disabled={actionBusy}
										>
											<Trash2 data-icon="inline-start" />
											Hapus Run
										</Button>
									{/if}
									{#if hasAnyFinishedTask}
										<Button
											size="sm"
											variant="outline"
											onclick={() => void loadAllChanges()}
											disabled={loadingChanges}
										>
											<FileCode data-icon="inline-start" />
											{showAllChanges
												? "Tutup Ringkasan Perubahan"
												: "Lihat Semua Perubahan"}
										</Button>
									{/if}
									{#if readyToMergeCount > 0}
										<Button
											size="sm"
											onclick={() => void mergeAllReady()}
											disabled={actionBusy}
										>
											<GitMerge data-icon="inline-start" />
											Approve &amp; Merge All ({readyToMergeCount})
										</Button>
									{/if}
								</div>
							</div>

							{#if selectedRun.plan.status !== "completed" && selectedRun.plan.status !== "failed"}
								<label
									class="flex cursor-pointer items-center justify-between gap-3 rounded-lg border border-border bg-muted/20 px-3 py-2 text-xs"
								>
									<span class="text-muted-foreground">
										Auto-merge otomatis semua branch saat seluruh task selesai
									</span>
									<Switch
										checked={Boolean(selectedRun.plan.autoMerge)}
										onCheckedChange={(value) => void toggleRunAutoMerge(value)}
										disabled={actionBusy}
										aria-label="Toggle auto-merge untuk run ini"
									/>
								</label>
							{/if}

							{#if showAllChanges && selectedRunChanges}
								<section
									aria-label="Unified changes summary"
									class="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-4"
								>
									<div
										class="flex flex-wrap items-center justify-between gap-2"
									>
										<div>
											<h3 class="text-sm font-semibold">
												Semua Perubahan ({selectedRunChanges.totalFiles} file dari
												{selectedRunChanges.taskDiffs.length} task/branch)
											</h3>
											<p class="text-xs text-muted-foreground">
												Gabungan perubahan dari seluruh branch dalam run ini
											</p>
										</div>
										<Button
											size="sm"
											variant="ghost"
											onclick={() => void loadAllChanges(true)}
											disabled={loadingChanges}
										>
											<RefreshCw data-icon="inline-start" />
											Muat Ulang Diff
										</Button>
									</div>
									{#if !selectedRunChanges.files.length}
										<p class="text-xs text-muted-foreground">
											Belum ada perubahan file yang tercatat pada run ini.
										</p>
									{:else}
										<div class="flex flex-wrap gap-1.5">
											{#each selectedRunChanges.files as file (file.path)}
												<Badge variant="outline" class="font-mono text-[11px]">
													{file.path}
												</Badge>
											{/each}
										</div>
										<div class="flex flex-col gap-2">
											{#each selectedRunChanges.taskDiffs as entry (entry.taskId)}
												<details
													class="rounded-md border border-border bg-background/80 p-3"
												>
													<summary class="cursor-pointer text-xs font-medium">
														{entry.title} · {entry.files.length} file
													</summary>
													<pre
														class="mt-2 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded bg-muted/40 p-2 font-mono text-xs">{entry.diff ||
															"(No diff)"}</pre>
												</details>
											{/each}
										</div>
									{/if}
								</section>
							{/if}

							<!-- Clear 4-Step Autopilot Progress Strip -->
							<div
								class="grid grid-cols-2 gap-2 rounded-lg border border-border bg-muted/20 p-2.5 text-xs sm:grid-cols-4"
								aria-label="Autopilot workflow stages"
							>
								{#each ["1. Perencanaan", "2. Eksekusi Agent", "3. Review & Diff", "4. Selesai & Merged"] as stageLabel, idx}
									{@const stepNum = idx + 1}
									{@const reached = runStageIndex >= stepNum}
									{@const current = runStageIndex === stepNum}
									<div
										class={`flex items-center gap-2 rounded-md px-2.5 py-1.5 ${current ? "bg-accent text-accent-foreground font-semibold" : reached ? "text-emerald-400" : "text-muted-foreground"}`}
									>
										{#if reached && !current}
											<Check size={13} class="shrink-0" />
										{:else if current && stepNum < 4 && selectedRun.plan.status !== "failed"}
											<LoaderCircle size={13} class="shrink-0 animate-spin" />
										{:else}
											<Clock3 size={13} class="shrink-0" />
										{/if}
										<span class="truncate">{stageLabel}</span>
									</div>
								{/each}
							</div>

							{#if selectedRunPendingPermissions.length > 0}
								<div
									role="alert"
									class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-amber-500/40 bg-amber-500/10 p-3 text-xs text-amber-200"
								>
									<div class="flex items-start gap-2">
										<CircleAlert
											class="mt-0.5 size-4 shrink-0 text-amber-300"
										/>
										<div>
											<p class="font-semibold text-amber-100">
												{selectedRunPendingPermissions.length} permintaan izin sedang
												menunggu persetujuan Anda
											</p>
											<p class="text-amber-200/80">
												Agent tidak dapat menulis atau menjalankan command
												sebelum Anda klik Izinkan di task terkait di bawah (atau
												aktifkan Auto-Write Worktree pada panel Tim Agent).
											</p>
										</div>
									</div>
								</div>
							{/if}

							{#if hasStalledQueue && selectedRunPendingPermissions.length === 0}
								<div
									role="status"
									class="flex flex-wrap items-center justify-between gap-3 rounded-lg border border-sky-500/30 bg-sky-500/10 p-3 text-xs text-sky-200"
								>
									<div class="flex items-start gap-2">
										<Clock3 class="mt-0.5 size-4 shrink-0 text-sky-300" />
										<div>
											<p class="font-semibold text-sky-100">
												Ada {stalledQueueCount} task yang siap dijalankan di antrian
											</p>
											<p class="text-sky-200/80">
												Klik "Lanjutkan Antrian" jika scheduler belum memulai
												task berikutnya setelah restart atau task sebelumnya
												selesai.
											</p>
										</div>
									</div>
									<Button
										size="sm"
										onclick={() => void resumeRun()}
										disabled={actionBusy}
									>
										<Play data-icon="inline-start" />
										Lanjutkan Antrian
									</Button>
								</div>
							{/if}

							{#if selectedRun.plan.errorMessage}
								<div
									role="alert"
									class="flex items-start gap-2 rounded-lg border border-destructive/30 bg-destructive/10 p-3 text-xs text-destructive"
								>
									<CircleAlert class="mt-0.5 size-4 shrink-0" />
									<span>{selectedRun.plan.errorMessage}</span>
								</div>
							{/if}

							{#if selectedRun.plan.status === "draft"}
								<div
									class="flex items-center gap-3 rounded-lg border border-border bg-muted/40 p-4 text-xs"
								>
									<LoaderCircle class="size-4 animate-spin text-primary" />
									<div class="flex flex-col gap-0.5">
										<span class="font-medium">
											{phaseLabel(selectedRun.activity?.phase)}
										</span>
										<span class="text-muted-foreground">
											Menyusun breakdown task dan memilih agent yang tepat…
										</span>
									</div>
								</div>
							{:else}
								<div class="flex flex-wrap items-center gap-3 text-xs">
									<span class="font-medium">
										Progress: {selectedRun.progress.done + readyToMergeCount} / {selectedRun
											.progress.total} selesai dikerjakan
									</span>
									{#if selectedRun.progress.running}
										<Badge variant="default"
											>{selectedRun.progress.running} running</Badge
										>
									{/if}
									{#if selectedRun.progress.ready}
										<Badge variant="outline"
											>{selectedRun.progress.ready} ready/queued</Badge
										>
									{/if}
									{#if selectedRun.progress.blocked}
										<Badge variant="outline"
											>{selectedRun.progress.blocked} blocked</Badge
										>
									{/if}
									{#if readyToMergeCount}
										<Badge variant="default"
											>{readyToMergeCount} waiting review</Badge
										>
									{/if}
									{#if selectedRun.progress.done}
										<Badge variant="secondary"
											>{selectedRun.progress.done} merged</Badge
										>
									{/if}
									{#if selectedRun.progress.failed}
										<Badge variant="destructive"
											>{selectedRun.progress.failed} failed</Badge
										>
									{/if}
								</div>
							{/if}

							<Separator />

							<div class="flex flex-col gap-4">
								{#each selectedRun.tasks as task (task.id)}
									{@const taskPendingPerms =
										pendingPermissionsByTask.get(task.id) ?? []}
									{@const expanded = isTaskExpanded(task)}
									<article
										class={`flex flex-col gap-3 rounded-lg border p-4 ${taskPendingPerms.length ? "border-amber-500/50 bg-amber-500/[0.04]" : "border-border bg-background/70"}`}
									>
										<div
											class="flex flex-wrap items-start justify-between gap-2"
										>
											<div class="min-w-0 flex-1 flex flex-col gap-1">
												<div class="flex flex-wrap items-center gap-2">
													{#if taskPendingPerms.length}
														<CircleAlert class="size-4 text-amber-400" />
													{:else if ["running", "preparing"].includes(task.status)}
														<LoaderCircle
															class="size-4 animate-spin text-primary"
														/>
													{:else if task.status === "completed"}
														<Check class="size-4 text-emerald-400" />
													{:else if task.status === "failed" || task.status === "merge_conflict"}
														<CircleAlert class="size-4 text-destructive" />
													{:else}
														<Clock3 class="size-4 text-muted-foreground" />
													{/if}
													<h3 class="text-sm font-semibold">{task.title}</h3>
													<Badge variant={statusVariant(task)}>
														{statusLabel(task)}
													</Badge>
													<Badge variant="outline" class="text-[10px]">
														{task.priority}
													</Badge>
												</div>
												<p class="text-xs text-muted-foreground">
													{task.description}
												</p>
											</div>

											<div class="flex items-center gap-2">
												{#if task.assignedAgent}
													<Badge variant="secondary" class="gap-1.5 text-xs">
														<Bot size={12} />
														{task.assignedAgent.label} ({task.assignedAgent
															.role})
													</Badge>
												{/if}
												{#if ["ready", "queued", "blocked", "failed"].includes(task.status) && agents.length > 1}
													<Select.Root
														type="single"
														value={task.assignedAgent?.id ?? ""}
														onValueChange={(value) => {
															if (value && value !== task.assignedAgent?.id) {
																void reassignTaskAgent(task, value);
															}
														}}
													>
														<Select.Trigger class="h-8 w-40 text-xs">
															<span class="truncate"
																>{task.assignedAgent?.label ??
																	"Ganti agent"}</span
															>
														</Select.Trigger>
														<Select.Content>
															<Select.Group>
																{#each agents as agent (agent.id)}
																	<Select.Item value={agent.id}>
																		{agent.label} ({agent.role})
																	</Select.Item>
																{/each}
															</Select.Group>
														</Select.Content>
													</Select.Root>
												{/if}
											</div>
										</div>

										{#if task.status === "blocked" && task.blockedBy.length}
											<div
												class="flex items-center gap-2 rounded-md border border-amber-500/25 bg-amber-500/10 px-3 py-2 text-xs text-amber-300"
											>
												<Clock3 size={14} class="shrink-0" />
												<span>
													Menunggu task selesai terlebih dahulu:
													<strong>{task.blockedBy.join(", ")}</strong>
												</span>
											</div>
										{/if}

										{#if task.errorMessage || task.latestRun?.errorMessage}
											<p
												class="whitespace-pre-wrap break-words rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive"
											>
												{task.errorMessage || task.latestRun?.errorMessage}
											</p>
										{/if}

										{#if task.acceptanceCriteria.length}
											<div class="flex flex-wrap gap-1.5">
												{#each task.acceptanceCriteria as criterion}
													<span
														class="rounded-md border border-border bg-muted/40 px-2 py-0.5 text-[11px] text-muted-foreground"
													>
														✓ {criterion}
													</span>
												{/each}
											</div>
										{/if}

										<div class="flex flex-wrap items-center gap-2 pt-1">
											{#if task.status === "ready_to_merge"}
												<Button
													size="sm"
													onclick={() => void approveAndMergeTask(task)}
													disabled={actionBusy}
												>
													<GitMerge data-icon="inline-start" />
													Approve &amp; Merge
												</Button>
												<Button
													size="sm"
													variant="outline"
													onclick={() => void toggleDiff(task.id)}
													disabled={loadingPanel[`diff:${task.id}`]}
												>
													<FileDiff data-icon="inline-start" />
													{task.id in expandedDiffs
														? "Tutup Diff"
														: "Review Diff"}
												</Button>
												<Button
													size="sm"
													variant="ghost"
													onclick={() => void discardTask(task)}
													disabled={actionBusy}
												>
													<Trash2 data-icon="inline-start" />
													Discard
												</Button>
											{/if}

											{#if task.status === "ready" || task.status === "queued"}
												<Button
													size="sm"
													variant="outline"
													onclick={() => void startSingleTask(task)}
													disabled={actionBusy}
												>
													<Play data-icon="inline-start" />
													Mulai Sekarang
												</Button>
											{/if}

											{#if ["failed", "cancelled"].includes(task.status)}
												<Button
													size="sm"
													variant="outline"
													onclick={() => void retrySingleTask(task)}
													disabled={actionBusy}
												>
													<RotateCcw data-icon="inline-start" />
													Coba Lagi
												</Button>
											{/if}

											{#if ["queued", "ready", "preparing", "running"].includes(task.status)}
												<Button
													size="sm"
													variant="ghost"
													onclick={() => void cancelSingleTask(task)}
													disabled={actionBusy}
												>
													<Square data-icon="inline-start" />
													Cancel
												</Button>
											{/if}

											<Button
												size="sm"
												variant={expanded ? "secondary" : "outline"}
												onclick={() => toggleTaskProgress(task)}
											>
												{#if ["running", "preparing"].includes(task.status)}
													<Activity data-icon="inline-start" />
												{:else}
													<Terminal data-icon="inline-start" />
												{/if}
												{expanded
													? "Sembunyikan Aktivitas"
													: "Lihat Aktivitas & Log"}
											</Button>
										</div>

										{#if task.id in expandedDiffs}
											<pre
												class="max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-md border border-border bg-muted/40 p-3 font-mono text-xs">{expandedDiffs[
													task.id
												]}</pre>
										{/if}

										{#if expanded}
											<div
												class="rounded-lg border border-border bg-background/80 p-3"
											>
												<TaskRunChat
													task={toTaskModel(task)}
													output={liveOutputByTask[task.id] ?? ""}
													activities={liveActivitiesByTask[task.id] ?? []}
													progress={liveProgressByTask[task.id] ?? []}
													{permissions}
													onpermission={decidePermission}
													oncancel={() => void cancelSingleTask(task)}
													showTaskHeader={false}
													showTaskBrief={false}
													hideEmptyAssistant
													wide
													compact
												/>
											</div>
										{/if}
									</article>
								{/each}
							</div>

							{#if hasAnyFinishedTask || selectedRun.plan.status === "completed"}
								<Separator />
								<section
									aria-label="AI revision request"
									class="flex flex-col gap-3 rounded-lg border border-border bg-muted/20 p-4"
								>
									<div class="flex flex-col gap-0.5">
										<h3 class="text-sm font-semibold">
											Ada bug atau perlu revisi setelah cek preview?
										</h3>
										<p class="text-xs text-muted-foreground">
											Jelaskan bagian yang ingin diperbaiki atau disesuaikan.
											Tim agent akan otomatis mengerjakan revisinya di worktree
											terpisah lalu menggabungkannya kembali.
										</p>
									</div>
									<Textarea
										bind:value={revisionFeedback}
										rows={3}
										placeholder="Contoh: Di halaman Rawat Inap tombol simpan masih error saat poli belum dipilih, dan tambahkan filter tanggal di halaman Laboratorium."
									/>
									<div class="flex justify-end">
										<Button
											size="sm"
											onclick={() => void sendRevision()}
											disabled={revising || !revisionFeedback.trim()}
										>
											{#if revising}
												<LoaderCircle
													data-icon="inline-start"
													class="animate-spin"
												/>
												Mengirim Revisi…
											{:else}
												<Send data-icon="inline-start" />
												Kirim Revisi ke Tim Agent
											{/if}
										</Button>
									</div>
								</section>
							{/if}
						</section>
					{/if}
				</main>
			</div>
		</div>
	</div>
{:else}
	<main
		class="flex min-h-svh flex-col items-center justify-center gap-4 text-sm"
	>
		<p class="text-destructive">{error || "Project not found"}</p>
		<Button href="/">Back to workspace</Button>
	</main>
{/if}

<AlertDialog.Root
	open={Boolean(deleteTarget)}
	onOpenChange={(open) => {
		if (!open && !actionBusy) deleteTarget = null;
	}}
>
	<AlertDialog.Content>
		<AlertDialog.Header>
			<AlertDialog.Title>Hapus Autopilot Run?</AlertDialog.Title>
			<AlertDialog.Description>
				Run <strong>{deleteTarget?.title}</strong> beserta task dan worktree yang
				belum di-merge akan dihapus permanen. Perubahan yang sudah di-merge ke
				branch tetap aman.
			</AlertDialog.Description>
		</AlertDialog.Header>
		<AlertDialog.Footer>
			<AlertDialog.Cancel disabled={actionBusy}>Batal</AlertDialog.Cancel>
			<AlertDialog.Action
				variant="destructive"
				disabled={actionBusy}
				onclick={() => void confirmDeleteRun()}
			>
				{actionBusy ? "Menghapus…" : "Hapus Permanen"}
			</AlertDialog.Action>
		</AlertDialog.Footer>
	</AlertDialog.Content>
</AlertDialog.Root>
