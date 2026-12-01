import { describe, expect, test } from "bun:test";

import { OpenCodeHttpRuntime } from "@loom/opencode";
import { OpenCodeProviderAdapter } from "../src/adapters/opencode";

describe("OpenCode provider adapter", () => {
	test("maps the current model API catalog to Loom models", async () => {
		const runtime = new OpenCodeHttpRuntime({
			baseUrl: "http://127.0.0.1:49374",
			fetcher: async (input) => {
				expect(String(input)).toBe("http://127.0.0.1:49374/api/model");
				return Response.json([
					{
						id: "glm-5.3-flash-free",
						modelID: "glm-5.3-flash-free",
						providerID: "opencode",
						name: "GLM 5.3 Flash Free",
						capabilities: { tools: true },
						limit: { context: 32_000, output: 4_000 },
					},
				]);
			},
		});
		const adapter = new OpenCodeProviderAdapter({
			manager: {
				discover: async () => true,
				start: async () => {},
				health: async () => true,
				stop: async () => {},
			},
			runtime,
		});

		await expect(adapter.listModels()).resolves.toMatchObject([
			{
				providerId: "opencode",
				connectionId: "opencode:local",
				name: "GLM 5.3 Flash Free",
				metadata: {
					modelId: "opencode/glm-5.3-flash-free",
					upstreamProviderId: "opencode",
				},
				contextWindow: 32_000,
				outputLimit: 4_000,
				isAvailable: true,
			},
		]);
	});

	test("unwraps the 2.2+ data envelope when listing models", async () => {
		const runtime = new OpenCodeHttpRuntime({
			baseUrl: "http://127.0.0.1:49374",
			fetcher: async () =>
				Response.json({
					location: { directory: "/tmp" },
					data: [
						{
							id: "glm-5.3-flash-free",
							modelID: "glm-5.3-flash-free",
							providerID: "opencode",
							name: "GLM 5.3 Flash Free",
							capabilities: { tools: true },
							limit: { context: 32_000, output: 4_000 },
						},
					],
				}),
		});
		const adapter = new OpenCodeProviderAdapter({
			manager: {
				discover: async () => true,
				start: async () => {},
				health: async () => true,
				stop: async () => {},
			},
			runtime,
		});

		const models = await adapter.listModels();
		expect(models).toHaveLength(1);
		expect(models[0]).toMatchObject({
			providerId: "opencode",
			name: "GLM 5.3 Flash Free",
			metadata: { modelId: "opencode/glm-5.3-flash-free" },
		});
	});

	test("clarifies local HTTP server auth vs opencode auth login on 401", async () => {
		const runtime = new OpenCodeHttpRuntime({
			baseUrl: "http://127.0.0.1:49374",
			fetcher: async () =>
				Response.json(
					{ _tag: "UnauthorizedError", message: "Authentication required" },
					{ status: 401 },
				),
		});
		const adapter = new OpenCodeProviderAdapter({
			manager: {
				discover: async () => true,
				start: async () => {},
				health: async () => true,
				stop: async () => {},
			},
			runtime,
		});

		const status = await adapter.getAuthStatus();
		expect(status.authenticated).toBe(false);
		expect(status.message).toContain("local HTTP server");
		expect(status.message).toContain("OPENCODE_SERVER_PASSWORD");
		expect(status.message).toContain("opencode auth login");
	});
});
