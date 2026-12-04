<script lang="ts">
	import { onMount } from "svelte";
	import { page } from "$app/state";
	import DesignCanvas from "$lib/../components/DesignCanvas.svelte";
	import type { Catalog } from "$lib/chat";
	import { chat } from "$lib/chat";
	import { Button } from "$lib/components/ui/button";
	import ProjectViewShell from "$lib/../components/ProjectViewShell.svelte";
	import { daemon, type Project } from "$lib/daemon";

	let project = $state<Project | null>(null);
	let catalog = $state<Catalog>({
		models: [],
		defaults: {},
		agents: [],
		commands: [],
	});
	let loading = $state(true);
	let error = $state("");
	const id = $derived(page.params.id ?? "");

	onMount(() => {
		void load();
	});

	async function load() {
		loading = true;
		try {
			[project, catalog] = await Promise.all([
				daemon.getProject(id),
				chat.catalog(id),
			]);
			error = "";
		} catch (reason) {
			error =
				reason instanceof Error ? reason.message : "Unable to load canvas";
		} finally {
			loading = false;
		}
	}
</script>

<svelte:head
	><title
		>{project
			? `${project.name} · Canvas · Loom`
			: "Design canvas · Loom"}</title
	></svelte:head
>

{#if loading}
	<main
		class="flex min-h-svh items-center justify-center text-sm text-muted-foreground"
	>
		Loading design canvas…
	</main>
{:else if project}
	<ProjectViewShell {project} active="canvas">
		{#if error}<p
				role="alert"
				class="border-b border-destructive/30 bg-destructive/5 px-4 py-2 text-sm text-destructive"
			>
				{error}
			</p>{/if}
		<DesignCanvas projectId={project.id} projectName={project.name} {catalog} />
	</ProjectViewShell>
{:else}
	<main
		class="flex min-h-svh flex-col items-center justify-center gap-4 text-sm"
	>
		<p class="text-destructive">{error || "Project not found"}</p>
		<Button href="/">Back to workspace</Button>
	</main>
{/if}
