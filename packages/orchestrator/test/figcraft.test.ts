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
});
