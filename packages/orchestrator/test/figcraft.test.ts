import { describe, expect, test } from "bun:test";
import { existsSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	auditAndFixFigCraftNode,
	compileFigCraftScreen,
	extractFigCraftScreens,
	findFigCraftCli,
	hasFigCraftSpec,
	inspectFigCraftNode,
	normalizeFigCraftCommands,
} from "../src/figcraft";

describe("FigCraft engine", () => {
	test("parses figcraft marker and JSON command specs", () => {
		const raw = `Berikut rancangan layar antrian Anda:
<!-- figcraft: Kiosk Antrian | 1440x900 -->
\`\`\`json
[
  {
    "command": "node.create",
    "params": {
      "type": "frame",
      "name": "Kiosk Root",
      "x": 0,
      "y": 0,
      "width": 1440,
      "height": 900,
      "props": { "layout": "vertical", "padding": 32, "gap": 24, "fills": [{ "type": "solid", "color": "#F8FAFC" }] },
      "children": [
        { "type": "text", "text": "Ambil Nomor Antrian", "props": { "fontSize": 28, "fontWeight": 600, "fills": [{ "type": "solid", "color": "#0F172A" }] } }
      ]
    }
  }
]
\`\`\``;
		expect(hasFigCraftSpec(raw)).toBe(true);
		const screens = extractFigCraftScreens(raw);
		expect(screens).toHaveLength(1);
		expect(screens[0]?.title).toBe("Kiosk Antrian");
		expect(screens[0]?.frame).toEqual({
			kind: "desktop",
			width: 1440,
			height: 900,
		});
		expect(screens[0]?.commands).toHaveLength(1);
	});

	test("compiles, audits, exports SVG/PNG, and renders precision HTML when figcraft-cli is installed", async () => {
		const cli = findFigCraftCli();
		if (!cli) return;

		const rootDir = await mkdtemp(join(tmpdir(), "loom-figcraft-test-"));
		try {
			const compiled = await compileFigCraftScreen({
				projectId: "proj-antrian",
				nodeId: "node-kiosk",
				title: "Kiosk Antrian",
				width: 1440,
				height: 900,
				rootDir,
				commands: [
					{
						command: "node.create",
						params: {
							type: "frame",
							name: "Kiosk Root",
							x: 0,
							y: 0,
							width: 1440,
							height: 900,
							props: {
								layout: "vertical",
								padding: 32,
								gap: 24,
								fills: [{ type: "solid", color: "#FFFFFF" }],
							},
							children: [
								{
									type: "text",
									text: "Sistem Antrian Rumah Sakit",
									props: {
										fontSize: 24,
										fontWeight: 600,
										fills: [{ type: "solid", color: "#0F172A" }],
									},
								},
								{
									type: "frame",
									name: "CTA Button",
									props: {
										layout: "horizontal",
										padding: [12, 24, 12, 24],
										cornerRadius: 8,
										fills: [{ type: "solid", color: "#2563EB" }],
									},
									children: [
										{
											type: "text",
											text: "Ambil Nomor",
											props: {
												fontSize: 14,
												fontWeight: 600,
												fills: [{ type: "solid", color: "#FFFFFF" }],
											},
										},
									],
								},
							],
						},
					},
				],
			});

			expect(existsSync(compiled.figcraftPath)).toBe(true);
			expect(existsSync(compiled.svgPath)).toBe(true);
			expect(existsSync(compiled.pngPath)).toBe(true);
			expect(compiled.svg).toContain("<svg");
			expect(compiled.audit.score).toBeGreaterThanOrEqual(80);
			expect(compiled.layers.length).toBeGreaterThanOrEqual(1);
			expect(compiled.html).toContain("<!DOCTYPE html>");
			expect(compiled.html).toContain("Sistem Antrian Rumah Sakit");
			expect(compiled.html).toContain("data-fc-id=");

			const inspected = await inspectFigCraftNode(
				"proj-antrian",
				"node-kiosk",
				rootDir,
			);
			expect(inspected.hasArtifact).toBe(true);
			expect(inspected.audit?.score).toBe(compiled.audit.score);

			const fixed = await auditAndFixFigCraftNode({
				projectId: "proj-antrian",
				nodeId: "node-kiosk",
				title: "Kiosk Antrian",
				width: 1440,
				height: 900,
				rootDir,
			});
			expect(fixed.html).toContain("Sistem Antrian Rumah Sakit");
			expect(fixed.audit.score).toBeGreaterThanOrEqual(80);
		} finally {
			await rm(rootDir, { recursive: true, force: true });
		}
	});

	test("normalizes omitted fills/sizing and avoids flex column squishing", async () => {
		const normalized = normalizeFigCraftCommands(
			[
				{
					command: "node.create",
					params: {
						type: "frame",
						name: "Root",
						props: {
							layout: "horizontal",
							fills: [{ type: "solid", color: "#0F172A" }],
							effects: [
								{
									type: "dropShadow",
									color: "#00000020",
									offset: { x: 0, y: 8 },
									radius: 24,
								},
							],
						},
						children: [
							{
								type: "frame",
								name: "Transparent Stack",
								props: { layout: "vertical", gap: 12 },
								children: [
									{
										type: "text",
										text: "Judul panjang antrian pasien rumah sakit yang harus wrap rapi.",
										props: {
											fontSize: 24,
											fills: [{ type: "solid", color: "#FFFFFF" }],
										},
									},
									{
										type: "frame",
										name: "Field Input",
										props: {
											sizingH: "fill",
											layout: "horizontal",
											padding: [12, 16, 12, 16],
											fills: [{ type: "solid", color: "#FFFFFF" }],
										},
										children: [
											{
												type: "text",
												text: "nama@email.com",
												props: {
													fontSize: 14,
													fills: [{ type: "solid", color: "#475569" }],
												},
											},
										],
									},
								],
							},
						],
					},
				},
			],
			{ width: 1440, height: 900 },
		);

		const rootParams = normalized[0]?.params as Record<string, unknown>;
		expect(rootParams.width).toBe(1440);
		expect(rootParams.height).toBe(900);
		const rootProps = rootParams.props as Record<string, unknown>;
		const effs = rootProps.effects as Array<Record<string, unknown>>;
		expect(effs[0]?.offset).toEqual([0, 8]);

		const stack = (rootParams.children as Array<Record<string, unknown>>)[0]!;
		const stackProps = stack.props as Record<string, unknown>;
		expect(stackProps.fills).toEqual([]);
		expect(stackProps.sizingV).toBe("hug");

		const headline = (stack.children as Array<Record<string, unknown>>)[0]!;
		expect((headline.props as Record<string, unknown>).sizingH).toBe("fill");

		const cli = findFigCraftCli();
		if (!cli) return;

		const rootDir = await mkdtemp(join(tmpdir(), "loom-figcraft-norm-"));
		try {
			const compiled = await compileFigCraftScreen({
				projectId: "proj-norm",
				nodeId: "node-norm",
				title: "Normalized Layout",
				width: 1440,
				height: 900,
				rootDir,
				commands: normalized,
			});
			const clipped = compiled.audit.findings.filter(
				(f) => f.rule === "layout.clipped",
			);
			expect(clipped).toHaveLength(0);
			// Vertical parent child with sizingH=fill must stretch width without flex:1 1 0% vertical squish
			expect(compiled.html).toContain("width:100%;align-self:stretch;min-width:0");
		} finally {
			await rm(rootDir, { recursive: true, force: true });
		}
	});
});
