import { spawn } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdir, readFile, stat, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { join } from "node:path";
import type { DesignFrame } from "@loom/protocol";
import { parseScreenMark } from "./design-prompt";

export type FigCraftCommand = {
	command: string;
	as?: string;
	params?: Record<string, unknown>;
};

export type FigCraftAuditFinding = {
	rule: string;
	severity: string;
	node?: number | string;
	path?: string;
	message: string;
	fixable?: boolean;
};

export type FigCraftAuditReport = {
	score: number;
	preset: string;
	grid: number;
	nodes: number;
	counts: { high: number; medium: number; low: number };
	findings: FigCraftAuditFinding[];
	fixedCount?: number;
};

export type FigCraftLayerSummary = {
	id: string;
	name: string;
	type: string;
	width: number;
	height: number;
	children: FigCraftLayerSummary[];
};

export type FigCraftStatus = {
	available: boolean;
	binaryPath: string | null;
	version: string | null;
};

export type FigCraftCompiledScreen = {
	title: string;
	frame?: DesignFrame;
	html: string;
	svg: string;
	audit: FigCraftAuditReport;
	layers: FigCraftLayerSummary[];
	commands: FigCraftCommand[];
	figcraftPath: string;
	svgPath: string;
	pngPath: string;
};

export class FigCraftError extends Error {}

const FIGCRAFT_MARKER = /<!--\s*figcraft\s*:([^\n]*?)-->/gi;

export function defaultFigCraftRoot(): string {
	return process.env.LOOM_FIGCRAFT_DIR?.trim() || join(homedir(), ".loom", "figcraft");
}

export function figcraftArtifactDir(
	projectId: string,
	nodeId: string,
	rootDir = defaultFigCraftRoot(),
): string {
	const safeProj = projectId.replace(/[^\w.-]/g, "_");
	const safeNode = nodeId.replace(/[^\w.-]/g, "_");
	return join(rootDir, safeProj, safeNode);
}

export function findFigCraftCli(): string | null {
	const candidates = [
		process.env.FIGCRAFT_CLI?.trim(),
		join(homedir(), ".cargo", "bin", "figcraft-cli"),
		join(homedir(), ".local", "bin", "figcraft-cli"),
		"/usr/local/bin/figcraft-cli",
		"/usr/bin/figcraft-cli",
	].filter((item): item is string => Boolean(item));

	for (const candidate of candidates) {
		if (existsSync(candidate)) return candidate;
	}

	const pathEntries = (process.env.PATH ?? "").split(":");
	for (const dir of pathEntries) {
		if (!dir) continue;
		const full = join(dir, "figcraft-cli");
		if (existsSync(full)) return full;
	}
	return null;
}

async function execFigCraft(
	binary: string,
	args: string[],
	timeoutMs = 30_000,
): Promise<{ code: number; stdout: string; stderr: string }> {
	return new Promise((resolve, reject) => {
		const child = spawn(binary, args, {
			stdio: ["ignore", "pipe", "pipe"],
			env: { ...process.env },
		});
		let stdout = "";
		let stderr = "";
		const timer = setTimeout(() => {
			child.kill("SIGKILL");
			reject(new FigCraftError(`figcraft-cli timed out after ${timeoutMs}ms`));
		}, timeoutMs);
		child.stdout.on("data", (chunk) => {
			stdout += String(chunk);
		});
		child.stderr.on("data", (chunk) => {
			stderr += String(chunk);
		});
		child.on("error", (err) => {
			clearTimeout(timer);
			reject(err);
		});
		child.on("close", (code) => {
			clearTimeout(timer);
			resolve({ code: code ?? 1, stdout, stderr });
		});
	});
}

let cachedStatus: { value: FigCraftStatus; at: number } | null = null;

export async function getFigCraftStatus(force = false): Promise<FigCraftStatus> {
	if (!force && cachedStatus && Date.now() - cachedStatus.at < 30_000) {
		return cachedStatus.value;
	}
	const binaryPath = findFigCraftCli();
	if (!binaryPath) {
		const value = { available: false, binaryPath: null, version: null };
		cachedStatus = { value, at: Date.now() };
		return value;
	}
	try {
		const res = await execFigCraft(binaryPath, ["--version"], 5_000);
		const version =
			res.code === 0 ? res.stdout.trim() || res.stderr.trim() || null : null;
		const value = {
			available: res.code === 0,
			binaryPath,
			version,
		};
		cachedStatus = { value, at: Date.now() };
		return value;
	} catch {
		const value = { available: false, binaryPath, version: null };
		cachedStatus = { value, at: Date.now() };
		return value;
	}
}

export function hasFigCraftSpec(raw: string): boolean {
	return FIGCRAFT_MARKER.test(raw);
}

function parseJsonCommands(block: string): FigCraftCommand[] {
	const cleaned = block
		.trim()
		.replace(/^```(?:json|jsonl|figcraft)?\s*\n?/i, "")
		.replace(/\n?```\s*$/i, "")
		.trim();
	if (!cleaned) throw new FigCraftError("Empty FigCraft command block");

	let parsed: unknown;
	try {
		parsed = JSON.parse(cleaned);
	} catch {
		// Support JSONL lines as well
		const lines = cleaned
			.split(/\r?\n/)
			.map((l) => l.trim())
			.filter(Boolean);
		if (!lines.length) {
			throw new FigCraftError("Invalid FigCraft JSON payload");
		}
		parsed = lines.map((line) => JSON.parse(line));
	}

	const rawList = Array.isArray(parsed)
		? parsed
		: parsed &&
				typeof parsed === "object" &&
				Array.isArray((parsed as { commands?: unknown }).commands)
			? (parsed as { commands: unknown[] }).commands
			: parsed && typeof parsed === "object" && "command" in parsed
				? [parsed]
				: parsed && typeof parsed === "object" && "type" in parsed
					? [{ command: "node.create", params: parsed as Record<string, unknown> }]
					: null;

	if (!rawList || !rawList.length) {
		throw new FigCraftError("FigCraft payload must contain at least one command");
	}

	const commands: FigCraftCommand[] = [];
	for (const item of rawList) {
		if (!item || typeof item !== "object") continue;
		const obj = item as Record<string, unknown>;
		if (typeof obj.command === "string" && obj.command.trim()) {
			commands.push({
				command: obj.command.trim(),
				...(typeof obj.as === "string" && obj.as.trim()
					? { as: obj.as.trim() }
					: {}),
				params:
					obj.params && typeof obj.params === "object"
						? (obj.params as Record<string, unknown>)
						: {},
			});
		} else if (typeof obj.type === "string") {
			commands.push({
				command: "node.create",
				params: obj,
			});
		}
	}
	if (!commands.length) {
		throw new FigCraftError("No valid FigCraft commands found");
	}
	return commands;
}

export type FigCraftSpecScreen = {
	title: string;
	frame?: DesignFrame;
	commands: FigCraftCommand[];
};

export function extractFigCraftScreens(raw: string): FigCraftSpecScreen[] {
	const text = raw.trim();
	if (!text) throw new FigCraftError("Design agent returned no output");
	FIGCRAFT_MARKER.lastIndex = 0;
	const marks = [...text.matchAll(FIGCRAFT_MARKER)];
	if (!marks.length) {
		throw new FigCraftError("No <!-- figcraft: TITLE | WxH --> marker found");
	}
	const screens: FigCraftSpecScreen[] = [];
	for (let index = 0; index < marks.length; index += 1) {
		const mark = marks[index];
		if (!mark) continue;
		const { title, frame } = parseScreenMark(mark[1] ?? "");
		const from = (mark.index ?? 0) + mark[0].length;
		const next = marks[index + 1];
		const to = next?.index ?? text.length;
		const slice = text.slice(from, to).trim();
		const commands = parseJsonCommands(slice);
		screens.push({
			title: title || "FigCraft Screen",
			...(frame ? { frame } : {}),
			commands,
		});
	}
	return screens;
}

function rgbaToCss(
	color: { r?: number; g?: number; b?: number; a?: number } | undefined,
	opacity = 1,
): string {
	if (!color) return "transparent";
	const r = Math.round((color.r ?? 0) * 255);
	const g = Math.round((color.g ?? 0) * 255);
	const b = Math.round((color.b ?? 0) * 255);
	const a = Math.max(0, Math.min(1, (color.a ?? 1) * opacity));
	if (a >= 0.999) return `rgb(${r}, ${g}, ${b})`;
	return `rgba(${r}, ${g}, ${b}, ${a.toFixed(3)})`;
}

function escapeHtml(text: string): string {
	return text
		.replace(/&/g, "&amp;")
		.replace(/</g, "&lt;")
		.replace(/>/g, "&gt;")
		.replace(/"/g, "&quot;");
}

function fontWeightFromStyle(fontStyle?: string): number {
	const s = (fontStyle ?? "").toLowerCase();
	if (s.includes("black") || s.includes("heavy")) return 900;
	if (s.includes("extra bold") || s.includes("extrabold")) return 800;
	if (s.includes("bold") && !s.includes("semi")) return 700;
	if (s.includes("semi bold") || s.includes("semibold")) return 600;
	if (s.includes("medium")) return 500;
	if (s.includes("light")) return 300;
	return 400;
}

function alignToCss(align?: string): string {
	switch (align) {
		case "center":
			return "center";
		case "max":
			return "flex-end";
		case "spaceBetween":
		case "space_between":
			return "space-between";
		default:
			return "flex-start";
	}
}

type SceneNode = {
	id: number | string;
	type?: string;
	name?: string;
	width?: number;
	height?: number;
	visible?: boolean;
	opacity?: number;
	clip?: boolean;
	characters?: string;
	path?: string;
	children?: Array<number | string>;
	transform?: number[];
	fills?: Array<{
		type?: string;
		visible?: boolean;
		opacity?: number;
		color?: { r?: number; g?: number; b?: number; a?: number };
		stops?: Array<{
			position?: number;
			color?: { r?: number; g?: number; b?: number; a?: number };
		}>;
	}>;
	strokes?: Array<{
		type?: string;
		visible?: boolean;
		opacity?: number;
		color?: { r?: number; g?: number; b?: number; a?: number };
	}>;
	stroke_weight?: number;
	strokeWeight?: number;
	corners?: { radii?: number[] };
	effects?: Array<{
		type?: string;
		visible?: boolean;
		color?: { r?: number; g?: number; b?: number; a?: number };
		offset?: { x?: number; y?: number } | [number, number];
		x?: number;
		y?: number;
		radius?: number;
		blur?: number;
		spread?: number;
	}>;
	layout?: {
		mode?: string;
		padding?: number[];
		gap?: number;
		cross_gap?: number;
		main_align?: string;
		cross_align?: string;
		wrap?: boolean;
		grid_columns?: number;
	};
	child_layout?: {
		absolute?: boolean;
		sizing_h?: string;
		sizing_v?: string;
		min_w?: number | null;
		max_w?: number | null;
		min_h?: number | null;
		max_h?: number | null;
	};
	style?: {
		font_family?: string;
		font_size?: number;
		font_style?: string;
		text_align?: string;
		case?: string;
		decoration?: string;
		line_height?: { unit?: string; value?: number };
		letter_spacing?: { unit?: string; value?: number };
	};
};

type SceneDocument = {
	name?: string;
	current_page?: number;
	pages?: number[];
	nodes: Record<string, SceneNode>;
};

function firstVisibleFillCss(node: SceneNode): string | null {
	const fills = node.fills ?? [];
	for (let i = fills.length - 1; i >= 0; i -= 1) {
		const fill = fills[i];
		if (!fill || fill.visible === false) continue;
		if (fill.type === "solid" && fill.color) {
			return rgbaToCss(fill.color, fill.opacity ?? 1);
		}
		if (
			(fill.type === "linearGradient" || fill.type === "gradient") &&
			fill.stops?.length
		) {
			const stops = fill.stops
				.map(
					(s) =>
						`${rgbaToCss(s.color, fill.opacity ?? 1)} ${Math.round((s.position ?? 0) * 100)}%`,
				)
				.join(", ");
			return `linear-gradient(135deg, ${stops})`;
		}
	}
	return null;
}

function firstVisibleStrokeCss(node: SceneNode): string | null {
	const strokes = node.strokes ?? [];
	const weight = node.stroke_weight ?? node.strokeWeight ?? 1;
	for (const stroke of strokes) {
		if (!stroke || stroke.visible === false) continue;
		if (stroke.type === "solid" && stroke.color) {
			return `${weight}px solid ${rgbaToCss(stroke.color, stroke.opacity ?? 1)}`;
		}
	}
	return null;
}

function shadowsCss(node: SceneNode): string | null {
	const effects = node.effects ?? [];
	const shadows: string[] = [];
	for (const eff of effects) {
		if (!eff || eff.visible === false) continue;
		if (eff.type === "dropShadow" || eff.type === "drop_shadow") {
			const x = Array.isArray(eff.offset)
				? (eff.offset[0] ?? 0)
				: (eff.offset?.x ?? eff.x ?? 0);
			const y = Array.isArray(eff.offset)
				? (eff.offset[1] ?? 4)
				: (eff.offset?.y ?? eff.y ?? 4);
			const blur = eff.radius ?? eff.blur ?? 12;
			const spread = eff.spread ?? 0;
			shadows.push(
				`${x}px ${y}px ${blur}px ${spread}px ${rgbaToCss(eff.color)}`,
			);
		}
	}
	return shadows.length ? shadows.join(", ") : null;
}

type LayoutMode = "vertical" | "horizontal" | "grid" | "none";

function descendantNeedsFillH(node: Record<string, unknown>): boolean {
	const props =
		node.props && typeof node.props === "object"
			? (node.props as Record<string, unknown>)
			: {};
	if (props.sizingH === "fill" || node.sizingH === "fill") return true;
	const type = String(node.type ?? "frame").toLowerCase();
	if (type === "text") {
		const txt = String(node.text ?? node.characters ?? "");
		return txt.length > 20;
	}
	const children = Array.isArray(node.children) ? node.children : [];
	return children.some(
		(child) =>
			Boolean(child) &&
			typeof child === "object" &&
			descendantNeedsFillH(child as Record<string, unknown>),
	);
}

function normalizeEffects(rawEffects: unknown): unknown {
	if (!Array.isArray(rawEffects)) return rawEffects;
	return rawEffects.map((item) => {
		if (!item || typeof item !== "object") return item;
		const eff = item as Record<string, unknown>;
		const rawOffset = eff.offset;
		const offset: [number, number] = Array.isArray(rawOffset)
			? [Number(rawOffset[0] ?? 0), Number(rawOffset[1] ?? 6)]
			: rawOffset && typeof rawOffset === "object"
				? [
						Number((rawOffset as { x?: unknown }).x ?? 0),
						Number((rawOffset as { y?: unknown }).y ?? 6),
					]
				: [Number(eff.x ?? 0), Number(eff.y ?? 6)];
		const out: Record<string, unknown> = {
			type: eff.type ?? "dropShadow",
			color: eff.color ?? "#0F172A18",
			offset,
			radius: Number(eff.radius ?? eff.blur ?? 16),
			spread: Number(eff.spread ?? 0),
		};
		if (typeof eff.visible === "boolean") out.visible = eff.visible;
		return out;
	});
}

function normalizeNodeTree(
	raw: Record<string, unknown>,
	isRoot: boolean,
	parentLayout: string | undefined,
	parentSizingH: string | undefined,
	canvasWidth: number,
	canvasHeight: number,
): Record<string, unknown> {
	const node: Record<string, unknown> = { ...raw };
	const type = String(node.type ?? "frame").toLowerCase();
	const props: Record<string, unknown> =
		node.props && typeof node.props === "object"
			? { ...(node.props as Record<string, unknown>) }
			: {};

	if (props.effects !== undefined) {
		props.effects = normalizeEffects(props.effects);
	}

	if (type === "frame" || type === "component") {
		// FigCraft's `node.create` gives frames an opaque solid #FFFFFF fill
		// whenever `fills` is omitted. Default non-root frames without fills to
		// transparent (`fills: []`) so layout containers never paint white boxes
		// over dark panels or trick `design.fix` into darkening light text.
		if (
			!isRoot &&
			props.fills === undefined &&
			props.fill === undefined &&
			node.fills === undefined &&
			node.fill === undefined
		) {
			props.fills = [];
		}

		if (isRoot) {
			if (node.x === undefined && props.x === undefined) node.x = 0;
			if (node.y === undefined && props.y === undefined) node.y = 0;
			if (node.width === undefined && props.width === undefined) {
				node.width = canvasWidth;
			}
			if (node.height === undefined && props.height === undefined) {
				node.height = canvasHeight;
			}
			if (
				props.fills === undefined &&
				props.fill === undefined &&
				node.fills === undefined &&
				node.fill === undefined
			) {
				props.fills = [{ type: "solid", color: "#FFFFFF" }];
			}
		}

		const layoutMode =
			typeof props.layout === "string"
				? props.layout
				: props.layout && typeof props.layout === "object"
					? String((props.layout as { mode?: unknown }).mode ?? "")
					: undefined;

		const children = Array.isArray(node.children) ? node.children : [];

		// Infer sizingH/sizingV when omitted on auto-layout child frames so
		// FigCraft never leaves them stuck at its 100x100 default box size.
		if (
			!isRoot &&
			node.width === undefined &&
			props.width === undefined &&
			props.sizingH === undefined
		) {
			if (parentLayout === "vertical") {
				if (
					layoutMode &&
					(props.mainAlign === "spaceBetween" ||
						children.some(
							(child) =>
								Boolean(child) &&
								typeof child === "object" &&
								descendantNeedsFillH(child as Record<string, unknown>),
						))
				) {
					props.sizingH = "fill";
				} else {
					props.sizingH = "hug";
				}
			} else if (parentLayout === "horizontal") {
				if (
					layoutMode &&
					(props.mainAlign === "spaceBetween" ||
						children.some(
							(child) =>
								Boolean(child) &&
								typeof child === "object" &&
								descendantNeedsFillH(child as Record<string, unknown>),
						))
				) {
					props.sizingH = "fill";
				} else {
					props.sizingH = "hug";
				}
			}
		}

		if (
			!isRoot &&
			node.height === undefined &&
			props.height === undefined &&
			props.sizingV === undefined &&
			layoutMode
		) {
			props.sizingV = "hug";
		}

		const effectiveSh =
			typeof props.sizingH === "string" ? props.sizingH : parentSizingH;
		node.props = props;
		if (children.length) {
			node.children = children.map((child) =>
				child && typeof child === "object"
					? normalizeNodeTree(
							child as Record<string, unknown>,
							false,
							layoutMode,
							effectiveSh,
							canvasWidth,
							canvasHeight,
						)
					: child,
			);
		}
		return node;
	}

	if (type === "text") {
		const txt = String(node.text ?? node.characters ?? "");
		if (
			parentLayout === "vertical" &&
			parentSizingH !== "hug" &&
			node.width === undefined &&
			props.width === undefined &&
			props.sizingH === undefined &&
			txt.length > 20
		) {
			props.sizingH = "fill";
			if (props.textAutoResize === undefined) {
				props.textAutoResize = "height";
			}
		}
		node.props = props;
		return node;
	}

	node.props = props;
	return node;
}

export function normalizeFigCraftCommands(
	commands: FigCraftCommand[],
	canvas: { width: number; height: number },
): FigCraftCommand[] {
	return commands.map((cmd, index) => {
		if (cmd.command !== "node.create" || !cmd.params) return cmd;
		const params = cmd.params as Record<string, unknown>;
		const hasExplicitParent =
			params.parent !== undefined && params.parent !== null;
		const isRoot = !hasExplicitParent && index <= 1;
		return {
			...cmd,
			params: normalizeNodeTree(
				params,
				isRoot,
				undefined,
				undefined,
				canvas.width,
				canvas.height,
			),
		};
	});
}

function renderSceneNode(
	nodeId: string,
	nodes: Record<string, SceneNode>,
	parentLayoutMode: LayoutMode,
	isRoot = false,
): string {
	const node = nodes[nodeId];
	if (!node || node.visible === false) return "";

	const type = (node.type ?? "frame").toLowerCase();
	const name = escapeHtml(node.name ?? type);
	const attrs = `data-fc-id="${escapeHtml(String(node.id))}" data-fc-name="${name}" data-fc-type="${escapeHtml(type)}"`;
	const styles: string[] = ["box-sizing:border-box"];

	if (typeof node.opacity === "number" && node.opacity < 1) {
		styles.push(`opacity:${node.opacity}`);
	}

	const parentHasLayout = parentLayoutMode !== "none";
	const tx = Array.isArray(node.transform) ? (node.transform[4] ?? 0) : 0;
	const ty = Array.isArray(node.transform) ? (node.transform[5] ?? 0) : 0;
	const isAbs = !isRoot && (!parentHasLayout || node.child_layout?.absolute);

	if (isAbs) {
		styles.push("position:absolute", `left:${tx}px`, `top:${ty}px`);
	} else {
		styles.push("position:relative");
	}

	if (type === "text") {
		const textColor = firstVisibleFillCss(node) ?? "#0f172a";
		const fontSize = node.style?.font_size ?? 14;
		const fontWeight = fontWeightFromStyle(node.style?.font_style);
		const fontFamily = node.style?.font_family
			? `'${node.style.font_family}', system-ui, -apple-system, sans-serif`
			: "system-ui, -apple-system, sans-serif";
		let lineHeight = "1.4";
		if (node.style?.line_height?.value) {
			lineHeight =
				node.style.line_height.unit === "percent"
					? (node.style.line_height.value / 100).toFixed(2)
					: `${node.style.line_height.value}px`;
		}
		styles.push(
			`color:${textColor}`,
			`font-size:${fontSize}px`,
			`font-weight:${fontWeight}`,
			`font-family:${fontFamily}`,
			"margin:0",
			`line-height:${lineHeight}`,
		);
		if (
			node.style?.letter_spacing?.value &&
			node.style.letter_spacing.value !== 0
		) {
			styles.push(
				node.style.letter_spacing.unit === "percent"
					? `letter-spacing:${(node.style.letter_spacing.value / 100).toFixed(3)}em`
					: `letter-spacing:${node.style.letter_spacing.value}px`,
			);
		}
		if (node.style?.text_align) {
			styles.push(`text-align:${node.style.text_align}`);
		}
		if (node.child_layout?.sizing_h === "fill") {
			if (parentLayoutMode === "horizontal") {
				styles.push("flex:1 1 0%", "min-width:0");
			} else {
				styles.push("width:100%", "align-self:stretch");
			}
			styles.push("white-space:normal", "overflow-wrap:anywhere");
		} else if (
			!parentHasLayout &&
			typeof node.width === "number" &&
			node.width > 0
		) {
			styles.push(`max-width:${Math.ceil(node.width + 8)}px`);
		}
		if (node.style?.case === "upper") styles.push("text-transform:uppercase");
		if (node.style?.case === "lower") styles.push("text-transform:lowercase");
		if (node.style?.decoration === "underline") {
			styles.push("text-decoration:underline");
		}
		const content = escapeHtml(node.characters ?? node.name ?? "").replace(
			/\n/g,
			"<br/>",
		);
		return `<p ${attrs} style="${styles.join(";")}">${content}</p>`;
	}

	if (type === "vector" && typeof node.path === "string" && node.path.trim()) {
		const w = Math.max(8, Math.round(node.width ?? 24));
		const h = Math.max(8, Math.round(node.height ?? 24));
		const fill = firstVisibleFillCss(node) ?? "currentColor";
		const stroke = node.strokes?.find((s) => s && s.visible !== false)?.color
			? rgbaToCss(node.strokes.find((s) => s && s.visible !== false)?.color)
			: "none";
		const strokeW = node.stroke_weight ?? node.strokeWeight ?? 1.5;
		styles.push(`width:${w}px`, `height:${h}px`, "flex-shrink:0", "display:block");
		return `<svg ${attrs} width="${w}" height="${h}" viewBox="0 0 ${w} ${h}" style="${styles.join(";")}"><path d="${escapeHtml(node.path)}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeW}"/></svg>`;
	}

	const sizingH = node.child_layout?.sizing_h ?? "fixed";
	const sizingV = node.child_layout?.sizing_v ?? "fixed";

	if (isRoot) {
		styles.push(
			"width:100%",
			"height:100%",
			`min-height:${Math.round(node.height ?? 900)}px`,
		);
	} else if (parentLayoutMode === "vertical") {
		if (sizingH === "fill") {
			styles.push("width:100%", "align-self:stretch", "min-width:0");
		} else if (sizingH === "hug") {
			styles.push("width:fit-content", "max-width:100%", "flex-shrink:0");
		} else if (typeof node.width === "number" && node.width > 0) {
			styles.push(
				`width:${Math.round(node.width)}px`,
				"max-width:100%",
				"flex-shrink:0",
			);
		}

		if (sizingV === "fill") {
			styles.push("flex:1 1 0%", "min-height:0");
		} else if (sizingV === "hug") {
			styles.push("height:auto", "flex-shrink:0");
		} else if (typeof node.height === "number" && node.height > 0) {
			styles.push(`height:${Math.round(node.height)}px`, "flex-shrink:0");
		}
	} else if (parentLayoutMode === "horizontal") {
		if (sizingH === "fill") {
			styles.push("flex:1 1 0%", "min-width:0");
		} else if (sizingH === "hug") {
			styles.push("width:fit-content", "flex-shrink:0");
		} else if (typeof node.width === "number" && node.width > 0) {
			styles.push(`width:${Math.round(node.width)}px`, "flex-shrink:0");
		}

		if (sizingV === "fill") {
			styles.push("align-self:stretch", "height:auto");
		} else if (sizingV === "hug") {
			styles.push("height:auto");
		} else if (typeof node.height === "number" && node.height > 0) {
			styles.push(`height:${Math.round(node.height)}px`, "flex-shrink:0");
		}
	} else {
		if (sizingH === "fill") {
			styles.push("width:100%", "min-width:0");
		} else if (sizingH === "hug") {
			styles.push("width:fit-content");
		} else if (typeof node.width === "number" && node.width > 0) {
			styles.push(`width:${Math.round(node.width)}px`);
		}

		if (sizingV === "fill") {
			styles.push("height:100%", "min-height:0");
		} else if (sizingV === "hug") {
			styles.push("height:auto");
		} else if (typeof node.height === "number" && node.height > 0) {
			styles.push(`height:${Math.round(node.height)}px`);
		}
	}

	const bg = firstVisibleFillCss(node);
	if (bg) {
		if (bg.startsWith("linear-gradient")) styles.push(`background-image:${bg}`);
		else styles.push(`background-color:${bg}`);
	}

	const border = firstVisibleStrokeCss(node);
	if (border) styles.push(`border:${border}`);

	const shadow = shadowsCss(node);
	if (shadow) styles.push(`box-shadow:${shadow}`);

	if (type === "ellipse") {
		styles.push("border-radius:9999px");
	} else if (node.corners?.radii?.length === 4) {
		const [tl, tr, br, bl] = node.corners.radii;
		if (tl || tr || br || bl) {
			styles.push(`border-radius:${tl}px ${tr}px ${br}px ${bl}px`);
		}
	}

	if (node.clip) styles.push("overflow:hidden");

	const rawLayout = node.layout?.mode;
	const ownLayoutMode: LayoutMode =
		rawLayout === "vertical" ||
		rawLayout === "horizontal" ||
		rawLayout === "grid"
			? rawLayout
			: "none";
	if (ownLayoutMode !== "none") {
		if (ownLayoutMode === "grid") {
			const cols = Math.max(1, node.layout?.grid_columns ?? 2);
			styles.push(
				"display:grid",
				`grid-template-columns:repeat(${cols}, minmax(0, 1fr))`,
				`gap:${node.layout?.gap ?? 12}px`,
			);
		} else {
			styles.push(
				"display:flex",
				`flex-direction:${ownLayoutMode === "horizontal" ? "row" : "column"}`,
				`justify-content:${alignToCss(node.layout?.main_align)}`,
				`align-items:${alignToCss(node.layout?.cross_align)}`,
				`gap:${node.layout?.gap ?? 0}px`,
			);
			if (node.layout?.wrap) styles.push("flex-wrap:wrap");
		}
		const pad = node.layout?.padding;
		if (Array.isArray(pad) && pad.length === 4) {
			styles.push(`padding:${pad[0]}px ${pad[1]}px ${pad[2]}px ${pad[3]}px`);
		}
	}

	const childrenHtml = (node.children ?? [])
		.map((childId) =>
			renderSceneNode(String(childId), nodes, ownLayoutMode, false),
		)
		.join("");

	return `<div ${attrs} style="${styles.join(";")}">${childrenHtml}</div>`;
}

export function renderFigCraftSceneToHtml(
	scene: SceneDocument,
	options: { title: string; width: number; height: number },
): string {
	const pageId = String(scene.current_page ?? scene.pages?.[0] ?? 1);
	const page = scene.nodes[pageId];
	const rootIds = (page?.children ?? []).map(String);
	const bodyContent = rootIds
		.map((id, idx) => renderSceneNode(id, scene.nodes, "none", idx === 0))
		.join("");

	const pageBg = page?.fills?.[0]?.color
		? rgbaToCss(page.fills[0].color)
		: "#f8fafc";

	return `<!DOCTYPE html>
<html lang="id">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${escapeHtml(options.title)}</title>
<style>
  *, *::before, *::after { box-sizing: border-box; }
  html, body {
    margin: 0;
    padding: 0;
    width: 100%;
    height: 100%;
    min-height: 100%;
    background: ${pageBg};
    font-family: Inter, ui-sans-serif, system-ui, -apple-system, sans-serif;
    -webkit-font-smoothing: antialiased;
  }
  .fc-canvas-root {
    width: 100%;
    height: 100%;
    min-height: ${options.height}px;
    position: relative;
  }
</style>
</head>
<body>
  <main class="fc-canvas-root">${bodyContent}</main>
</body>
</html>`;
}

export function buildLayerTree(scene: SceneDocument): FigCraftLayerSummary[] {
	const pageId = String(scene.current_page ?? scene.pages?.[0] ?? 1);
	const page = scene.nodes[pageId];
	const walk = (id: string, depth = 0): FigCraftLayerSummary | null => {
		if (depth > 8) return null;
		const node = scene.nodes[id];
		if (!node) return null;
		return {
			id: String(node.id),
			name: node.name ?? node.type ?? `Layer ${node.id}`,
			type: (node.type ?? "frame").toLowerCase(),
			width: Math.round(node.width ?? 0),
			height: Math.round(node.height ?? 0),
			children: (node.children ?? [])
				.map((childId) => walk(String(childId), depth + 1))
				.filter((item): item is FigCraftLayerSummary => Boolean(item)),
		};
	};
	return (page?.children ?? [])
		.map((id) => walk(String(id), 0))
		.filter((item): item is FigCraftLayerSummary => Boolean(item));
}

function parseJsonLines(stdout: string): Array<Record<string, unknown>> {
	return stdout
		.split(/\r?\n/)
		.map((line) => line.trim())
		.filter(Boolean)
		.flatMap((line) => {
			try {
				return [JSON.parse(line) as Record<string, unknown>];
			} catch {
				return [];
			}
		});
}

function parseAuditResult(
	auditRaw: Record<string, unknown> | undefined,
	fixedCount = 0,
): FigCraftAuditReport {
	const countsObj =
		auditRaw?.counts && typeof auditRaw.counts === "object"
			? (auditRaw.counts as Record<string, unknown>)
			: {};
	const rawFindings = Array.isArray(auditRaw?.findings)
		? (auditRaw.findings as Array<Record<string, unknown>>)
		: [];
	return {
		score: typeof auditRaw?.score === "number" ? auditRaw.score : 100,
		preset: typeof auditRaw?.preset === "string" ? auditRaw.preset : "recommended",
		grid: typeof auditRaw?.grid === "number" ? auditRaw.grid : 4,
		nodes: typeof auditRaw?.nodes === "number" ? auditRaw.nodes : 0,
		counts: {
			high: Number(countsObj.high ?? 0),
			medium: Number(countsObj.medium ?? 0),
			low: Number(countsObj.low ?? 0),
		},
		findings: rawFindings.slice(0, 25).map((f) => ({
			rule: String(f.rule ?? "rule"),
			severity: String(f.severity ?? "low"),
			node:
				typeof f.node === "number" || typeof f.node === "string"
					? f.node
					: undefined,
			path: typeof f.path === "string" ? f.path : undefined,
			message: String(f.message ?? ""),
			fixable: typeof f.fixable === "boolean" ? f.fixable : undefined,
		})),
		fixedCount,
	};
}

export async function compileFigCraftScreen(input: {
	projectId: string;
	nodeId: string;
	title: string;
	width: number;
	height: number;
	commands: FigCraftCommand[];
	brandColors?: string[];
	rootDir?: string;
}): Promise<FigCraftCompiledScreen> {
	const binary = findFigCraftCli();
	if (!binary) {
		throw new FigCraftError(
			"figcraft-cli tidak ditemukan. Pastikan FigCraft terpasang di PATH atau ~/.cargo/bin/figcraft-cli.",
		);
	}

	const dir = figcraftArtifactDir(input.projectId, input.nodeId, input.rootDir);
	await mkdir(dir, { recursive: true });

	const figcraftPath = join(dir, "design.figcraft");
	const svgPath = join(dir, "preview.svg");
	const pngPath = join(dir, "preview.png");
	const scenePath = join(dir, "scene.json");
	const auditPath = join(dir, "audit.json");
	const commandsPath = join(dir, "commands.json");
	const scriptPath = join(dir, "build.jsonl");

	const hasConfigure = input.commands.some(
		(c) => c.command === "design.configure",
	);
	const rawUserCommands = input.commands.filter(
		(c) =>
			!["file.save", "file.saveAs", "file.open", "design.audit", "design.fix"].includes(
				c.command,
			),
	);
	const userCommands = normalizeFigCraftCommands(rawUserCommands, {
		width: input.width,
		height: input.height,
	});

	const pipeline: FigCraftCommand[] = [
		...(hasConfigure
			? []
			: [
					{
						command: "design.configure",
						params: {
							preset: "recommended",
							grid: 4,
							radii: [6, 8, 12, 16],
							...(input.brandColors?.length
								? { brand: input.brandColors.slice(0, 6) }
								: {}),
						},
					},
				]),
		...userCommands,
		{ command: "design.fix", params: { scope: "page" } },
		{ command: "design.audit", params: { scope: "page" } },
		{
			command: "file.save",
			params: { path: figcraftPath, overwrite: true },
		},
	];

	await writeFile(
		scriptPath,
		`${pipeline.map((step) => JSON.stringify(step)).join("\n")}\n`,
		"utf8",
	);
	await writeFile(commandsPath, JSON.stringify(userCommands, null, 2), "utf8");

	const runRes = await execFigCraft(binary, [
		"run",
		"--automation-read-root",
		dir,
		"--automation-write-root",
		dir,
		scriptPath,
	]);
	const steps = parseJsonLines(runRes.stdout);
	const failedStep = steps.find((s) => s.ok === false);
	if (runRes.code !== 0 || failedStep) {
		const errDetail = failedStep
			? `Command "${String(failedStep.command ?? "unknown")}" failed: ${String(failedStep.error ?? JSON.stringify(failedStep))}`
			: runRes.stderr.trim() || runRes.stdout.trim() || "figcraft-cli run failed";
		throw new FigCraftError(errDetail);
	}

	const fixStep = steps.find((s) => s.command === "design.fix");
	const fixResult =
		fixStep?.result && typeof fixStep.result === "object"
			? (fixStep.result as Record<string, unknown>)
			: {};
	const fixedCount = Number(fixResult.changed ?? 0);

	const auditStep = steps.find((s) => s.command === "design.audit");
	const auditResult =
		auditStep?.result && typeof auditStep.result === "object"
			? (auditStep.result as Record<string, unknown>)
			: {};
	const audit = parseAuditResult(auditResult, fixedCount);

	await execFigCraft(binary, [
		"export",
		"--format",
		"svg",
		"--out",
		svgPath,
		figcraftPath,
	]);
	await execFigCraft(binary, [
		"export",
		"--format",
		"png",
		"--scale",
		"2",
		"--out",
		pngPath,
		figcraftPath,
	]);
	const convertRes = await execFigCraft(binary, [
		"convert",
		figcraftPath,
		scenePath,
	]);
	if (convertRes.code !== 0) {
		throw new FigCraftError(
			convertRes.stderr.trim() || "Failed to convert .figcraft to scene JSON",
		);
	}

	const [svg, sceneText] = await Promise.all([
		readFile(svgPath, "utf8").catch(() => ""),
		readFile(scenePath, "utf8"),
	]);
	const scene = JSON.parse(sceneText) as SceneDocument;
	const layers = buildLayerTree(scene);
	const html = renderFigCraftSceneToHtml(scene, {
		title: input.title,
		width: input.width,
		height: input.height,
	});

	await writeFile(auditPath, JSON.stringify(audit, null, 2), "utf8");

	return {
		title: input.title,
		html,
		svg,
		audit,
		layers,
		commands: userCommands,
		figcraftPath,
		svgPath,
		pngPath,
	};
}

export async function auditAndFixFigCraftNode(input: {
	projectId: string;
	nodeId: string;
	title: string;
	width: number;
	height: number;
	rootDir?: string;
}): Promise<{
	html: string;
	audit: FigCraftAuditReport;
	layers: FigCraftLayerSummary[];
}> {
	const binary = findFigCraftCli();
	if (!binary) {
		throw new FigCraftError("figcraft-cli tidak ditemukan di sistem.");
	}
	const dir = figcraftArtifactDir(input.projectId, input.nodeId, input.rootDir);
	const figcraftPath = join(dir, "design.figcraft");
	const svgPath = join(dir, "preview.svg");
	const pngPath = join(dir, "preview.png");
	const scenePath = join(dir, "scene.json");
	const auditPath = join(dir, "audit.json");
	const fixScriptPath = join(dir, "autofix.jsonl");

	await stat(figcraftPath).catch(() => {
		throw new FigCraftError(
			"Node ini belum memiliki file .figcraft. Generate ulang dengan mode FigCraft Precision.",
		);
	});

	const script: FigCraftCommand[] = [
		{ command: "file.open", params: { path: figcraftPath } },
		{ command: "design.fix", params: { scope: "page" } },
		{ command: "design.audit", params: { scope: "page" } },
		{ command: "file.save", params: { path: figcraftPath, overwrite: true } },
	];
	await writeFile(
		fixScriptPath,
		`${script.map((s) => JSON.stringify(s)).join("\n")}\n`,
		"utf8",
	);

	const runRes = await execFigCraft(binary, [
		"run",
		"--automation-read-root",
		dir,
		"--automation-write-root",
		dir,
		fixScriptPath,
	]);
	const steps = parseJsonLines(runRes.stdout);
	const failedStep = steps.find((s) => s.ok === false);
	if (runRes.code !== 0 || failedStep) {
		throw new FigCraftError(
			failedStep
				? String(failedStep.error ?? "FigCraft auto-fix failed")
				: runRes.stderr.trim() || "FigCraft auto-fix failed",
		);
	}

	const fixStep = steps.find((s) => s.command === "design.fix");
	const fixResult =
		fixStep?.result && typeof fixStep.result === "object"
			? (fixStep.result as Record<string, unknown>)
			: {};
	const fixedCount = Number(fixResult.changed ?? 0);
	const auditStep = steps.find((s) => s.command === "design.audit");
	const auditResult =
		auditStep?.result && typeof auditStep.result === "object"
			? (auditStep.result as Record<string, unknown>)
			: {};
	const audit = parseAuditResult(auditResult, fixedCount);

	await execFigCraft(binary, [
		"export",
		"--format",
		"svg",
		"--out",
		svgPath,
		figcraftPath,
	]);
	await execFigCraft(binary, [
		"export",
		"--format",
		"png",
		"--scale",
		"2",
		"--out",
		pngPath,
		figcraftPath,
	]);
	await execFigCraft(binary, ["convert", figcraftPath, scenePath]);

	const scene = JSON.parse(await readFile(scenePath, "utf8")) as SceneDocument;
	const layers = buildLayerTree(scene);
	const html = renderFigCraftSceneToHtml(scene, {
		title: input.title,
		width: input.width,
		height: input.height,
	});
	await writeFile(auditPath, JSON.stringify(audit, null, 2), "utf8");
	return { html, audit, layers };
}

export async function inspectFigCraftNode(
	projectId: string,
	nodeId: string,
	rootDir = defaultFigCraftRoot(),
): Promise<{
	hasArtifact: boolean;
	audit: FigCraftAuditReport | null;
	layers: FigCraftLayerSummary[];
	commands: FigCraftCommand[];
}> {
	const dir = figcraftArtifactDir(projectId, nodeId, rootDir);
	const figcraftPath = join(dir, "design.figcraft");
	const scenePath = join(dir, "scene.json");
	const auditPath = join(dir, "audit.json");
	const commandsPath = join(dir, "commands.json");

	const hasArtifact = existsSync(figcraftPath);
	if (!hasArtifact) {
		return { hasArtifact: false, audit: null, layers: [], commands: [] };
	}

	const [auditRaw, sceneRaw, commandsRaw] = await Promise.all([
		readFile(auditPath, "utf8").catch(() => ""),
		readFile(scenePath, "utf8").catch(() => ""),
		readFile(commandsPath, "utf8").catch(() => ""),
	]);

	let audit: FigCraftAuditReport | null = null;
	try {
		if (auditRaw) audit = JSON.parse(auditRaw) as FigCraftAuditReport;
	} catch {}

	let layers: FigCraftLayerSummary[] = [];
	try {
		if (sceneRaw) {
			layers = buildLayerTree(JSON.parse(sceneRaw) as SceneDocument);
		}
	} catch {}

	let commands: FigCraftCommand[] = [];
	try {
		if (commandsRaw) commands = JSON.parse(commandsRaw) as FigCraftCommand[];
	} catch {}

	return { hasArtifact, audit, layers, commands };
}
