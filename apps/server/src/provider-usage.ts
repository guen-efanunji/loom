export type ProviderUsage = {
	provider: string;
	windows: Array<{
		label: string;
		remainingPercent: number;
		resetsAt: number | null;
	}>;
	message?: string;
};

type RateWindow = {
	usedPercent?: number;
	windowDurationMins?: number | null;
	resetsAt?: number | null;
};
type Snapshot = { primary?: RateWindow | null; secondary?: RateWindow | null };

export async function readCodexUsage(): Promise<ProviderUsage> {
	const child = Bun.spawn(["codex", "app-server", "--listen", "stdio://"], {
		stdin: "pipe",
		stdout: "pipe",
		stderr: "ignore",
	});
	const writer = child.stdin;
	const reader = child.stdout.getReader();
	const decoder = new TextDecoder();
	let pending = "";
	const timeout = setTimeout(() => child.kill(), 8000);
	try {
		writer.write(
			JSON.stringify({
				jsonrpc: "2.0",
				id: 1,
				method: "initialize",
				params: {
					clientInfo: { name: "loom", version: "0.5.7" },
					capabilities: {},
				},
			}) + "\n",
		);
		let initialized = false;
		while (true) {
			const chunk = await reader.read();
			if (chunk.done)
				throw new Error("Codex app-server stopped before returning usage");
			pending += decoder.decode(chunk.value, { stream: true });
			let newline: number;
			while ((newline = pending.indexOf("\n")) >= 0) {
				const line = pending.slice(0, newline).trim();
				pending = pending.slice(newline + 1);
				if (!line) continue;
				const response = JSON.parse(line) as {
					id?: number;
					result?: { rateLimits?: Snapshot };
					error?: { message?: string };
				};
				if (response.id === 1 && !initialized) {
					if (response.error)
						throw new Error(
							response.error.message ?? "Codex initialization failed",
						);
					initialized = true;
					writer.write(
						JSON.stringify({ jsonrpc: "2.0", method: "initialized" }) + "\n",
					);
					writer.write(
						JSON.stringify({
							jsonrpc: "2.0",
							id: 2,
							method: "account/rateLimits/read",
							params: { excludeResetCreditDetails: true },
						}) + "\n",
					);
				} else if (response.id === 2) {
					if (response.error)
						throw new Error(
							response.error.message ?? "Codex usage unavailable",
						);
					const limits = response.result?.rateLimits;
					const windows = [limits?.primary, limits?.secondary]
						.filter((window): window is RateWindow => !!window)
						.map((window) => ({
							label:
								window.windowDurationMins && window.windowDurationMins >= 10080
									? "Weekly limit"
									: window.windowDurationMins
										? `${Math.round(window.windowDurationMins / 60)} hour limit`
										: "Usage limit",
							remainingPercent: Math.max(
								0,
								Math.min(100, 100 - (window.usedPercent ?? 0)),
							),
							resetsAt: window.resetsAt ?? null,
						}));
					return {
						provider: "codex",
						windows,
						...(!windows.length
							? { message: "Codex did not return quota windows" }
							: {}),
					};
				}
			}
		}
	} finally {
		clearTimeout(timeout);
		child.kill();
	}
}
