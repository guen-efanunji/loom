<script lang="ts">
	import { onMount } from "svelte";
	import { page } from "$app/state";
	import { Button } from "$lib/components/ui/button";
	import ProjectViewShell from "$lib/../components/ProjectViewShell.svelte";
	import { daemon, type Project } from "$lib/daemon";

	let project = $state<Project | null>(null);
	let loading = $state(true);
	let error = $state("");
	const id = $derived(page.params.id ?? "");

	onMount(() => {
		void load();
	});

	async function load() {
		loading = true;
		try {
			project = await daemon.getProject(id);
			error = "";
		} catch (reason) {
			error = reason instanceof Error ? reason.message : "Unable to load";
		} finally {
			loading = false;
		}
	}
</script>

<svelte:head
	><title
		>{project ? `${project.name} · Pipeline · Loom` : "Pipeline · Loom"}</title
	></svelte:head
>

{#if loading}
	<main
		class="flex min-h-svh items-center justify-center text-sm text-muted-foreground"
	>
		Loading…
	</main>
{:else if project}
	<ProjectViewShell {project} active="pipeline">
		{#if error}<p
				role="alert"
				class="border-b border-destructive/30 bg-destructive/5 px-4 py-2 text-sm text-destructive"
			>
				{error}
			</p>{/if}
		<div class="flex min-h-0 flex-1 items-center justify-center">
			<p class="text-2xl font-semibold tracking-wide text-muted-foreground">
				COMING SOON
			</p>
		</div>
	</ProjectViewShell>
{:else}
	<main
		class="flex min-h-svh flex-col items-center justify-center gap-4 text-sm"
	>
		<p class="text-destructive">{error || "Project not found"}</p>
		<Button href="/">Back to workspace</Button>
	</main>
{/if}
