import { request } from "$lib/daemon";
export type ChatSession = {
	id: string;
	title: string;
	directory: string;
	parentID?: string;
	projectId?: string;
	time: { updated: number };
	/** Present when the conversation edits its own git worktree instead of the project folder. */
	workspace?: ChatWorkspace;
};

/** Isolation state for one chat session, from `/api/chat/sessions/:id/workspace`. */
export type ChatWorkspace = {
	/** `isolated` = its own git worktree; `shared` = the project folder itself. */
	mode: "shared" | "isolated";
	sessionId?: string;
	projectId?: string;
	path?: string;
	branch?: string;
	baseCommit?: string;
	status?: string;
	state?: "ready" | "error" | "unavailable";
	head?: string;
	clean?: boolean;
	pendingChanges?: boolean;
	integrated?: boolean;
	targetBranch?: string;
	targetHead?: string;
	error?: string;
	/** Set when a merge/sync stopped on conflicts. */
	conflictFiles?: string[];
	isolationAvailable?: boolean;
};
export type ChatChildSession = {
	id: string;
	title: string;
	parentID: string;
	time: { created?: number; updated: number };
	status: { type: string; message?: string };
};
export type ChatPart = {
	id: string;
	type: string;
	text?: string;
	filename?: string;
	designId?: string;
	viewport?: string;
	brief?: string;
	url?: string;
	tool?: string;
	state?: {
		status: string;
		title?: string;
		input?: Record<string, unknown>;
		output?: string;
		error?: string;
		metadata?: Record<string, unknown>;
	};
};
export type ChatMessage = {
	info: {
		id: string;
		role: string;
		modelID?: string;
		providerID?: string;
		agent?: string;
		error?: { name: string; data?: { message?: string } };
		cost?: number;
		tokens?: {
			total?: number;
			input?: number;
			output?: number;
			reasoning?: number;
			cache?: { read?: number; write?: number };
		};
		contextManagement?: {
			mode: "loom_owned" | "native_assisted" | "handoff_only";
			providerId: string;
			modelId?: string;
			contextWindowTokens: number | null;
			contextWindowSource: "runtime_catalog" | "open_code_alias" | "unknown";
			budgetTokens: number;
			estimatedInputTokens: number;
			estimateSource: "characters_divided_by_four";
			budgetSource: "model_catalog" | "conservative_default";
			compacted: boolean;
			compactionReason?: string;
			checkpointBoundary?: {
				coveredMessageCount: number;
				lastMessageId: string;
				sourceReferences: string[];
			};
			limitations: string[];
		};
		time: { created: number; completed?: number };
	};
	parts: ChatPart[];
};
export type FileDiff = {
	file: string;
	patch?: string;
	before?: string;
	after?: string;
	additions: number;
	deletions: number;
	status?: string;
};
export type WorkspaceFileEntry = {
	name: string;
	path: string;
	type: "file" | "directory";
};
export type WorkspaceFilePreview = {
	path: string;
	content: string | null;
	binary: boolean;
	complete: boolean;
	byteSize: number;
	revision: string;
};
export type Question = {
	id: string;
	questions: Array<{
		header: string;
		question: string;
		multiple?: boolean;
		options: Array<{ label: string; description: string; value?: string }>;
	}>;
};
export type ChatAttachment = {
	filename: string;
	mime: string;
	data: string;
};
export type ChatState = {
	session: ChatSession;
	messages: ChatMessage[];
	status: { type: string; message?: string };
	permissions: Array<{ id: string; permission: string; patterns: string[] }>;
	questions: Question[];
};
export type Model = {
	providerID: string;
	modelID: string;
	name: string;
	provider: string;
	providerId?: string;
	connectionId?: string;
	capabilities?: string[];
	variants?: string[];
	contextWindow?: number;
	outputLimit?: number;
	designSupported?: boolean;
	openCodeProviderID?: string;
	openCodeModelID?: string;
};
export type Catalog = {
	models: Model[];
	defaults: Record<string, string>;
	agents: Array<{ name: string; description?: string; mode: string }>;
	commands: Array<{ name: string; description?: string }>;
};

/**
 * Provider ids that are their own first-class Loom adapter (a dedicated CLI
 * runtime). A model reported by these adapters must keep its own identity —
 * otherwise a shared model id (e.g. a `gpt-*` id that also appears in the
 * OpenCode catalog) would wrongly relabel a native Codex/Claude model as
 * "OpenCode". Models from upstream-only ids (google, openai, xai, …) that are
 * actually served through the OpenCode adapter are still canonicalized below.
 */
const NATIVE_ADAPTER_IDS = new Set([
	"opencode",
	"codex",
	"claude",
	"anthropic",
	"agy",
	"antigravity",
]);

/** Resolve the selected Loom adapter when a provider reports its upstream vendor. */
export function canonicalProviderID(
	catalog: Catalog,
	providerID?: string,
	modelID?: string,
) {
	if (!providerID || !modelID) return providerID;
	if (NATIVE_ADAPTER_IDS.has(providerID.toLowerCase())) return providerID;
	const reportedModel = modelID.toLowerCase();
	const openCodeModel = catalog.models.find((item) => {
		if (item.providerID.toLowerCase() !== "opencode") return false;
		const catalogModel = item.modelID.toLowerCase();
		return (
			catalogModel === reportedModel ||
			catalogModel.endsWith(`/${reportedModel}`) ||
			reportedModel.endsWith(`/${catalogModel}`)
		);
	});
	return openCodeModel ? "opencode" : providerID;
}

/** Resolve a runtime-reported model to the adapter/model key shown in the UI. */
export function canonicalModelSelection(
	catalog: Catalog,
	providerID: string,
	modelID: string,
) {
	const canonicalProvider =
		canonicalProviderID(catalog, providerID, modelID) ?? providerID;
	const normalizedModel = modelID.toLowerCase();
	const model = catalog.models.find((item) => {
		if (item.providerID.toLowerCase() !== canonicalProvider.toLowerCase())
			return false;
		const candidate = item.modelID.toLowerCase();
		return (
			candidate === normalizedModel ||
			candidate.endsWith(`/${normalizedModel}`) ||
			normalizedModel.endsWith(`/${candidate}`)
		);
	});
	return model
		? `${model.providerID}/${model.modelID}`
		: `${canonicalProvider}/${modelID}`;
}

/** Return a user-facing provider name for both built-in and custom providers. */
export function providerDisplayName(
	catalog: Catalog,
	providerID?: string,
	modelID?: string,
) {
	if (!providerID) return "Assistant";
	const normalized = (
		canonicalProviderID(catalog, providerID, modelID) ?? providerID
	).toLowerCase();
	// OpenCode may report the upstream model vendor (for example, Google) in
	// catalog metadata. The user selected the OpenCode adapter, so keep that
	// identity in chat labels instead of exposing the upstream vendor.
	if (normalized === "opencode") return "OpenCode";
	const model = catalog.models.find(
		(item) => item.providerID.toLowerCase() === normalized,
	);
	if (model?.provider?.trim()) return model.provider.trim();
	if (normalized === "agy" || normalized === "antigravity") return "Agy";
	if (normalized === "claude" || normalized === "anthropic") return "Claude";
	if (normalized === "codex" || normalized === "openai") return "Codex";
	if (normalized.startsWith("loom_custom_")) {
		const label = providerID
			.slice("loom_custom_".length)
			.replace(/_[a-f0-9]{8,}$/i, "");
		return label
			.replace(/[_-]+/g, " ")
			.replace(/\b\w/g, (letter) => letter.toUpperCase());
	}
	return providerID;
}

/** Hide internal custom-provider IDs if they appear in a runtime status string. */
export function friendlyProviderStatus(
	catalog: Catalog,
	message?: string,
	providerID?: string,
	modelID?: string,
) {
	if (!message) return "";
	let friendly = message;
	const canonicalProvider = canonicalProviderID(catalog, providerID, modelID);
	if (canonicalProvider === "opencode") {
		const upstreamNames = new Set(
			catalog.models
				.filter((model) => model.providerID.toLowerCase() === "opencode")
				.map((model) => model.provider?.trim())
				.filter((name): name is string => !!name),
		);
		for (const upstreamName of upstreamNames) {
			const escaped = upstreamName.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
			friendly = friendly.replace(
				new RegExp(`\\b${escaped}\\b`, "gi"),
				"OpenCode",
			);
		}
	}
	const providerIDs = new Set(
		catalog.models
			.map((model) => model.providerID)
			.filter((providerID) =>
				providerID.toLowerCase().startsWith("loom_custom_"),
			),
	);
	for (const providerID of providerIDs) {
		const label = providerDisplayName(catalog, providerID);
		const escaped = providerID.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
		friendly = friendly.replace(new RegExp(escaped, "gi"), label);
	}
	friendly = friendly.replace(
		/loom_custom_(.+?)_([a-f0-9]{8,})(?=\b|$)/gi,
		(_match, rawLabel: string) =>
			rawLabel
				.replace(/[_-]+/g, " ")
				.replace(/\b\w/g, (letter) => letter.toUpperCase()),
	);
	return friendly;
}

const root = "/api/chat";
const catalogCache = new Map<string, Catalog>();
const catalogRequests = new Map<string, Promise<Catalog>>();
const catalogGenerations = new Map<string, number>();
function invalidateCatalog(projectId: string) {
	catalogGenerations.set(
		projectId,
		(catalogGenerations.get(projectId) ?? 0) + 1,
	);
	catalogCache.delete(projectId);
	catalogRequests.delete(projectId);
	if (typeof localStorage !== "undefined") {
		try {
			localStorage.removeItem(catalogStorageKey(projectId));
		} catch {}
	}
}
const catalogStorageKey = (projectId: string) =>
	`loom.chat.catalog.${projectId}`;
function isCatalog(value: unknown): value is Catalog {
	if (!value || typeof value !== "object") return false;
	const catalog = value as Partial<Catalog>;
	return (
		Array.isArray(catalog.models) &&
		!!catalog.defaults &&
		typeof catalog.defaults === "object" &&
		Array.isArray(catalog.agents) &&
		Array.isArray(catalog.commands)
	);
}
function readCachedCatalog(projectId: string): Catalog | undefined {
	const cached = catalogCache.get(projectId);
	if (cached) return cached;
	if (typeof localStorage === "undefined") return undefined;
	try {
		const value: unknown = JSON.parse(
			localStorage.getItem(catalogStorageKey(projectId)) ?? "null",
		);
		if (!isCatalog(value)) return undefined;
		catalogCache.set(projectId, value);
		return value;
	} catch {
		return undefined;
	}
}
function writeCachedCatalog(projectId: string, value: Catalog) {
	catalogCache.set(projectId, value);
	if (typeof localStorage === "undefined") return;
	try {
		localStorage.setItem(catalogStorageKey(projectId), JSON.stringify(value));
	} catch {
		// Browser storage can be disabled or full; the in-memory cache still works.
	}
}
const post = <T>(path: string, body: unknown = {}) =>
	request<T>(root + path, { method: "POST", body: JSON.stringify(body) });
export const chat = {
	sessions: (projectId: string) =>
		request<ChatSession[]>(
			`${root}/sessions?projectId=${encodeURIComponent(projectId)}`,
		),
	children: (id: string) =>
		request<ChatChildSession[]>(
			`${root}/sessions/${encodeURIComponent(id)}/children`,
		),
	create: (
		projectId: string,
		title: string,
		mode: "shared" | "isolated" = "shared",
	) => post<ChatSession>("/sessions", { projectId, title, mode }),
	/** Where this session's agent actually edits files: shared checkout or own worktree. */
	workspace: (id: string) =>
		request<ChatWorkspace>(
			`${root}/sessions/${encodeURIComponent(id)}/workspace`,
		),
	/** Commit the workspace output onto its branch so it can be reviewed and merged. */
	checkpoint: (id: string, message?: string) =>
		post<ChatWorkspace & { sha: string }>(
			`/sessions/${encodeURIComponent(id)}/workspace/checkpoint`,
			{ message },
		),
	/** Integrate the session branch into the project's target branch. */
	mergeWorkspace: (id: string) =>
		post<ChatWorkspace & { sha: string }>(
			`/sessions/${encodeURIComponent(id)}/workspace/merge`,
			{},
		),
	/** Pull the target branch into this workspace to pick up another tab's work. */
	syncWorkspace: (id: string, sourceRef?: string) =>
		post<ChatWorkspace & { head: string }>(
			`/sessions/${encodeURIComponent(id)}/workspace/sync`,
			{ sourceRef },
		),
	discardWorkspace: (id: string) =>
		post<{ discarded: boolean }>(
			`/sessions/${encodeURIComponent(id)}/workspace/discard`,
			{},
		),
	state: (id: string) =>
		request<ChatState>(`${root}/sessions/${encodeURIComponent(id)}`),
	/** Report which project a tab's session belongs to (backfills ownership). */
	ownership: (id: string, projectId: string) =>
		post<{ ok: boolean }>(`/sessions/${encodeURIComponent(id)}/ownership`, {
			projectId,
		}),
	send: (
		id: string,
		input: {
			text: string;
			agent?: string;
			customAgentId?: string;
			model?: { providerID: string; modelID: string };
			thinkingMode?: string;
			files: string[];
			attachments?: ChatAttachment[];
			designNodeIds?: string[];
			sshConnectionIds?: string[];
			sessionRefs?: string[];
			taskRefs?: string[];
			agents: string[];
		},
	) => post<void>(`/sessions/${encodeURIComponent(id)}/messages`, input),
	supersede: (id: string, messageIds: string[]) =>
		post<{ ok: boolean }>(`/sessions/${encodeURIComponent(id)}/supersede`, {
			messageIds,
		}),
	restoreConversationCheckpoint: (id: string, messageId: string) =>
		post<{ ok: boolean }>(
			`/sessions/${encodeURIComponent(id)}/conversation-checkpoints/restore`,
			{ messageId },
		),
	status: (id: string) =>
		request<{
			status: { type: string; message?: string };
			count: number;
			lastMessageId: string;
			lastCompleted: number | null;
			lastMessagePreview?: string;
			busy: boolean;
			pendingPermissions: number;
			pendingQuestions: number;
		}>(`${root}/sessions/${encodeURIComponent(id)}/status`),
	abort: (id: string) => post(`/sessions/${encodeURIComponent(id)}/abort`),
	/** Ask Loom to compact the conversation context (native or next request). */
	compactContext: (id: string) =>
		post<{
			native: boolean;
			compacted: boolean;
			scheduled?: boolean;
			message?: string;
		}>(`/sessions/${encodeURIComponent(id)}/compact`),
	rename: (id: string, title: string) =>
		post(`/sessions/${encodeURIComponent(id)}/rename`, { title }),
	remove: (id: string) =>
		request<void>(`${root}/sessions/${encodeURIComponent(id)}`, {
			method: "DELETE",
		}),
	diff: (id: string) =>
		request<FileDiff[]>(`${root}/sessions/${encodeURIComponent(id)}/diff`),
	cachedCatalog: (projectId: string) => readCachedCatalog(projectId),
	invalidateCatalog,
	catalog: (projectId: string, options: { force?: boolean } = {}) => {
		if (options.force) invalidateCatalog(projectId);
		const pending = catalogRequests.get(projectId);
		if (pending) return pending;
		const generation = catalogGenerations.get(projectId) ?? 0;
		const catalogPath = `${root}/catalog?projectId=${encodeURIComponent(projectId)}${options.force ? "&refresh=1" : ""}`;
		const result = request<Catalog>(catalogPath)
			.catch(async (error) => {
				// A daemon restart can close the Vite proxy connection mid-request.
				// Retry this read once, then keep the last usable picker data.
				if (
					error instanceof Error &&
					/fetch|network|socket|500|502|503|504/i.test(error.message)
				) {
					await new Promise((resolve) => setTimeout(resolve, 400));
					return request<Catalog>(catalogPath).catch((retryError) => {
						const cached = readCachedCatalog(projectId);
						if (cached && !options.force) return cached;
						throw retryError;
					});
				}
				throw error;
			})
			.then((catalog) => {
				if ((catalogGenerations.get(projectId) ?? 0) === generation)
					writeCachedCatalog(projectId, catalog);
				return catalog;
			});
		catalogRequests.set(projectId, result);
		void result
			.finally(() => {
				if (catalogRequests.get(projectId) === result)
					catalogRequests.delete(projectId);
			})
			.catch(() => {});
		return result;
	},
	files: (projectId: string, query: string) =>
		request<string[]>(
			`${root}/files?${new URLSearchParams({ projectId, query })}`,
		),
	preferences: () =>
		request<{ favoriteModels: string[] }>(`${root}/preferences`),
	savePreferences: (favoriteModels: string[]) =>
		request<{ favoriteModels: string[] }>(`${root}/preferences`, {
			method: "PUT",
			body: JSON.stringify({ favoriteModels }),
		}),
	file: (projectId: string, path: string) =>
		request<{ type: string; content: string; encoding?: string }>(
			`${root}/file?${new URLSearchParams({ projectId, path })}`,
		),
	workspaceTree: (projectId: string, directory = "", workspaceId = "") =>
		request<{
			context: {
				kind: "project";
				projectId: string;
				workspaceId: string;
				label: string;
			};
			directory: string;
			entries: WorkspaceFileEntry[];
			truncated: boolean;
		}>(
			`${root}/workspace/tree?${new URLSearchParams({ projectId, directory, ...(workspaceId ? { workspaceId } : {}) })}`,
		),
	workspaceFile: (projectId: string, path: string, workspaceId: string) =>
		request<WorkspaceFilePreview>(
			`${root}/workspace/file?${new URLSearchParams({ projectId, path, workspaceId })}`,
		),
	saveWorkspaceFile: (
		projectId: string,
		workspaceId: string,
		path: string,
		content: string,
		expectedRevision: string,
		requestId: string,
	) =>
		request<{ path: string; byteSize: number; revision: string }>(
			`${root}/workspace/file`,
			{
				method: "PUT",
				body: JSON.stringify({
					projectId,
					workspaceId,
					path,
					content,
					expectedRevision,
					requestId,
				}),
			},
		),
	createWorkspaceFile: (
		projectId: string,
		workspaceId: string,
		parent: string,
		name: string,
		requestId: string,
	) =>
		post<{ path: string; type: "file" }>("/workspace/file", {
			projectId,
			workspaceId,
			parent,
			name,
			requestId,
		}),
	createWorkspaceDirectory: (
		projectId: string,
		workspaceId: string,
		parent: string,
		name: string,
		requestId: string,
	) =>
		post<{ path: string; type: "directory" }>("/workspace/directory", {
			projectId,
			workspaceId,
			parent,
			name,
			requestId,
		}),
	permission: (
		id: string,
		requestId: string,
		reply: "once" | "always" | "reject",
	) =>
		post(
			`/sessions/${encodeURIComponent(id)}/permission/${encodeURIComponent(requestId)}`,
			{ reply },
		),
	question: (id: string, requestId: string, answers: string[][]) =>
		post(
			`/sessions/${encodeURIComponent(id)}/question/${encodeURIComponent(requestId)}`,
			{
				answers,
			},
		),
};

// Pure, provider-agnostic helpers live in a daemon-free module so they can be
// unit tested and shared by the split pane and the projects page.
export {
	groupTurns,
	isContextOverflowError,
	permissionActionLabel,
	supersededIds,
	userMessageText,
} from "./chat-utils";
