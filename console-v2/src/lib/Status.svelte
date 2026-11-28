<script lang="ts">
  import { words } from "./display";

  let { value, display }: { value: string; display?: string } = $props();
  const positive = new Set(["active", "accepted", "ready", "completed", "approved", "healthy", "installed", "published", "running", "connected"]);
  const pending = new Set(["blocked", "awaiting_review", "awaiting_approval", "waiting", "pending", "queued", "claimed", "paused", "stopping", "retrying", "connecting"]);
  const negative = new Set(["stopped", "cancelled", "failed", "unresolved", "offline", "rejected", "error", "disconnected", "uncertain"]);
</script>

<span class="badge" class:positive={positive.has(value)} class:pending={pending.has(value)} class:negative={negative.has(value)}>
  <span class="badge-dot" aria-hidden="true"></span>{display ?? words(value)}
</span>
