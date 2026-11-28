<script lang="ts">
  import { ChevronRight, FolderOpen } from "@lucide/svelte";
  import Status from "./Status.svelte";
  import type { Row } from "./api";
  import { label, read, status, timestamp, words } from "./display";

  let {
    rows, kind, inspect, empty, context = "Owner", contextFor = (row: Row) => read(row, "role", "assignedAgentId", "agentId") || "—"
  }: {
    rows: Row[];
    kind: string;
    inspect: (kind: string, row: Row) => void;
    empty: string;
    context?: string;
    contextFor?: (row: Row) => string;
  } = $props();
</script>

{#if rows.length}
  <div class="table-scroll">
    <table aria-label={words(kind)}>
      <thead><tr><th scope="col">Name</th><th scope="col">Status</th><th scope="col">{context}</th><th scope="col">Updated</th></tr></thead>
      <tbody>
        {#each rows as row (row.id)}
          <tr>
            <th scope="row">
              <button class="row-link" onclick={() => inspect(kind, row)}>
                {label(row)}<ChevronRight size={14} aria-hidden="true" />
              </button>
            </th>
            <td><Status value={status(row)} /></td>
            <td class="muted">{contextFor(row)}</td>
            <td class="numeric muted">{timestamp(row.updatedAt ?? row.createdAt ?? row.startedAt)}</td>
          </tr>
        {/each}
      </tbody>
    </table>
  </div>
{:else}
  <div class="empty"><FolderOpen size={24} aria-hidden="true" /><p>{empty}</p></div>
{/if}
