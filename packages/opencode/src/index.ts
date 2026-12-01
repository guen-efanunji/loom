import { execFile as execFileCallback, spawn } from "node:child_process";
import { access, readFile, stat } from "node:fs/promises";
import { homedir } from "node:os";
import { delimiter, join } from "node:path";
import { promisify } from "node:util";
import { z } from "zod";

type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;
const execFile = promisify(execFileCallback);

const registeredServiceSchema = z.object({
	url: z
		.string()
		.url()
		.refine((value) => {
			const hostname = new URL(value).hostname;
			return ["localhost", "127.0.0.1", "[::1]", "::1"].includes(hostname);
		}),
	password: z.string().optional(),
});

type GatewaySessionStatus = {
	type: string;
	message?: string;
	attempt?: number;
	next?: number;
	action?: { reason?: string; title?: string; message?: string };
};

function isQuotaExhaustedDetail(detail: string, reason?: string): boolean {
	// Mirror of the chat server's helper: upstream quota exhaustion arrives as
	// "Free usage limit reached", "usage exceeded", "rate limit", … and must be
	// terminal, never an endless `retry` that re-issues the same prompt.
	if (reason === "free_tier_limit") return true;
	if (
		reason &&
		/limit|quota|rate.?limit|billing|capacity/i.test(reason) &&
		!/context/i.test(reason)
	)
		return true;
	return /quota|usage (?:exceeded|limit)|limit reached|free (?:tier|usage)|\b429\b|rate[ -]?limit|billing|subscribe|insufficient credits|resource exhausted|payment required|over quota|capacity|weekly limit|monthly limit/i.test(
		detail ?? "",
	);
}

function retryFailure(status: GatewaySessionStatus): string | null {
	if (status.type !== "retry") return null;
	const detail = [status.message, status.action?.title, status.action?.message]
		.filter((value): value is string => Boolean(value?.trim()))
		.filter((value, index, values) => values.indexOf(value) === index)
		.join(". ");
	const delay = typeof status.next === "number" ? status.next - Date.now() : 0;
	// A retry scheduled far in the future is terminal for interactive chat
	// even when the provider's phrasing is unknown to the matcher above.
	const exhausted =
		isQuotaExhaustedDetail(detail ?? "", status.action?.reason) ||
		delay > 10 * 60_000;
	if (!exhausted) return null;
	const retryIn =
		delay > 0
			? ` Retry scheduled in ${formatRetryDelay(delay)}${status.attempt ? ` (attempt ${status.attempt})` : ""}.`
			: "";
	return `${detail || "Provider retry is not expected soon."}${retryIn}`;
}

function formatRetryDelay(delay: number): string {
	const minutes = Math.ceil(delay / 60_000);
	if (minutes < 60) return `${minutes}m`;
	const hours = Math.floor(minutes / 60);
	const remaining = minutes % 60;
	return remaining ? `${hours}h ${remaining}m` : `${hours}h`;
}

function authHeaders(
	headers?: RequestInit["headers"],
	servicePassword?: string,
): Headers {
	const result = new Headers(headers);
	const password =
		process.env.OPENCODE_SERVER_PASSWORD?.trim() || servicePassword?.trim();
	if (password && !result.has("authorization")) {
		const username = process.env.OPENCODE_SERVER_USERNAME?.trim() || "opencode";
		result.set(
			"authorization",
			`Basic ${Buffer.from(`${username}:${password}`).toString("base64")}`,
		);
	}
	return result;
}

/**
 * OpenCode 2.2+ wraps almost every JSON payload in a `{ data: ... }` envelope —
 * lists and single entities alike, often next to a sibling `location`. A few
 * diagnostic endpoints (for example `/api/info`) still return bare payloads.
 * Normalizing the envelope away here keeps every caller reading the declared
 * schema shapes instead of leaking object bodies into `.flatMap`/`.find`.
 */
export function unwrapOpenCodeEnvelope<T>(body: unknown): T {
	if (
		body !== null &&
		typeof body === "object" &&
		!Array.isArray(body) &&
		"data" in (body as Record<PropertyKey, unknown>)
	) {
		return (body as Record<PropertyKey, unknown>).data as T;
	}
	return body as T;
}

/**
 * OpenCode pages `GET /session/:id/message` with a default page size of 50 rows
 * (the schema caps a page at 200). Reading it once therefore silently dropped
 * the oldest turns of any chat longer than a page; history reads walk the
 * cursor instead.
 */
const SESSION_MESSAGES_PAGE_SIZE = 200;
const SESSION_MESSAGES_MAX_PAGES = 50;

/**
 * Guard for endpoints that must answer with a list. Old gateway versions
 * surfaced non-array bodies through generic array methods and crashed with a
 * cryptic `X.flatMap is not a function`; fail loudly with the endpoint instead.
 */
export function requireOpenCodeArray<T>(body: unknown, endpoint: string): T[] {
	if (Array.isArray(body)) return body as T[];
	throw new OpenCodeError(
		"INVALID_RESPONSE",
		`OpenCode returned an unexpected response shape from ${endpoint}`,
		{ endpoint },
	);
}

/**
 * OpenCode 2.2 moved a session's working directory into a nested
 * `location: { directory }` field; the daemon reads `directory` straight off
 * session payloads everywhere (scope matching, file references, run cwd).
 * Re-expose the alias at the top level of entities and list items without
 * dropping the original field.
 */
function withDirectoryAlias<T>(body: unknown): T {
	const alias = (item: unknown) => {
		if (!item || typeof item !== "object" || Array.isArray(item)) return item;
		const record = item as Record<string, unknown>;
		const location = record.location as Record<string, unknown> | undefined;
		if (
			record.directory !== undefined ||
			!location ||
			typeof location.directory !== "string"
		)
			return item;
		return { ...record, directory: location.directory };
	};
	if (Array.isArray(body)) return body.map(alias) as T;
	return alias(body) as T;
}

/**
 * Detects the "this endpoint no longer exists or is shadowed" outcomes a
 * modern OpenCode gives for legacy routes (404) and route-shadowed rewrites
 * of them (400), which is the cue to fall back to the old gateway vocabulary.
 */
export function missingOpenCodeEndpoint(error: unknown): boolean {
	return (
		error instanceof OpenCodeError &&
		(error.details.status === "400" || error.details.status === "404")
	);
}

/**
 * Translates the active-run snapshot vocabulary (`running`) back into the
 * per-session status map vocabulary (`busy`) that every consumer reads.
 */
function withStatusVocabulary<T>(statuses: unknown): T {
	if (!statuses || typeof statuses !== "object") return statuses as T;
	return Object.fromEntries(
		Object.entries(statuses as Record<string, { type?: string }>).map(
			([sessionId, entry]) => [
				sessionId,
				entry?.type === "running" ? { ...entry, type: "busy" } : entry,
			],
		),
	) as T;
}

/**
 * OpenCode 2.2 flattened stream messages into `{ type, text | content, ... }`
 * while Loom reads the old `{ info: { role, error, time }, parts }` shape
 * everywhere. Rebuild that shape for messages that arrive unflattened;
 * messages that already carry `info` pass through untouched.
 */
function withMessageShim<T>(body: unknown): T {
	if (!Array.isArray(body)) return body as T;
	let changed = false;
	const mapped = body.map((message) => {
		const rebuilt = shimOpenCodeMessage(message);
		if (rebuilt !== message) changed = true;
		return rebuilt;
	});
	return (changed ? mapped : body) as T;
}

function shimOpenCodeMessage(message: unknown): unknown {
	if (!message || typeof message !== "object" || Array.isArray(message))
		return message;
	const envelope = message as {
		id?: unknown;
		type?: unknown;
		text?: unknown;
		files?: unknown;
		content?: unknown;
		error?: { type?: unknown; message?: unknown };
		time?: { created?: unknown; completed?: unknown };
		tokens?: unknown;
		cost?: unknown;
		model?: { id?: unknown; providerID?: unknown };
		info?: unknown;
	};
	if (envelope.info && typeof envelope.info === "object") return message;
	const type = typeof envelope.type === "string" ? envelope.type : "";
	if (!type) return message;
	const isTurn = type === "user" || type === "assistant";
	const info: Record<string, unknown> = {
		id: typeof envelope.id === "string" ? envelope.id : `shim-${type}`,
		role: type,
		time: {
			created:
				typeof envelope.time?.created === "number"
					? envelope.time.created
					: Date.now(),
			...(typeof envelope.time?.completed === "number"
				? { completed: envelope.time.completed }
				: {}),
		},
		// Service-level messages (idle/compaction/synthetic/...) have no legacy
		// counterpart and no dialogue payload; keep them as bookkeeping so
		// display filters that drop hidden messages still normalize.
		...(!isTurn ? { hidden: true } : {}),
	};
	if (
		typeof envelope.model?.id === "string" &&
		typeof envelope.model?.providerID === "string"
	)
		// Assistant models arrive as `{ id, providerID }` in 2.2; the flat
		// shape surfaced them as `modelID`/`providerID` on `info`.
		Object.assign(info, {
			modelID: envelope.model.id,
			providerID: envelope.model.providerID,
		});
	if (typeof envelope.cost === "number") info.cost = envelope.cost;
	if (envelope.tokens && typeof envelope.tokens === "object")
		info.tokens = envelope.tokens;
	if (
		envelope.error &&
		typeof envelope.error === "object" &&
		typeof envelope.error.message === "string"
	)
		info.error = {
			name:
				typeof envelope.error.type === "string" ? envelope.error.type : "Error",
			data: { message: envelope.error.message },
		};
	const parts: Array<Record<string, unknown>> = [];
	const addPart = (index: number, part: Record<string, unknown>) =>
		parts.push({ id: `${info.id}-part-${index}`, ...part });
	if (isTurn && Array.isArray(envelope.content)) {
		for (const [index, raw] of envelope.content.entries()) {
			if (!raw || typeof raw !== "object" || Array.isArray(raw)) continue;
			const item = raw as Record<string, unknown>;
			if (item.type === "text" && typeof item.text === "string")
				addPart(index, { type: "text", text: item.text });
			// Tool calls stream as their own entries; carry unknown shapes
			// through so run traces keep as much detail as possible.
			else addPart(index, { type: item.type ?? "tool", ...item });
		}
	}
	if (type === "user" && typeof envelope.text === "string")
		addPart(0, { type: "text", text: envelope.text });
	if (Array.isArray(envelope.files)) {
		for (const raw of envelope.files) {
			if (!raw || typeof raw !== "object") continue;
			const item = raw as Record<string, unknown>;
			if (typeof item.uri !== "string") continue;
			addPart(parts.length, {
				type: "file",
				url: item.uri,
				...(typeof item.name === "string" ? { name: item.name } : {}),
			});
		}
	}
	return { info, parts };
}

export type OpenCodeManager = {
	discover(): Promise<boolean>;
	start(): Promise<void>;
	health(): Promise<boolean>;
	stop(): Promise<void>;
};

export type AgentRunStatus =
	| "queued"
	| "running"
	| "waiting_permission"
	| "completed"
	| "failed"
	| "cancelled"
	| "interrupted";

export type RuntimeOutput = {
	output: string;
	truncated?: boolean;
	/** Assistant text parts plus tool activities, in conversation order. */
	parts?: Array<
		| { type: "text"; id: string; text: string }
		| { type: "activity"; id: string }
	>;
	/** Normalized tool calls made during the run. */
	activities?: Array<{
		id: string;
		tool: string;
		status: "running" | "completed" | "error";
		input?: Record<string, unknown>;
		output?: string;
		error?: string;
		metadata?: Record<string, unknown>;
	}>;
	/** Usage the gateway reported for the turn. */
	tokens?: {
		total?: number;
		input?: number;
		output?: number;
		reasoning?: number;
		cache?: { read?: number; write?: number };
	};
	cost?: number;
};

export type AgentModel = {
	providerID: string;
	modelID: string;
};

export type AgentRuntime = {
	createSession(input: {
		cwd: string;
		title: string;
		readOnly?: boolean;
	}): Promise<{ id: string }>;
	prompt(input: {
		sessionId: string;
		prompt: string;
		system?: string;
		model?: AgentModel;
		variant?: string;
		images?: Array<{ mime: string; data: string }>;
		files?: Array<{ uri: string; name?: string; mime?: string }>;
		agents?: Array<{ name: string }>;
	}): Promise<void>;
	status(sessionId: string): Promise<AgentRunStatus>;
	lastError?(sessionId: string): Promise<string | null>;
	readOutput?(sessionId: string): Promise<RuntimeOutput | null>;
	wait(
		sessionId: string,
		options?: {
			timeoutMs?: number;
			pollIntervalMs?: number;
			onStatus?: (status: AgentRunStatus) => void | Promise<void>;
		},
	): Promise<
		Exclude<AgentRunStatus, "queued" | "running" | "waiting_permission">
	>;
	abort(sessionId: string): Promise<void>;
	deleteSession?(sessionId: string): Promise<void>;
	getDiff(sessionId: string): Promise<unknown>;
	/**
	 * Complete session timeline, oldest first. Runtimes that page their history
	 * implement this so callers never rebuild a chat from the newest page alone.
	 */
	listMessages?(sessionId: string, directory?: string): Promise<unknown[]>;
};

export type ProcessHandle = {
	kill(signal?: NodeJS.Signals): boolean;
	once(
		event: "error" | "exit",
		listener: (...args: unknown[]) => void,
	): ProcessHandle;
};

export type ProcessRunner = (
	command: string,
	args: readonly string[],
	options: { env?: NodeJS.ProcessEnv },
) => ProcessHandle;

export class OpenCodeError extends Error {
	readonly code:
		| "NOT_INSTALLED"
		| "START_FAILED"
		| "HEALTH_TIMEOUT"
		| "HTTP_ERROR"
		| "INVALID_RESPONSE"
		| "STOP_FAILED";
	readonly details: Record<string, string>;

	constructor(
		code: OpenCodeError["code"],
		message: string,
		details: Record<string, string> = {},
	) {
		super(message);
		this.name = "OpenCodeError";
		this.code = code;
		this.details = details;
	}
}

const healthSchema = z.object({
	version: z.string().optional(),
});

const defaultOpenCodePort = 4096;

function openCodeBaseUrl(port = defaultOpenCodePort): string {
	return `http://127.0.0.1:${port}`;
}

function openCodeServerUrl(info: unknown): string | null {
	if (!info || typeof info !== "object") return null;
	const urls = (info as { urls?: unknown }).urls;
	if (!Array.isArray(urls)) return null;
	return (
		urls.find(
			(value): value is string =>
				typeof value === "string" && /^https?:\/\//i.test(value),
		) ?? null
	);
}

type OpenCodeService = z.infer<typeof registeredServiceSchema>;

type DiscoverServiceOptions = {
	platform?: NodeJS.Platform;
	verifyWindowsAcl?: (filePath: string) => Promise<boolean>;
};

async function verifyWindowsServiceFileAcl(filePath: string): Promise<boolean> {
	const powershell = process.env.SystemRoot
		? join(
				process.env.SystemRoot,
				"System32",
				"WindowsPowerShell",
				"v1.0",
				"powershell.exe",
			)
		: "powershell.exe";
	// Check every Allow ACE against SIDs so localized Windows editions match
	// SYSTEM (S-1-5-18), Administrators (S-1-5-32-544), and the current user.
	const script = [
		"$ErrorActionPreference = 'Stop'",
		"$acl = Get-Acl -LiteralPath $env:LOOM_ACL_TARGET",
		"$me = [System.Security.Principal.WindowsIdentity]::GetCurrent().User.Value",
		"$allowed = @($me, 'S-1-5-18', 'S-1-5-32-544')",
		"foreach ($rule in $acl.Access) {",
		"  if ($rule.AccessControlType -ne [System.Security.AccessControl.AccessControlType]::Allow) { continue }",
		"  $sid = $rule.IdentityReference.Translate([System.Security.Principal.SecurityIdentifier]).Value",
		"  if ($allowed -notcontains $sid) { exit 1 }",
		"}",
		"exit 0",
	].join("; ");
	try {
		await execFile(
			powershell,
			["-NoProfile", "-NonInteractive", "-Command", script],
			{
				env: { ...process.env, LOOM_ACL_TARGET: filePath },
				timeout: 5_000,
				windowsHide: true,
			},
		);
		return true;
	} catch {
		return false;
	}
}

async function isPrivateServiceRegistration(
	registrationPath: string,
	options: DiscoverServiceOptions = {},
): Promise<boolean> {
	const permissions = await stat(registrationPath);
	if (!permissions.isFile()) return false;
	const platform = options.platform ?? process.platform;
	if (platform === "win32") {
		return options.verifyWindowsAcl
			? options.verifyWindowsAcl(registrationPath)
			: verifyWindowsServiceFileAcl(registrationPath);
	}
	return (permissions.mode & 0o077) === 0;
}

export async function discoverService(
	executable?: string | null,
	stateHome = process.env.XDG_STATE_HOME || join(homedir(), ".local", "state"),
	options: DiscoverServiceOptions = {},
): Promise<OpenCodeService | null> {
	const registrationPath = join(stateHome, "opencode", "service.json");
	try {
		if (await isPrivateServiceRegistration(registrationPath, options)) {
			const registration = registeredServiceSchema.safeParse(
				JSON.parse(await readFile(registrationPath, "utf8")),
			);
			if (registration.success) return registration.data;
		}
	} catch {}

	const command = executable ?? (await discoverExecutable());
	if (!command) return null;
	try {
		const result = await execFile(command, ["service", "status"], {
			env: process.env,
			timeout: 2_000,
			windowsHide: true,
		});
		const url = result.stdout
			.trim()
			.split(/\s+/)
			.find((value) => /^https?:\/\//i.test(value));
		return url ? { url: url.replace(/\/$/, "") } : null;
	} catch {
		return null;
	}
}
const sessionSchema = z.object({ id: z.string().min(1) });

function parseJson<T>(
	schema: z.ZodType<T>,
	value: unknown,
	operation: string,
): T {
	const result = schema.safeParse(value);
	if (!result.success) {
		throw new OpenCodeError(
			"INVALID_RESPONSE",
			`OpenCode returned an invalid ${operation} response`,
			{
				issues: result.error.issues.map((issue) => issue.message).join("; "),
			},
		);
	}
	return result.data;
}

async function resolveOpenCodeEndpoint(input: {
	discoverService: () => Promise<OpenCodeService | null>;
	fetcher: Fetcher;
}): Promise<{ baseUrl: string; servicePassword?: string } | null> {
	const service = await input.discoverService();
	if (service) {
		return {
			baseUrl: service.url.replace(/\/$/, ""),
			servicePassword: service.password,
		};
	}
	for (let port = 4096; port <= 4105; port += 1) {
		const candidate = openCodeBaseUrl(port);
		try {
			const response = await input.fetcher(`${candidate}/api/info`, {
				headers: authHeaders(),
				signal: AbortSignal.timeout(750),
			});
			if (!response.ok) continue;
			if (openCodeServerUrl(await response.json())) {
				return { baseUrl: candidate };
			}
		} catch {}
	}
	return null;
}

export function createProcessRunner(): ProcessRunner {
	return (command, args, options) =>
		spawn(command, [...args], {
			detached: false,
			env: options.env,
			stdio: "ignore",
			windowsHide: true,
		});
}

export async function discoverExecutable(
	env: NodeJS.ProcessEnv = process.env,
	fileAccess: (path: string) => Promise<void> = access,
): Promise<string | null> {
	const configured = env.OPENCODE_BIN?.trim();
	if (configured) {
		try {
			await fileAccess(configured);
			return configured;
		} catch {
			return null;
		}
	}
	const path = env.PATH?.split(delimiter) ?? [];
	for (const directory of path) {
		const candidate = join(
			directory,
			process.platform === "win32" ? "opencode.exe" : "opencode",
		);
		try {
			await fileAccess(candidate);
			return candidate;
		} catch {}
	}
	return null;
}

export class OpenCodeServerManager implements OpenCodeManager {
	private readonly executable: string | null;
	private baseUrl: string;
	private readonly healthTimeoutMs: number;
	private readonly pollIntervalMs: number;
	private readonly fetcher: Fetcher;
	private readonly processRunner: ProcessRunner;
	private readonly discoverer: () => Promise<string | null>;
	private readonly serviceDiscoverer: () => Promise<OpenCodeService | null>;
	private process: ProcessHandle | null = null;
	private baseUrlResolution: Promise<void> | null = null;
	private readonly discoverService: boolean;
	private servicePassword: string | undefined;

	constructor(
		options: {
			executable?: string | null;
			baseUrl?: string;
			healthTimeoutMs?: number;
			pollIntervalMs?: number;
			fetcher?: Fetcher;
			processRunner?: ProcessRunner;
			discoverer?: () => Promise<string | null>;
			stateHome?: string;
			discoverService?: () => Promise<OpenCodeService | null>;
		} = {},
	) {
		this.executable = options.executable ?? null;
		this.baseUrl = (options.baseUrl ?? openCodeBaseUrl()).replace(/\/$/, "");
		this.healthTimeoutMs = options.healthTimeoutMs ?? 30_000;
		this.pollIntervalMs = options.pollIntervalMs ?? 100;
		this.fetcher = options.fetcher ?? fetch;
		this.processRunner = options.processRunner ?? createProcessRunner();
		this.discoverer = options.discoverer ?? (() => discoverExecutable());
		this.serviceDiscoverer =
			options.discoverService ??
			(() => discoverService(this.executable, options.stateHome));
		this.discoverService =
			options.discoverService !== undefined ||
			options.stateHome !== undefined ||
			(options.baseUrl === undefined && options.fetcher === undefined);
	}

	async discover(): Promise<boolean> {
		return (this.executable ?? (await this.discoverer())) !== null;
	}

	private resetDiscovery(): void {
		if (!this.discoverService) return;
		this.baseUrlResolution = null;
		this.baseUrl = openCodeBaseUrl();
		this.servicePassword = undefined;
	}

	private resolveBaseUrl(): Promise<void> {
		if (this.baseUrlResolution) return this.baseUrlResolution;
		this.baseUrlResolution = (async () => {
			if (!this.discoverService || this.baseUrl !== openCodeBaseUrl()) return;
			const resolved = await resolveOpenCodeEndpoint({
				discoverService: this.serviceDiscoverer,
				fetcher: this.fetcher,
			});
			if (resolved) {
				this.baseUrl = resolved.baseUrl;
				this.servicePassword = resolved.servicePassword;
			}
		})();
		return this.baseUrlResolution;
	}

	async health(): Promise<boolean> {
		await this.resolveBaseUrl();
		const check = () =>
			this.fetcher(`${this.baseUrl}/api/info`, {
				headers: authHeaders(undefined, this.servicePassword),
				signal: AbortSignal.timeout(3_000),
			});
		try {
			let response = await check();
			if (response.status === 401 && this.discoverService) {
				const previousPassword = this.servicePassword;
				const previousBaseUrl = this.baseUrl;
				this.resetDiscovery();
				await this.resolveBaseUrl();
				if (
					this.servicePassword !== previousPassword ||
					this.baseUrl !== previousBaseUrl
				) {
					response = await check();
				}
			}
			// A 401 means an OpenCode server is answering but demands auth.
			// Alive: spawning more servers or waiting for "healthy" can never fix
			// auth, so callers must stop reviving and surface the error instead.
			if (response.status === 401) return true;
			if (!response.ok) return false;
			const info = await response.json();
			return openCodeServerUrl(info) !== null;
		} catch {
			this.resetDiscovery();
			return false;
		}
	}

	async start(): Promise<void> {
		if (await this.health()) return;
		const executable = this.executable ?? (await this.discoverer());
		if (!executable) {
			throw new OpenCodeError(
				"NOT_INSTALLED",
				"OpenCode executable was not found",
				{
					action: "Install OpenCode or set OPENCODE_BIN to its executable path",
				},
			);
		}
		try {
			this.process = this.processRunner(
				executable,
				["serve", "--hostname", "127.0.0.1", "--port", "4096"],
				{
					env: process.env,
				},
			);
		} catch (error) {
			throw new OpenCodeError(
				"START_FAILED",
				"Unable to start OpenCode server",
				{
					reason: error instanceof Error ? error.message : String(error),
				},
			);
		}
		const deadline = Date.now() + this.healthTimeoutMs;
		while (Date.now() < deadline) {
			if (await this.health()) return;
			await new Promise((resolve) => setTimeout(resolve, this.pollIntervalMs));
		}
		await this.stop();
		throw new OpenCodeError(
			"HEALTH_TIMEOUT",
			"OpenCode server did not become healthy before timeout",
			{
				action: "Check OpenCode installation and server logs",
			},
		);
	}

	async stop(): Promise<void> {
		const processHandle = this.process;
		this.process = null;
		if (!processHandle) return;
		if (!processHandle.kill("SIGTERM")) {
			throw new OpenCodeError("STOP_FAILED", "Unable to stop OpenCode server");
		}
	}
}

export class OpenCodeHttpRuntime implements AgentRuntime {
	private baseUrl: string;
	private readonly fetcher: Fetcher;
	private readonly ensureServer?: () => Promise<void>;
	private readonly discoverService: boolean;
	private readonly serviceDiscoverer: () => Promise<OpenCodeService | null>;
	private servicePassword: string | undefined;
	private baseUrlResolution: Promise<void> | null = null;
	private readonly directories = new Map<string, string>();
	private readonly cancelled = new Set<string>();
	private readonly lastErrors = new Map<string, string>();
	private readonly idleSince = new Map<string, number>();
	private readonly idleTimeoutMs: number;
	private lastServerEnsureAt = 0;
	/**
	 * Set once a legacy-route fallback is discovered (404/400 from the modern
	 * endpoints); the gateway then keeps serving pre-2.2 endpoints only.
	 */
	private legacyGateway = false;
	/** Whether the gateway version has been probed via /session/active. */
	private legacyGatewayProbed = false;
	/** Fires per gateway activity event so the daemon can stream updates to
	 * the UI immediately instead of relying on snapshot polling. */
	private readonly onSessionActivity?: (sessionId: string) => void;
	private eventStreamStarted = false;
	private eventStreamBackoffMs = 1_000;
	private eventStreamController: AbortController | undefined;

	constructor(
		options: {
			baseUrl?: string;
			fetcher?: Fetcher;
			idleTimeoutMs?: number;
			stateHome?: string;
			discoverService?: () => Promise<OpenCodeService | null>;
			/**
			 * Bring the OpenCode server back when the HTTP gateway becomes
			 * unreachable (for example after a crash). Called at most once per
			 * failure burst; requests are retried once afterwards.
			 */
			ensureServer?: () => Promise<void>;
			/** Called with the gateway session id on every activity event. */
			onSessionActivity?: (sessionId: string) => void;
		} = {},
	) {
		this.baseUrl = (options.baseUrl ?? openCodeBaseUrl()).replace(/\/$/, "");
		this.fetcher = options.fetcher ?? fetch;
		this.ensureServer = options.ensureServer;
		this.onSessionActivity = options.onSessionActivity;
		this.serviceDiscoverer =
			options.discoverService ??
			(() => discoverService(null, options.stateHome));
		this.discoverService =
			options.discoverService !== undefined ||
			options.stateHome !== undefined ||
			(options.baseUrl === undefined && options.fetcher === undefined);
		this.idleTimeoutMs = options.idleTimeoutMs ?? 15_000;
		if (this.onSessionActivity) this.ensureEventStream();
	}

	private resetDiscovery(): void {
		if (!this.discoverService) return;
		this.baseUrlResolution = null;
		this.baseUrl = openCodeBaseUrl();
		this.servicePassword = undefined;
	}

	private resolveBaseUrl(): Promise<void> {
		if (this.baseUrlResolution) return this.baseUrlResolution;
		this.baseUrlResolution = (async () => {
			if (!this.discoverService || this.baseUrl !== openCodeBaseUrl()) return;
			const resolved = await resolveOpenCodeEndpoint({
				discoverService: this.serviceDiscoverer,
				fetcher: this.fetcher,
			});
			if (resolved) {
				this.baseUrl = resolved.baseUrl;
				this.servicePassword = resolved.servicePassword;
			}
		})();
		return this.baseUrlResolution;
	}

	private ensureEventStream(): void {
		if (this.eventStreamStarted || !this.onSessionActivity) return;
		this.eventStreamStarted = true;
		void this.streamGatewayEvents();
	}

	/**
	 * Subscribe to the gateway's event stream (`/api/event` SSE). Every
	 * `session.*`/`message.*` event carries the session id, which the daemon
	 * forwards as a chat update so the UI streams without polling. The loop
	 * reconnects with backoff if the server restarts; failures stay silent so
	 * a down gateway never spams the log here.
	 */
	/** Stop the gateway event stream (used on runtime shutdown/tests). */
	stopEventStream(): void {
		this.eventStreamController?.abort();
	}

	private async streamGatewayEvents(): Promise<void> {
		const controller = new AbortController();
		this.eventStreamController = controller;
		for (;;) {
			try {
				await this.resolveBaseUrl();
				const headers = authHeaders(undefined, this.servicePassword);
				headers.set("accept", "text/event-stream");
				const response = await this.fetcher(`${this.baseUrl}/api/event`, {
					headers,
					signal: controller.signal,
				});
				if (!response.ok || !response.body) {
					if (response.status === 401) this.resetDiscovery();
					throw new Error(`event stream: HTTP ${response.status}`);
				}
				this.eventStreamBackoffMs = 1_000;
				const reader = response.body.getReader();
				const decoder = new TextDecoder();
				let buffer = "";
				for (;;) {
					const { done, value } = await reader.read();
					if (done) break;
					buffer += decoder.decode(value, { stream: true });
					for (let boundary = buffer.indexOf("\n\n"); boundary !== -1; ) {
						this.dispatchGatewayEvent(buffer.slice(0, boundary));
						buffer = buffer.slice(boundary + 2);
						boundary = buffer.indexOf("\n\n");
					}
				}
			} catch {
				if (controller.signal.aborted) return;
				this.resetDiscovery();
			}
			await new Promise((resolve) =>
				setTimeout(resolve, this.eventStreamBackoffMs),
			);
			if (controller.signal.aborted) return;
			this.eventStreamBackoffMs = Math.min(
				this.eventStreamBackoffMs * 2,
				10_000,
			);
		}
	}

	private dispatchGatewayEvent(rawEvent: string): void {
		const dataLines = rawEvent
			.split("\n")
			.filter((line) => line.startsWith("data:"))
			.map((line) => line.slice("data:".length).trim());
		if (!dataLines.length || !this.onSessionActivity) return;
		let payload: { type?: unknown; data?: { sessionID?: unknown } };
		try {
			payload = JSON.parse(dataLines.join("\n"));
		} catch {
			return;
		}
		const type = typeof payload.type === "string" ? payload.type : "";
		if (!type.startsWith("session.") && !type.startsWith("message.")) return;
		const sessionId = payload.data?.sessionID;
		if (typeof sessionId === "string" && sessionId) {
			try {
				this.onSessionActivity(sessionId);
			} catch {}
		}
	}

	private describeFetchFailure(error: unknown, timeoutMs: number): string {
		if (!(error instanceof Error)) return String(error);
		const cause =
			error instanceof Error && "cause" in error && error.cause instanceof Error
				? error.cause
				: error;
		const text = `${error.message} ${cause.message ?? ""}`;
		if (
			error.name === "TimeoutError" ||
			/aborted due to timeout|timed?\s*out/i.test(text)
		)
			return `OpenCode did not answer within ${timeoutMs}ms`;
		return error.message;
	}

	private isServerUnreachable(error: unknown): boolean {
		if (!(error instanceof Error)) return false;
		const cause =
			"cause" in error && error.cause instanceof Error ? error.cause : error;
		const text = `${error.message} ${(cause as Error).message ?? ""}`;
		// Timeout aborts mean the server answered slowly; restarting it would
		// duplicate side effects such as a queued prompt.
		if (error.name === "TimeoutError") return false;
		return /fetch failed|unable to connect|failed to connect|connection (refused|reset|closed)|econnrefused|econnreset|enotfound|ehostunreach|enetunreach|epipe|socket hang ?up|network error|server terminated/i.test(
			text,
		);
	}

	/**
	 * Classifies the gateway exactly once: legacy gateways (pre-2.2) have no
	 * `/session/active`, so any 404/400 on it means "old gateway". A modern
	 * gateway answers 404/400 for other reasons too — e.g. an unknown model on
	 * `/model` — and must never be demoted to the legacy vocabulary.
	 */
	public async isLegacyGateway(): Promise<boolean> {
		if (this.legacyGateway) return true;
		if (this.legacyGatewayProbed) return false;
		try {
			await this.request("/session/active");
			this.legacyGatewayProbed = true;
			return false;
		} catch (error) {
			if (!missingOpenCodeEndpoint(error)) throw error;
			this.legacyGateway = true;
			this.legacyGatewayProbed = true;
			return true;
		}
	}

	async request<T = unknown>(
		path: string,
		init: RequestInit = {},
		directory?: string,
		requestOptions?: { timeoutMs?: number; includeCursor?: boolean },
	): Promise<T> {
		const apiPath = path.startsWith("/api/") ? path : `/api${path}`;
		const sessionId = apiPath.match(/^\/api\/session\/([^/?]+)/)?.[1];
		// OpenCode 2.2 deleted the per-session status map in favor of a sparse
		// active-run snapshot. Rewrite the legacy path into `active` and map the
		// vocabulary back so every `/session/status` caller keeps working;
		// older gateways (which answer 404/400) keep the legacy endpoint.
		if (!this.legacyGateway && apiPath.endsWith("/session/status")) {
			if (await this.isLegacyGateway()) {
				// Legacy caller paths continue below untouched.
			} else {
				// Keep the context-free probe as the only gateway classifier. A
				// session-scoped /active failure may be about that session or its
				// directory and must not flip the gateway-wide API vocabulary.
				return await this.request<T>("/session/active", init, directory, {
					timeoutMs: requestOptions?.timeoutMs,
				}).then((statuses) => withStatusVocabulary<T>(statuses));
			}
		}
		const cwd =
			directory ??
			(sessionId
				? this.directories.get(decodeURIComponent(sessionId))
				: undefined);
		const timeoutMs = requestOptions?.timeoutMs ?? 5_000;
		let response: Response;
		// Service-discovery resolves the gateway URL and its password lazily on
		// the first call; build the headers inside `send` so every attempt
		// carries credentials even when discovery filled them in just now.
		const send = () => {
			const headers = authHeaders(init.headers, this.servicePassword);
			if (cwd) headers.set("x-opencode-directory", encodeURIComponent(cwd));
			if (init.body) headers.set("content-type", "application/json");
			return this.fetcher(`${this.baseUrl}${apiPath}`, {
				...init,
				headers,
				// Never let an unavailable OpenCode process block the Loom UI. Long
				// running agent work is asynchronous; HTTP control calls should fail
				// quickly and let the client remain usable.
				signal: init.signal ?? AbortSignal.timeout(timeoutMs),
			});
		};
		try {
			await this.resolveBaseUrl();
			response = await send();
		} catch (error) {
			if (this.isServerUnreachable(error)) this.resetDiscovery();
			if (
				this.isServerUnreachable(error) &&
				this.ensureServer &&
				Date.now() - this.lastServerEnsureAt > 1_500
			) {
				this.lastServerEnsureAt = Date.now();
				try {
					await this.ensureServer();
					await this.resolveBaseUrl();
					response = await send();
				} catch (retryError) {
					throw new OpenCodeError(
						"HTTP_ERROR",
						"Unable to reach OpenCode server",
						{
							reason: this.describeFetchFailure(retryError, timeoutMs),
						},
					);
				}
			} else {
				throw new OpenCodeError(
					"HTTP_ERROR",
					"Unable to reach OpenCode server",
					{
						reason: this.describeFetchFailure(error, timeoutMs),
					},
				);
			}
		}
		if (response.status === 401 && this.discoverService) {
			const previousPassword = this.servicePassword;
			const previousBaseUrl = this.baseUrl;
			this.resetDiscovery();
			await this.resolveBaseUrl();
			if (
				this.servicePassword !== previousPassword ||
				this.baseUrl !== previousBaseUrl
			) {
				try {
					response = await send();
				} catch (error) {
					throw new OpenCodeError(
						"HTTP_ERROR",
						"Unable to reach OpenCode server",
						{
							reason: this.describeFetchFailure(error, timeoutMs),
						},
					);
				}
			}
		}
		if (!response.ok) {
			const responseBody = await response.text().catch(() => "");
			const detail = openCodeResponseErrorDetail(responseBody);
			if (
				(response.status === 404 || response.status === 400) &&
				(apiPath === "/api/permission" || apiPath === "/api/question")
			) {
				// OpenCode 2.2 removed the flat permission/question endpoints and
				// Loom has no counterpart wired up yet; degrade to "nothing
				// pending" so chat reads keep working instead of failing.
				return [] as T;
			}
			throw new OpenCodeError(
				"HTTP_ERROR",
				[
					`OpenCode request failed with HTTP ${response.status} (${init.method ?? "GET"} ${apiPath})`,
					detail,
				]
					.filter(Boolean)
					.join(": "),
				{
					status: String(response.status),
					path: apiPath,
					...(detail ? { response: detail } : {}),
				},
			);
		}
		if (response.status === 204) return undefined as T;
		const payload: unknown = await response.json();
		// Paginated callers need the `{ data, cursor }` envelope intact; the
		// default unwrap drops the cursor and with it every older page.
		if (requestOptions?.includeCursor) {
			const envelope =
				payload !== null &&
				typeof payload === "object" &&
				!Array.isArray(payload)
					? (payload as { data?: unknown; cursor?: unknown })
					: undefined;
			return {
				data: withMessageShim<unknown>(envelope ? envelope.data : payload),
				cursor: envelope?.cursor,
			} as T;
		}
		const rawBody = unwrapOpenCodeEnvelope<T>(payload);
		const body = withDirectoryAlias<T>(rawBody);
		// Sessions created through the generic request helper (chat creation)
		// skip createSession, so seed the directory map here: later
		// session-scoped calls fall back to it for their x-opencode-directory
		// header instead of the gateway process cwd.
		if (
			cwd &&
			/^\/api\/session\/?$/.test(apiPath) &&
			body &&
			typeof body === "object" &&
			"id" in body &&
			typeof (body as { id?: unknown }).id === "string"
		)
			this.directories.set((body as { id: string }).id, cwd);
		return /^\/api\/session\/[^/?#]+\/message$/.test(apiPath)
			? withMessageShim<T>(body)
			: body;
	}

	async createSession(input: {
		cwd: string;
		title: string;
		readOnly?: boolean;
	}): Promise<{ id: string }> {
		const response = await this.request("/session", {
			method: "POST",
			headers: {
				"content-type": "application/json",
				"x-opencode-directory": encodeURIComponent(input.cwd),
			},
			body: JSON.stringify({
				title: input.title,
				// OpenCode 2.2 stores the session's run directory from this body
				// field; the x-opencode-directory header alone is ignored on
				// creation and the session would land in the gateway process cwd.
				location: { directory: input.cwd },
				// A read-only session must stop the agent from mutating the repo, but
				// it cannot deny every permission: OpenCode's free-tier provider
				// requires `bash` to stay available, and a blanket `{permission:"*"}`
				// deny makes the gateway reject the run with
				// "OpenCode's free tier can only be used from within OpenCode".
				// Denying just `edit` keeps the canvas/planner read-only while
				// leaving free-tier models usable.
				...(input.readOnly
					? {
							permission: [
								{ permission: "edit", pattern: "*", action: "deny" },
							],
						}
					: {}),
			}),
		});
		const session = parseJson(sessionSchema, response, "session");
		this.directories.set(session.id, input.cwd);
		return session;
	}

	async prompt(input: {
		sessionId: string;
		prompt: string;
		system?: string;
		model?: AgentModel;
		images?: Array<{ mime: string; data: string }>;
		files?: Array<{ uri: string; name?: string; mime?: string }>;
		agents?: Array<{ name: string }>;
		variant?: string;
	}): Promise<void> {
		this.cancelled.delete(input.sessionId);
		// Catalog ids for this adapter's own models arrive already prefixed with
		// the gateway's upstream provider (e.g. `opencode/glm-5.3-flash-free`).
		// Passing that string as `modelID` makes the gateway fail the run with
		// ProviderModelNotFoundError before any assistant message exists, which
		// then reports as "stopped reporting status". Match the chat handler and
		// re-split a prefixed modelID into its provider and model parts.
		const model = input.model
			? input.model.providerID.toLowerCase() === "opencode" &&
				input.model.modelID.includes("/")
				? (() => {
						const separator = input.model!.modelID.indexOf("/");
						return {
							providerID: input.model!.modelID.slice(0, separator),
							modelID: input.model!.modelID.slice(separator + 1),
						};
					})()
				: input.model
			: undefined;
		if (!(await this.isLegacyGateway())) {
			// OpenCode 2.2 split model selection out of the prompt payload and
			// dropped synchronous prompt submission (`prompt_async`).
			if (model) {
				// A modern gateway rejects unknown models with 404/400. That is a
				// model problem, not a gateway-version signal, so it rejects the
				// turn cleanly instead of demoting every route to legacy.
				// Model selection failures (including 400/404 for removed models)
				// are real run errors. Never silently submit with a different
				// configured default: the user must see the gateway's explanation.
				await this.request(
					`/session/${encodeURIComponent(input.sessionId)}/model`,
					{
						method: "POST",
						headers: { "content-type": "application/json" },
						body: JSON.stringify({
							model: {
								providerID: model.providerID,
								id: model.modelID,
								...(input.variant ? { variant: input.variant } : {}),
							},
						}),
					},
				);
			}
			// The prompt payload no longer carries `system`/`parts`; the system
			// instruction rides in `text` and attachments move into `files`.
			const text = input.system
				? `${input.system}\n\n${input.prompt}`
				: input.prompt;
			await this.request(
				`/session/${encodeURIComponent(input.sessionId)}/prompt`,
				{
					method: "POST",
					headers: { "content-type": "application/json" },
					body: JSON.stringify({
						text,
						// 2.2 prompt files are `{uri, name, mime}` at the top level;
						// an old `source`-nested shape is rejected with
						// `Missing key at ["files"][0]["uri"]`.
						...(input.files?.length || input.images?.length
							? {
									files: [
										...(input.files ?? []).map(({ uri, name, mime }) => ({
											uri,
											...(name ? { name } : {}),
											mime: mime ?? "application/octet-stream",
										})),
										...(input.images ?? []).map((image) => ({
											uri: `data:${image.mime};base64,${image.data}`,
											mime: image.mime,
										})),
									],
								}
							: {}),
						...(input.agents?.length ? { agents: input.agents } : {}),
					}),
				},
			);
			return;
		}
		await this.request(
			`/session/${encodeURIComponent(input.sessionId)}/prompt_async`,
			{
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					...(input.system ? { system: input.system } : {}),
					...(model
						? {
								model: {
									providerID: model.providerID,
									modelID: model.modelID,
									...(input.variant ? { variant: input.variant } : {}),
								},
							}
						: {}),
					parts: [
						{ type: "text", text: input.prompt },
						...(input.images ?? []).map((image) => ({
							type: "file",
							mime: image.mime,
							url: `data:${image.mime};base64,${image.data}`,
						})),
					],
				}),
			},
		);
	}

	async status(sessionId: string): Promise<AgentRunStatus> {
		if (this.cancelled.has(sessionId)) return "cancelled";
		const directory = this.directories.get(sessionId);
		const statuses = await this.request<Record<string, GatewaySessionStatus>>(
			"/session/status",
			{},
			directory,
		);
		const gatewayStatus = statuses[sessionId];
		const entry = gatewayStatus?.type;
		const retryError = gatewayStatus ? retryFailure(gatewayStatus) : null;
		if (retryError) {
			this.lastErrors.set(sessionId, retryError);
			this.idleSince.delete(sessionId);
			return "failed";
		}
		if (entry === "busy" || entry === "retry") {
			this.idleSince.delete(sessionId);
			return "running";
		}
		const messages = await this.request<
			Array<{
				info: {
					role: string;
					error?: { name?: string; data?: { message?: string } };
					time: { created?: number; completed?: number };
				};
			}>
		>(`/session/${encodeURIComponent(sessionId)}/message`);
		// 2.2 streams the message list newest-first; never trust array order.
		const last = messages
			.filter((message) => message.info.role === "assistant")
			.sort((a, b) => (a.info.time.created ?? 0) - (b.info.time.created ?? 0))
			.at(-1)?.info;
		if (last?.error) {
			const detail = last.error.data?.message || last.error.name || "";
			this.lastErrors.set(sessionId, detail || "the agent reported an error");
			this.idleSince.delete(sessionId);
			return "failed";
		}
		if (last?.role === "assistant" && last.time.completed) {
			this.idleSince.delete(sessionId);
			this.lastErrors.delete(sessionId);
			return "completed";
		}
		// An absent status entry is not a sign of progress: the server may have
		// restarted, dropped the session, or the prompt failed before any
		// assistant response. Waiting forever here is what previously left task
		// runs stuck as "running" with no provider output.
		if (!entry || entry === "idle") {
			const now = Date.now();
			const since = this.idleSince.get(sessionId) ?? now;
			this.idleSince.set(sessionId, since);
			if (now - since >= this.idleTimeoutMs) {
				this.lastErrors.set(
					sessionId,
					entry
						? "OpenCode became idle without an assistant response. Check that the selected provider and model are available in OpenCode, then retry the task."
						: "OpenCode stopped reporting status for this session without an assistant response. Check that the selected provider and model are available in OpenCode, then retry the task.",
				);
				return "failed";
			}
		}
		this.lastErrors.delete(sessionId);
		return "running";
	}

	/**
	 * The real reason the last run failed, captured while polling status. Loom
	 * shows this instead of guessing at a credential problem.
	 */
	async lastError(sessionId: string): Promise<string | null> {
		return this.lastErrors.get(sessionId) ?? null;
	}

	async wait(
		sessionId: string,
		options: {
			timeoutMs?: number;
			pollIntervalMs?: number;
			onStatus?: (status: AgentRunStatus) => void | Promise<void>;
		} = {},
	): Promise<
		Exclude<AgentRunStatus, "queued" | "running" | "waiting_permission">
	> {
		const timeoutMs = options.timeoutMs ?? 300_000;
		const pollIntervalMs = options.pollIntervalMs ?? 250;
		const deadline = Date.now() + timeoutMs;
		while (Date.now() <= deadline) {
			const status = await this.status(sessionId);
			await options.onStatus?.(status);
			if (
				status === "completed" ||
				status === "failed" ||
				status === "cancelled" ||
				status === "interrupted"
			)
				return status;
			await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
		}
		throw new OpenCodeError(
			"HEALTH_TIMEOUT",
			"OpenCode agent did not finish before timeout",
		);
	}

	async abort(sessionId: string): Promise<void> {
		// OpenCode 2.2 renamed aborts to `/interrupt`; keep the legacy
		// endpoint for older gateways.
		if (!(await this.isLegacyGateway())) {
			try {
				await this.request(
					`/session/${encodeURIComponent(sessionId)}/interrupt`,
					{ method: "POST" },
				);
				this.cancelled.add(sessionId);
				return;
			} catch (error) {
				// A 404/400 on a session interrupt may indicate the session is inactive
				// or that the gateway is pre-2.2. Fall back to /abort for compatibility,
				// but never demote this.legacyGateway = true on a session-scoped failure.
				if (!missingOpenCodeEndpoint(error)) throw error;
			}
		}
		try {
			await this.request(`/session/${encodeURIComponent(sessionId)}/abort`, {
				method: "POST",
			});
			this.cancelled.add(sessionId);
		} catch (error) {
			if (!missingOpenCodeEndpoint(error)) throw error;
		}
	}

	async deleteSession(sessionId: string): Promise<void> {
		await this.request(`/session/${encodeURIComponent(sessionId)}`, {
			method: "DELETE",
		});
		this.directories.delete(sessionId);
		this.cancelled.delete(sessionId);
		this.lastErrors.delete(sessionId);
		this.idleSince.delete(sessionId);
	}

	async readOutput(sessionId: string): Promise<RuntimeOutput | null> {
		const messages = await this.request<
			Array<{
				info: {
					id?: string;
					role: string;
					tokens?: {
						total?: number;
						input?: number;
						output?: number;
						reasoning?: number;
						cache?: { read?: number; write?: number };
					};
					cost?: number;
				};
				parts: Array<{
					id?: string;
					type: string;
					text?: string;
					tool?: string;
					state?: {
						status?: string;
						input?: Record<string, unknown>;
						output?: string;
						error?: string | { message?: string };
					};
				}>;
			}>
		>(`/session/${encodeURIComponent(sessionId)}/message`);
		const parts: RuntimeOutput["parts"] = [];
		const activities: RuntimeOutput["activities"] = [];
		const texts: string[] = [];
		let tokens: RuntimeOutput["tokens"];
		let cost: number | undefined;
		for (const message of messages) {
			if (message.info.role !== "assistant") continue;
			if (message.info.tokens && typeof message.info.tokens === "object")
				tokens ??= message.info.tokens;
			if (typeof message.info.cost === "number") cost ??= message.info.cost;
			for (const [index, part] of message.parts.entries()) {
				const id = part.id ?? `${message.info.id ?? "msg"}-${index}`;
				if (part.type === "text" && part.text?.trim()) {
					texts.push(part.text);
					parts.push({ type: "text", id, text: part.text });
					continue;
				}
				if (part.type !== "tool") continue;
				// Trace + chat surfaces need every tool call the agent made,
				// including the one that failed or was permission-denied.
				const rawStatus = part.state?.status;
				const error =
					typeof part.state?.error === "string"
						? part.state.error
						: (part.state?.error?.message ?? undefined);
				activities.push({
					id,
					tool: part.tool ?? "tool",
					status:
						rawStatus === "running" || rawStatus === "pending"
							? "running"
							: rawStatus === "error"
								? "error"
								: "completed",
					...(part.state?.input ? { input: part.state.input } : {}),
					...(typeof part.state?.output === "string"
						? { output: part.state.output }
						: {}),
					...(error ? { error } : {}),
				});
				parts.push({ type: "activity", id });
			}
		}
		return {
			output: texts.join("\n\n"),
			...(tokens ? { tokens } : {}),
			...(cost !== undefined ? { cost } : {}),
			...(parts.length ? { parts } : {}),
			...(activities.length ? { activities } : {}),
		};
	}

	async getDiff(sessionId: string): Promise<unknown> {
		return this.request(`/session/${encodeURIComponent(sessionId)}/diff`, {
			method: "GET",
		});
	}

	/**
	 * Read a whole session timeline. The gateway defaults to the newest 50 rows
	 * (service rows like `idle` included), so a single read loses older turns;
	 * walk `cursor.next` from the oldest row and de-duplicate by id in case the
	 * session changes between pages.
	 */
	async listMessages(
		sessionId: string,
		directory?: string,
	): Promise<unknown[]> {
		const messages: unknown[] = [];
		const seen = new Set<string>();
		let cursor: string | undefined;
		for (let page = 0; page < SESSION_MESSAGES_MAX_PAGES; page += 1) {
			const query = new URLSearchParams({
				limit: String(SESSION_MESSAGES_PAGE_SIZE),
			});
			// The gateway rejects `order` alongside a cursor; the cursor carries it.
			if (cursor) query.set("cursor", cursor);
			else query.set("order", "asc");
			const result = await this.request<
				{ data?: unknown[]; cursor?: { next?: string } } | unknown[]
			>(
				`/session/${encodeURIComponent(sessionId)}/message?${query.toString()}`,
				{},
				directory,
				{ includeCursor: true, timeoutMs: 15_000 },
			);
			const items = Array.isArray(result) ? result : (result.data ?? []);
			for (const item of items) {
				const id = (item as { info?: { id?: unknown } } | null)?.info?.id;
				if (typeof id === "string") {
					if (seen.has(id)) continue;
					seen.add(id);
				}
				messages.push(item);
			}
			// Legacy gateways answer with a bare array and paginated ones always
			// echo a cursor, so a short page is the reliable end-of-timeline cue.
			if (!Array.isArray(result) && items.length < SESSION_MESSAGES_PAGE_SIZE)
				break;
			const next = Array.isArray(result) ? undefined : result.cursor?.next;
			if (!next || next === cursor) break;
			cursor = next;
		}
		return messages;
	}
}

function openCodeResponseErrorDetail(body: string): string {
	// Preserve the gateway response verbatim. The chat UI is the user's
	// debugging surface; extracting selected fields, redacting, or truncating
	// this payload can hide the actual cause of a failed OpenCode request.
	return body;
}

export class MockAgentRuntime implements AgentRuntime {
	readonly sessions = new Map<
		string,
		{
			cwd: string;
			title: string;
			prompts: string[];
			aborted: boolean;
			status: AgentRunStatus;
			output: string;
		}
	>();
	private nextId = 0;

	async createSession(input: {
		cwd: string;
		title: string;
		readOnly?: boolean;
	}): Promise<{ id: string }> {
		const id = `mock-session-${++this.nextId}`;
		this.sessions.set(id, {
			...input,
			prompts: [],
			aborted: false,
			status: "queued",
			output: "",
		});
		return { id };
	}

	async prompt(input: {
		sessionId: string;
		prompt: string;
		images?: Array<{ mime: string; data: string }>;
	}): Promise<void> {
		const session = this.sessions.get(input.sessionId);
		if (!session)
			throw new OpenCodeError("HTTP_ERROR", "Mock session was not found");
		session.prompts.push(input.prompt);
		session.output = input.prompt;
		session.status = "completed";
	}

	async readOutput(sessionId: string): Promise<RuntimeOutput | null> {
		const session = this.sessions.get(sessionId);
		if (!session)
			throw new OpenCodeError("HTTP_ERROR", "Mock session was not found");
		return { output: session.output };
	}

	async status(sessionId: string): Promise<AgentRunStatus> {
		const session = this.sessions.get(sessionId);
		if (!session)
			throw new OpenCodeError("HTTP_ERROR", "Mock session was not found");
		return session.status;
	}

	async wait(
		sessionId: string,
	): Promise<
		Exclude<AgentRunStatus, "queued" | "running" | "waiting_permission">
	> {
		const status = await this.status(sessionId);
		if (
			status === "completed" ||
			status === "failed" ||
			status === "cancelled" ||
			status === "interrupted"
		)
			return status;
		throw new OpenCodeError("HEALTH_TIMEOUT", "Mock agent did not finish");
	}

	async abort(sessionId: string): Promise<void> {
		const session = this.sessions.get(sessionId);
		if (!session)
			throw new OpenCodeError("HTTP_ERROR", "Mock session was not found");
		session.aborted = true;
		session.status = "cancelled";
	}

	async getDiff(sessionId: string): Promise<unknown> {
		if (!this.sessions.has(sessionId))
			throw new OpenCodeError("HTTP_ERROR", "Mock session was not found");
		return [];
	}
}

export const opencodeHealthSchema = healthSchema;
export const opencodeSessionSchema = sessionSchema;
