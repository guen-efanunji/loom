<script lang="ts">
	import {
		CheckCircle2,
		Download,
		FileCode2,
		Image as ImageIcon,
		Layers,
		LoaderCircle,
		Sparkles,
		WandSparkles,
	} from "@lucide/svelte";
	import { toast } from "svelte-sonner";
	import { Badge } from "$lib/components/ui/badge";
	import { Button } from "$lib/components/ui/button";
	import { Separator } from "$lib/components/ui/separator";
	import {
		type DesignFigCraftDetails,
		type DesignNode,
		type FigCraftLayerSummary,
		daemon,
	} from "$lib/daemon";
	import { cn } from "$lib/utils";

	let {
		node,
		details = null,
		loading = false,
		previewMode = "html",
		onPreviewModeChange,
		onNodeUpdated,
		onSelectLayerForRefine,
	}: {
		node: DesignNode;
		details: DesignFigCraftDetails | null;
		loading?: boolean;
		previewMode: "html" | "svg";
		onPreviewModeChange: (mode: "html" | "svg") => void;
		onNodeUpdated: (updated: DesignNode) => void;
		onSelectLayerForRefine: (layer: FigCraftLayerSummary) => void;
	} = $props();

	let fixing = $state(false);
	let downloading = $state<"" | "file" | "svg" | "png">("");

	function flattenedLayers(
		items: FigCraftLayerSummary[],
		depth = 0,
	): Array<{ layer: FigCraftLayerSummary; depth: number }> {
		const rows: Array<{ layer: FigCraftLayerSummary; depth: number }> = [];
		for (const item of items) {
			rows.push({ layer: item, depth });
			if (item.children?.length && depth < 4) {
				rows.push(...flattenedLayers(item.children, depth + 1));
			}
		}
		return rows.slice(0, 60);
	}

	const flatLayers = $derived(
		details?.layers ? flattenedLayers(details.layers) : [],
	);

	async function runAutoFix() {
		if (fixing) return;
		fixing = true;
		try {
			const res = await daemon.fixDesignWithFigCraft(node.id);
			onNodeUpdated(res.node);
			toast.success(
				`FigCraft Auto-Fix selesai · Skor Audit: ${Math.round(res.audit.score)}/100`,
			);
		} catch (reason) {
			toast.error(
				reason instanceof Error ? reason.message : "Gagal menjalankan FigCraft Auto-Fix",
			);
		} finally {
			fixing = false;
		}
	}

	async function downloadArtifact(kind: "file" | "svg" | "png") {
		if (downloading) return;
		downloading = kind;
		try {
			const blob = await daemon.fetchDesignFigCraftBlob(node.id, kind);
			const url = URL.createObjectURL(blob);
			const slug =
				node.title
					.toLowerCase()
					.replace(/[^a-z0-9]+/g, "-")
					.replace(/^-+|-+$/g, "") || "design";
			const ext = kind === "file" ? "figcraft" : kind;
			const anchor = document.createElement("a");
			anchor.href = url;
			anchor.download = `${slug}.${ext}`;
			document.body.appendChild(anchor);
			anchor.click();
			anchor.remove();
			setTimeout(() => URL.revokeObjectURL(url), 1000);
		} catch (reason) {
			toast.error(
				reason instanceof Error ? reason.message : `Gagal mengunduh .${kind}`,
			);
		} finally {
			downloading = "";
		}
	}
</script>

<div class="flex flex-col gap-3">
	<div class="flex items-center justify-between gap-2">
		<div class="flex items-center gap-1.5">
			<Sparkles size={14} class="text-teal-400" />
			<span class="text-xs font-semibold">FigCraft Studio</span>
		</div>
		{#if details?.version}
			<Badge variant="outline" class="font-mono text-[10px]">
				{details.version.replace(/^figcraft-cli\s+/i, "v")}
			</Badge>
		{/if}
	</div>

	{#if loading}
		<div class="flex items-center gap-2 py-4 text-xs text-muted-foreground">
			<LoaderCircle size={13} class="animate-spin" />
			Memeriksa artefak FigCraft…
		</div>
	{:else if !details?.hasArtifact}
		<div
			class="flex flex-col gap-2 rounded-lg border border-dashed border-border p-3 text-xs text-muted-foreground"
		>
			<p class="leading-relaxed">
				Desain ini dibuat sebagai HTML langsung. Buat atau regenerate desain
				dengan mode <strong>FigCraft</strong> untuk mendapatkan file
				<code>.figcraft</code>, auto-layout presisi, audit UX, dan ekspor SVG/PNG.
			</p>
		</div>
	{:else}
		<!-- Render Mode Toggle -->
		<div class="flex flex-col gap-1.5">
			<span class="text-[11px] font-medium text-muted-foreground">
				Mode Tampilan Node
			</span>
			<div class="grid grid-cols-2 gap-1 rounded-lg border border-border bg-muted/30 p-1">
				<button
					type="button"
					class={cn(
						"rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
						previewMode === "html"
							? "bg-background text-foreground shadow-sm"
							: "text-muted-foreground hover:text-foreground",
					)}
					onclick={() => onPreviewModeChange("html")}
				>
					Interactive DOM
				</button>
				<button
					type="button"
					class={cn(
						"rounded-md px-2 py-1 text-[11px] font-medium transition-colors",
						previewMode === "svg"
							? "bg-background text-foreground shadow-sm"
							: "text-muted-foreground hover:text-foreground",
					)}
					onclick={() => onPreviewModeChange("svg")}
				>
					FigCraft SVG
				</button>
			</div>
		</div>

		<!-- Audit Score Card -->
		{#if details.audit}
			{@const audit = details.audit}
			<div
				class="flex flex-col gap-2 rounded-lg border border-border bg-background/60 p-3"
			>
				<div class="flex items-center justify-between gap-2">
					<span class="text-[11px] font-medium text-muted-foreground">
						FigCraft Design Audit
					</span>
					<Badge
						variant={audit.score >= 90 ? "secondary" : "outline"}
						class="gap-1 font-mono text-[11px]"
					>
						<CheckCircle2 size={11} class="text-emerald-400" />
						{Math.round(audit.score)}/100
					</Badge>
				</div>
				<div class="flex flex-wrap gap-2 text-[10px] text-muted-foreground">
					<span>Grid {audit.grid}px</span>
					<span>·</span>
					<span>{audit.nodes} layers</span>
					{#if audit.fixedCount}
						<span>·</span>
						<span class="text-emerald-400">{audit.fixedCount} auto-fixed</span>
					{/if}
				</div>
				{#if audit.findings.length > 0}
					<ul class="flex flex-col gap-1 border-t border-border/60 pt-2">
						{#each audit.findings.slice(0, 4) as finding, i (`${finding.rule}-${i}`)}
							<li class="text-[10px] leading-snug text-muted-foreground">
								<span class="font-mono text-foreground">{finding.rule}</span>: {finding.message}
							</li>
						{/each}
					</ul>
				{/if}
				<Button
					size="xs"
					variant="outline"
					class="w-full"
					disabled={fixing}
					onclick={() => void runAutoFix()}
				>
					{#if fixing}
						<LoaderCircle data-icon="inline-start" class="animate-spin" />
						Menjalankan Auto-Fix…
					{:else}
						<WandSparkles data-icon="inline-start" />
						Auto-Fix &amp; Audit Ulang
					{/if}
				</Button>
			</div>
		{/if}

		<!-- Export Buttons -->
		<div class="flex flex-col gap-1.5">
			<span class="text-[11px] font-medium text-muted-foreground">
				Ekspor Artefak FigCraft
			</span>
			<div class="grid grid-cols-3 gap-1.5">
				<Button
					size="xs"
					variant="outline"
					disabled={downloading !== ""}
					onclick={() => void downloadArtifact("file")}
					title="Download file .figcraft"
				>
					<Download data-icon="inline-start" />
					.figcraft
				</Button>
				<Button
					size="xs"
					variant="outline"
					disabled={downloading !== ""}
					onclick={() => void downloadArtifact("svg")}
					title="Download vektor SVG"
				>
					<FileCode2 data-icon="inline-start" />
					SVG
				</Button>
				<Button
					size="xs"
					variant="outline"
					disabled={downloading !== ""}
					onclick={() => void downloadArtifact("png")}
					title="Download gambar PNG 2x"
				>
					<ImageIcon data-icon="inline-start" />
					PNG
				</Button>
			</div>
		</div>

		<Separator />

		<!-- Layer Tree -->
		<div class="flex flex-col gap-1.5">
			<div class="flex items-center justify-between">
				<span class="flex items-center gap-1.5 text-[11px] font-medium text-muted-foreground">
					<Layers size={12} />
					Layer Tree
				</span>
				<span class="text-[10px] text-muted-foreground">{flatLayers.length}</span>
			</div>
			<div class="flex max-h-48 flex-col gap-0.5 overflow-y-auto pr-1">
				{#each flatLayers as row (row.layer.id)}
					<button
						type="button"
						class="flex w-full items-center justify-between gap-2 rounded px-2 py-1 text-left text-[11px] hover:bg-accent/60"
						style={`padding-left:${8 + row.depth * 10}px`}
						title={`Klik untuk revisi layer "${row.layer.name}"`}
						onclick={() => onSelectLayerForRefine(row.layer)}
					>
						<span class="min-w-0 truncate font-medium text-foreground">
							{row.layer.name}
						</span>
						<span class="shrink-0 font-mono text-[10px] text-muted-foreground">
							{row.layer.type}
						</span>
					</button>
				{/each}
			</div>
		</div>
	{/if}
</div>
