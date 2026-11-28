<script lang="ts">
  import { Bot, GitBranch, Network, Users } from "@lucide/svelte";
  import type { Row, Workspace } from "./api";
  import { label, list, read, status, words } from "./display";

  let { workspace, teams, agents, inspect }: {
    workspace: Workspace;
    teams: Row[];
    agents: Row[];
    inspect: (kind: string, row: Row) => void;
  } = $props();

  function members(team: Row) {
    return agents.filter((agent) => list(team, "agentIds").includes(agent.id) || list(agent, "teamIds").includes(team.id) || read(agent, "teamId") === team.id);
  }

  let independent = $derived(agents.filter((agent) => !teams.some((team) => members(team).includes(agent))));
</script>

{#snippet agentNodes(subset: Row[])}
  <ul class="graph-agents">
    {#each subset as agent (agent.id)}
      <li>
        <button class="graph-node agent-node" onclick={() => inspect("agent", agent)}>
          <span class="node-icon"><Bot size={17} aria-hidden="true" /></span>
          <span><strong>{label(agent)}</strong><small>{read(agent, "role") || words(status(agent))}</small></span>
          <span class="node-state" class:node-active={status(agent) === "active"} aria-hidden="true"></span>
        </button>
      </li>
    {/each}
  </ul>
{/snippet}

<div class="graph-canvas">
  <div class="graph-node root-node">
    <span class="node-icon"><Network size={17} aria-hidden="true" /></span>
    <span><strong>{workspace.name || "Workspace"}</strong><small>Workspace</small></span>
  </div>
  {#if teams.length || independent.length}
    <div class="graph-trunk" aria-hidden="true"></div>
    <ul class="graph-branches">
      {#each teams as team (team.id)}
        <li>
          <button class="graph-node team-node" onclick={() => inspect("team", team)}>
            <span class="node-icon"><Users size={17} aria-hidden="true" /></span>
            <span><strong>{label(team)}</strong><small>{members(team).length} {members(team).length === 1 ? "agent" : "agents"}</small></span>
          </button>
          {@render agentNodes(members(team))}
        </li>
      {/each}
      {#if independent.length}
        <li>
          <div class="graph-node team-node"><span class="node-icon"><GitBranch size={17} aria-hidden="true" /></span><span><strong>Unassigned agents</strong><small>{independent.length} {independent.length === 1 ? "agent" : "agents"}</small></span></div>
          {@render agentNodes(independent)}
        </li>
      {/if}
    </ul>
  {:else}
    <p class="graph-empty">Install a team to map its agents here.</p>
  {/if}
</div>
