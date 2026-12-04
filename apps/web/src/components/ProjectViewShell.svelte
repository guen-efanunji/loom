<script lang="ts">
	import {
		Bot,
		Columns3,
		MessageSquare,
		Sparkles,
		Workflow,
	} from "@lucide/svelte";
	import type { Snippet } from "svelte";
	import type { Project } from "$lib/daemon";

	let {
		project,
		active,
		children,
	}: {
		project: Project;
		active: "canvas" | "pipeline";
		children: Snippet;
	} = $props();
	const views = $derived([
		{
			label: "Chat",
			href: `/?project=${project.id}`,
			icon: MessageSquare,
			key: "chat",
		},
		{
			label: "Kanban",
			href: `/?project=${project.id}&view=kanban`,
			icon: Columns3,
			key: "kanban",
		},
		{
			label: "Canvas",
			href: `/project/${project.id}/canvas`,
			icon: Sparkles,
			key: "canvas",
		},
		{
			label: "Pipeline",
			href: `/project/${project.id}/pipeline`,
			icon: Workflow,
			key: "pipeline",
		},
		{
			label: "Autopilot",
			href: `/project/${project.id}/autopilot`,
			icon: Bot,
			key: "autopilot",
		},
	]);
</script>

<div class="flex h-svh min-w-0 bg-background text-foreground">
	<aside
		class="hidden w-60 shrink-0 flex-col border-r border-border bg-sidebar px-3 py-4 lg:flex"
		aria-label="Workspace sidebar"
	>
		<a href="/" class="flex items-center gap-2 px-3 pb-8 text-sm font-semibold"
			><img src="/loom-mark.webp" alt="" class="size-6 object-contain" />loom</a
		>
		<p
			class="truncate px-3 pb-2 text-xs font-medium text-muted-foreground"
			title={project.name}
		>
			{project.name}
		</p>
		<nav aria-label="Workspace views" class="flex flex-col gap-1 text-sm">
			{#each views as view}{@const Icon = view.icon}<a
					href={view.href}
					aria-current={active === view.key ? "page" : undefined}
					class={active === view.key
						? "flex items-center gap-2 rounded-lg bg-accent px-3 py-2 font-medium text-accent-foreground"
						: "flex items-center gap-2 rounded-lg px-3 py-2 text-muted-foreground hover:bg-accent hover:text-foreground"}
					><Icon size={16} />{view.label}</a
				>{/each}
		</nav>
	</aside>
	<div class="flex min-h-0 min-w-0 flex-1 flex-col">
		<header
			class="flex min-h-[72px] flex-wrap items-center gap-3 border-b border-border px-4 py-3 sm:px-6 lg:px-8"
		>
			<nav
				aria-label="Breadcrumb"
				class="flex min-w-0 flex-1 items-center gap-2 text-sm"
			>
				<a href="/" class="shrink-0 text-muted-foreground hover:text-foreground"
					>Workspace</a
				><span aria-hidden="true" class="text-muted-foreground">/</span><a
					href={`/?project=${project.id}`}
					class="min-w-0 truncate text-muted-foreground hover:text-foreground"
					title={project.name}>{project.name}</a
				><span aria-hidden="true" class="text-muted-foreground">/</span><span
					aria-current="page"
					class="font-medium"
					>{active === "canvas" ? "Canvas" : "Pipeline"}</span
				>
			</nav>
			<nav
				aria-label="Workspace views"
				class="flex w-full items-center gap-1 overflow-x-auto lg:hidden"
			>
				{#each views as view}<a
						href={view.href}
						aria-current={active === view.key ? "page" : undefined}
						class={active === view.key
							? "shrink-0 rounded-md bg-accent px-2 py-1 text-xs font-medium"
							: "shrink-0 rounded-md px-2 py-1 text-xs text-muted-foreground hover:bg-accent"}
						>{view.label}</a
					>{/each}
			</nav>
		</header>
		<div class="flex min-h-0 min-w-0 flex-1 flex-col">{@render children()}</div>
	</div>
</div>
