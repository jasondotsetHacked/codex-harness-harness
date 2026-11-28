<script lang="ts">
  import { Activity } from "@lucide/svelte";
  import type { OperationalEvent } from "./api";
  import { timestamp, words } from "./display";

  let { events, empty = "Workspace events will appear here." }: { events: OperationalEvent[]; empty?: string } = $props();
</script>

{#if events.length}
  <ol class="event-list" aria-label="Operational events">
    {#each events as event (event.id)}
      <li>
        <span class="event-point" class:event-alert={/(failed|stopped|reject|violation|uncertain)/.test(event.type)} aria-hidden="true"></span>
        <div>
          <strong>{words(event.type)}</strong>
          {#if event.details?.summary && typeof event.details.summary === "string"}
            <span class="event-detail">{event.details.summary}</span>
          {:else if event.entityId}
            <span class="event-detail mono">{event.entityId.slice(0, 12)}</span>
          {/if}
        </div>
        <time class="mono" datetime={event.at ? new Date(event.at).toISOString() : undefined}>{timestamp(event.at, true)}</time>
      </li>
    {/each}
  </ol>
{:else}
  <div class="empty"><Activity size={24} aria-hidden="true" /><p>{empty}</p></div>
{/if}
