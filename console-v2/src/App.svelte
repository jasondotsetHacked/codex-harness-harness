<script lang="ts">
  import { onMount, tick } from "svelte";
  import {
    Activity, ArrowDownToLine, ArrowRight, ArrowUpRight, BookOpen, Bot, CircleDollarSign, ClipboardCheck,
    Clock, Command, Workflow, FileText, Gauge, LayoutDashboard, ListTodo, LogOut, Menu, MessageSquare,
    Moon, Network, OctagonAlert, PanelLeftClose, PanelLeftOpen, Pause, Play, Plus, Radio, RefreshCw, Send,
    Server, Settings, Sun, Users, X
  } from "@lucide/svelte";
  import { api, ApiError, artifactUrl, command, preview, type OperationalEvent, type Row, type Snapshot } from "./lib/api";
  import { count, currency, label, list, markdown, read, status, timestamp, words } from "./lib/display";
  import { preferences, savePreferences, type Preferences } from "./lib/preferences";
  import ActivityFeed from "./lib/ActivityFeed.svelte";
  import OrgGraph from "./lib/OrgGraph.svelte";
  import RecordTable from "./lib/RecordTable.svelte";
  import Status from "./lib/Status.svelte";

  const navigation = [
    { id: "overview", label: "Mission Control", icon: LayoutDashboard },
    { id: "conversations", label: "Conversations", icon: MessageSquare },
    { id: "organization", label: "Organization", icon: Network },
    { id: "work", label: "Work", icon: ListTodo },
    { id: "workflows", label: "Workflows", icon: Workflow },
    { id: "sessions", label: "Sessions", icon: Clock },
    { id: "approvals", label: "Approvals", icon: ClipboardCheck },
    { id: "artifacts", label: "Artifacts", icon: FileText },
    { id: "infrastructure", label: "Infrastructure", icon: Server },
    { id: "knowledge", label: "Knowledge", icon: BookOpen },
    { id: "analytics", label: "Analytics", icon: Gauge },
    { id: "settings", label: "Settings", icon: Settings }
  ] as const;
  type Page = typeof navigation[number]["id"];

  const taskLanes = [
    { label: "Queued", states: ["pending", "ready", "assigned", "queued", "blocked", "retrying"] },
    { label: "Running", states: ["running", "claimed", "cancelling", "stopping"] },
    { label: "Review", states: ["awaiting_review", "awaiting_approval", "review"] },
    { label: "Closed", states: [] as string[] }
  ];
  const definedLaneStates = taskLanes.flatMap((lane) => lane.states);
  const currentRunStates = ["running", "active", "queued", "awaiting_approval", "ready", "blocked", "stopping", "cancelling"];
  const activeAttemptStates = ["running", "leased", "claimed", "stopping", "cancelling"];
  const keyOf = (value: string) => encodeURIComponent(value);

  let snapshot = $state<Snapshot>();
  let booting = $state(true);
  let token = $state("");
  let banner = $state("");
  let fault = $state(false);
  let connection = $state<"connecting" | "connected" | "offline" | "disconnected">("connecting");
  let busy = $state(false);
  let approvalPaging = $state(false);
  let page = $state<Page>("overview");
  let mobileNav = $state(false);
  let saved = $state<Preferences>({ theme: "dark", collapsed: false });
  let selectedConversation = $state("");
  let text = $state("");
  let reviewGate = $state(false);
  let runMode = $state<"offline" | "live">("offline");
  let liveConfirmed = $state(false);
  let pendingRequest: { conversationId: string; text: string; review: boolean; mode: string; id: string } | undefined;
  let events = $state<OperationalEvent[]>([]);
  let selected = $state<{ kind: string; id: string; initial: Row }>();
  let inspector = $state<HTMLDialogElement>();
  let stopDialog = $state<HTMLDialogElement>();
  let artifactText = $state<string>();
  let artifactError = $state("");
  let artifactBusy = $state(false);
  let budget = $state<number>();
  let knowledgeFilter = $state("");
  let newAgentName = $state("");
  let newAgentRole = $state("");
  let newAgentInstructions = $state("");
  let memberName = $state("");
  let memberRole = $state("operator");
  let newMemberToken = $state("");
  let agentHistory = $state<Record<string, unknown>[]>();
  let showCreateAgent = $state(false);
  let updateWorker = $state<ServiceWorker>();
  let updateApplying = false;
  let source: EventSource | undefined;
  let syncTimer: number | undefined;
  let inflight: Promise<boolean> | undefined;
  let authEpoch = 0;
  let cursor: string | number = 0;

  let owner = $derived(snapshot?.member.role === "owner");
  let canOperate = $derived(owner || snapshot?.member.role === "operator");
  let canReview = $derived(owner || snapshot?.member.role === "reviewer");
  let available = $derived(connection === "connected");
  let workspaceStatus = $derived(snapshot?.workspace.status || "unknown");
  let dispatchAllowed = $derived(available && ["active", "running", "ready"].includes(workspaceStatus));
  let pendingApprovals = $derived((snapshot?.approvals ?? []).filter((item) => status(item) === "pending"));
  let runningTasks = $derived((snapshot?.tasks ?? []).filter((item) => ["running", "claimed"].includes(status(item))));
  let blockedTasks = $derived((snapshot?.tasks ?? []).filter((item) => ["blocked", "awaiting_approval", "awaiting_review"].includes(status(item))));
  let currentRuns = $derived((snapshot?.runs ?? []).filter((item) => currentRunStates.includes(status(item))));
  let activeAgents = $derived((snapshot?.agents ?? []).filter((item) => status(item) === "active"));
  let activeAgentIds = $derived(new Set((snapshot?.attempts ?? []).filter((item) => activeAttemptStates.includes(status(item))).map((item) => read(item, "agentId"))));
  let workspaceBudget = $derived((snapshot?.budgets ?? []).find((item) => read(item, "scope") === "workspace"));
  let spend = $derived(workspaceBudget ? count(workspaceBudget, "confirmedMicros", "spentMicros", "usedMicros")
    : snapshot?.usage.length ? snapshot.usage.filter((row) => status(row) === "confirmed").reduce((total, row) => total + (count(row, "actualMicros") ?? 0), 0) : undefined);
  let reserved = $derived(workspaceBudget ? count(workspaceBudget, "reservedMicros", "outstandingMicros")
    : snapshot?.usage.length ? snapshot.usage.filter((row) => status(row) !== "confirmed").reduce((total, row) => total + (count(row, "reservedMicros") ?? 0), 0) : undefined);
  let limit = $derived(count(workspaceBudget, "limitMicros"));
  let health = $derived((snapshot?.services ?? []).filter((service) => status(service) === "healthy").length);
  let installedResearch = $derived((snapshot?.teams ?? []).some((item) => item.id === "reference-research-v1" || read(item, "template") === "reference-research-v1"));
  let knowledge = $derived((snapshot?.knowledge ?? []).filter((item) => {
    const record = [label(item), read(item, "content", "body"), read(item, "scope"), read(item, "source")].join(" ").toLowerCase();
    return record.includes(knowledgeFilter.toLowerCase().trim());
  }));
  let sessionRows = $derived(snapshot?.sessions?.length ? snapshot.sessions : snapshot?.attempts ?? []);
  let researchMessages = $derived((snapshot?.messages ?? []).filter((item) => read(item, "conversationId") === selectedConversation));
  let activeChat = $derived(snapshot?.conversations.find((item) => item.id === selectedConversation));
  let currentPage = $derived(navigation.find((item) => item.id === page) ?? navigation[0]);

  const collections: Record<string, keyof Snapshot> = {
    agent: "agents", team: "teams", objective: "objectives", task: "tasks", workflow: "workflows",
    run: "runs", session: "attempts", approval: "approvals", artifact: "artifacts", knowledge: "knowledge",
    service: "services", environment: "environments"
  };

  let record = $derived.by(() => {
    if (!selected || !snapshot) return undefined;
    const rows = selected.kind === "session" ? sessionRows : snapshot[collections[selected.kind]];
    return Array.isArray(rows) ? (rows as Row[]).find((row) => row.id === selected?.id) ?? selected.initial : selected.initial;
  });

  let related = $derived.by(() => {
    if (!snapshot || !selected || !record) return [];
    const current = snapshot;
    const group: { kind: string; row: Row }[] = [];
    const add = (kind: string, collection: Row[], match: (row: Row) => boolean) => {
      group.push(...collection.filter(match).map((row) => ({ kind, row })));
    };
    const id = record.id;
    if (selected.kind === "run") {
      add("task", snapshot.tasks, (row) => read(row, "runId", "workflowRunId", "workflowId") === id);
      add("artifact", snapshot.artifacts, (row) => read(row, "runId", "workflowRunId", "workflowId") === id);
    } else if (selected.kind === "workflow") {
      add("run", snapshot.runs, (row) => read(row, "workflowKey") + ":" + String(row.definitionVersion) === id);
    } else if (selected.kind === "objective") {
      add("run", snapshot.runs, (row) => read(row, "objectiveId") === id);
      add("artifact", snapshot.artifacts, (row) => current.runs.some((run) => read(run, "objectiveId") === id && list(run, "finalArtifactIds").includes(row.id)));
    } else if (selected.kind === "task") {
      add("task", snapshot.tasks, (row) => list(record, "dependencyIds").includes(row.id) || list(record, "dependencies").includes(row.id));
      add("session", sessionRows, (row) => read(row, "taskId") === id);
      add("artifact", snapshot.artifacts, (row) => read(row, "taskId") === id);
    } else if (selected.kind === "session") {
      add("artifact", snapshot.artifacts, (row) => read(row, "attemptId", "sessionId") === id);
    } else if (selected.kind === "team") {
      add("agent", snapshot.agents, (row) => list(record, "agentIds").includes(row.id) || list(row, "teamIds").includes(id));
    } else if (selected.kind === "agent") {
      add("task", snapshot.tasks, (row) => read(row, "assignedAgentId", "agentId") === id);
      add("session", sessionRows, (row) => read(row, "agentId") === id);
      add("knowledge", snapshot.knowledge, (row) => read(row, "agentId") === id || read(row, "scope") === "agent" && read(row, "targetId") === id);
    }
    return group;
  });

  $effect(() => {
    document.documentElement.dataset.theme = saved.theme;
    if (snapshot) savePreferences(snapshot.workspace.id, $state.snapshot(saved));
  });

  function detailsMessage(error: unknown) {
    return error instanceof Error ? error.message : "The control plane is unavailable.";
  }

  function notify(message: string, isError = false) {
    banner = message;
    fault = isError;
  }

  function hashChanged() {
    const next = window.location.hash.slice(1);
    if (navigation.some((item) => item.id === next)) page = next as Page;
    else if (!next) page = "overview";
  }

  function navigate(next: Page) {
    page = next;
    window.location.hash = next;
    mobileNav = false;
  }

  function applySnapshot(state: Snapshot) {
    if (snapshot?.workspace.id !== state.workspace.id) saved = preferences(state.workspace.id);
    const acceptedIds = new Set(state.runs.flatMap((row) => list(row, "finalArtifactIds")));
    snapshot = {
      ...state,
      workflows: state.workflows.map((row) => ({
        ...row, id: row.id ?? String(row.key) + ":" + String(row.version), status: "published",
        name: typeof row.definition === "object" && row.definition && "name" in row.definition ? String(row.definition.name) : row.name
      })),
      runs: state.runs.map((row) => ({
        ...row, name: label(state.objectives.find((objective) => objective.id === read(row, "objectiveId")), read(row, "workflowKey"))
      })),
      teams: state.teams.map((row) => ({ ...row, status: row.status ?? "installed" })),
      artifacts: state.artifacts.map((row) => ({ ...row, status: acceptedIds.has(row.id) ? "accepted" : "stored" })),
      attempts: state.attempts.map((row) => ({
        ...row, name: label(state.tasks.find((task) => task.id === read(row, "taskId")), "Execution") + " · attempt " + String(row.number ?? 1)
      })),
      usage: state.usage.map((row) => ({ ...row, id: row.id ?? String(row.attemptId) })),
      messages: state.messages.slice().reverse()
    };
    if (!state.conversations.some((item) => item.id === selectedConversation)) selectedConversation = state.conversations[0]?.id ?? "";
    cursor = state.cursor ?? 0;
    const existing = new Map([...events, ...(state.events ?? [])].map((event) => [String(event.id), event]));
    events = [...existing.values()].sort((a, b) => Number(b.id) - Number(a.id)).slice(0, 80);
  }

  function resetLocal() {
    authEpoch++;
    inflight = undefined;
    source?.close();
    source = undefined;
    clearTimeout(syncTimer);
    syncTimer = undefined;
    if (inspector?.open) inspector?.close();
    if (stopDialog?.open) stopDialog?.close();
    snapshot = undefined;
    approvalPaging = false;
    events = [];
    selected = undefined;
    text = "";
    artifactText = undefined;
    artifactError = "";
    reviewGate = false;
    runMode = "offline";
    liveConfirmed = false;
    pendingRequest = undefined;
    selectedConversation = "";
    cursor = 0;
    budget = undefined;
    knowledgeFilter = "";
    newAgentName = "";
    newAgentRole = "";
    newAgentInstructions = "";
    memberName = "";
    memberRole = "operator";
    newMemberToken = "";
    agentHistory = undefined;
    showCreateAgent = false;
    saved = { theme: "dark", collapsed: false };
  }

  function refresh(approvalPage = snapshot?.approvalQueue.page ?? 0) {
    if (inflight) return inflight;
    const epoch = authEpoch;
    const path = approvalPage ? "/snapshot?approvalPage=" + approvalPage : "/snapshot";
    const request = api<Snapshot>(path).then((data) => {
      if (epoch !== authEpoch) return false;
      applySnapshot(data);
      return true;
    }).catch((error: unknown) => {
      if (epoch !== authEpoch) return false;
      if (error instanceof ApiError && error.status === 401) {
        if (snapshot) notify("Your session expired. Sign in again to continue.", true);
        resetLocal();
        connection = "connected";
      } else {
        connection = navigator.onLine ? "disconnected" : "offline";
        if (booting) notify("The control plane is unreachable.", true);
      }
      return false;
    }).finally(() => {
      if (inflight === request) inflight = undefined;
    });
    inflight = request;
    return request;
  }

  async function changeApprovalPage(next: number) {
    const epoch = authEpoch;
    approvalPaging = true;
    try {
      await inflight;
      if (epoch === authEpoch) await refresh(next);
    } finally {
      if (epoch === authEpoch) approvalPaging = false;
    }
  }

  function queueRefresh(delay = 120) {
    if (syncTimer !== undefined) return;
    syncTimer = window.setTimeout(() => {
      syncTimer = undefined;
      void refresh();
    }, delay);
  }

  function connect() {
    source?.close();
    const channel = new EventSource("/api/v2/events?after=" + keyOf(String(cursor)));
    source = channel;
    channel.onopen = () => {
      connection = "connected";
      queueRefresh();
    };
    channel.onmessage = (message) => {
      try {
        const event = JSON.parse(message.data) as OperationalEvent;
        if ((typeof event.id !== "number" && typeof event.id !== "string") || typeof event.type !== "string") return;
        if (event.type === "stream.reset") {
          events = [];
          queueRefresh(0);
          return;
        }
        if (!events.some((item) => String(item.id) === String(event.id))) events = [event, ...events].slice(0, 80);
        queueRefresh();
      } catch {
        // An out-of-contract frame cannot change local workspace state.
      }
    };
    channel.addEventListener("reset", () => { void reconnect(); });
    channel.onerror = () => {
      connection = navigator.onLine ? "disconnected" : "offline";
      queueRefresh(350);
    };
  }

  async function reconnect() {
    if (!navigator.onLine) {
      connection = "offline";
      return;
    }
    source?.close();
    connection = "connecting";
    if (await refresh()) connect();
  }

  onMount(() => {
    const online = () => { void reconnect(); };
    const offline = () => { connection = "offline"; };
    hashChanged();
    window.addEventListener("hashchange", hashChanged);
    window.addEventListener("online", online);
    window.addEventListener("offline", offline);
    void reconnect().finally(() => { booting = false; });

    if (import.meta.env.PROD && "serviceWorker" in navigator) {
      void navigator.serviceWorker.register("/sw.js").then((registration) => {
        if (registration.waiting && navigator.serviceWorker.controller) updateWorker = registration.waiting ?? undefined;
        registration.addEventListener("updatefound", () => {
          const installing = registration.installing;
          installing?.addEventListener("statechange", () => {
            if (installing.state === "installed" && navigator.serviceWorker.controller) updateWorker = registration.waiting ?? undefined;
          });
        });
      }).catch(() => {});
      navigator.serviceWorker.addEventListener("controllerchange", () => {
        if (updateApplying) window.location.reload();
      });
    }

    return () => {
      window.removeEventListener("hashchange", hashChanged);
      window.removeEventListener("online", online);
      window.removeEventListener("offline", offline);
      source?.close();
      clearTimeout(syncTimer);
    };
  });

  async function login(event: SubmitEvent) {
    event.preventDefault();
    if (busy || !available) return;
    busy = true;
    try {
      await command("/auth/login", { token: token.trim() });
      token = "";
      notify("");
      await reconnect();
    } catch (error) {
      notify(detailsMessage(error), true);
    } finally {
      busy = false;
    }
  }

  async function logout() {
    if (!available || busy) return;
    busy = true;
    try {
      await command("/auth/logout");
      resetLocal();
      navigate("overview");
      notify("");
    } catch (error) {
      notify(detailsMessage(error), true);
    } finally {
      busy = false;
    }
  }

  async function operation<T>(run: () => Promise<T>, message?: string): Promise<{ result: T } | undefined> {
    if (!available || busy) return;
    busy = true;
    notify("");
    try {
      const result = await run();
      await refresh();
      if (message) notify(message);
      return { result };
    } catch (error) {
      if (error instanceof TypeError) connection = navigator.onLine ? "disconnected" : "offline";
      notify(detailsMessage(error), true);
    } finally {
      busy = false;
    }
  }

  async function installTeam() {
    await operation(() => command("/teams/research"), "Research team installed.");
  }

  async function newConversation() {
    const result = await operation(() => command<Row>("/conversations", { title: "New conversation" }));
    if (result?.result?.id) selectedConversation = result.result.id;
  }

  async function sendObjective(event: SubmitEvent) {
    event.preventDefault();
    const input = text.trim();
    if (!input || !dispatchAllowed || busy) return;
    if (!pendingRequest || pendingRequest.conversationId !== selectedConversation || pendingRequest.text !== input || pendingRequest.review !== reviewGate || pendingRequest.mode !== runMode) {
      pendingRequest = { conversationId: selectedConversation, text: input, review: reviewGate, mode: runMode, id: crypto.randomUUID() };
    }
    const request = pendingRequest;
    const response = await operation(async () => {
      if (!request.conversationId) {
        const conversation = await command<Row>("/conversations", { title: input.slice(0, 65) });
        if (!conversation.id) throw new Error("The control plane did not identify the conversation.");
        request.conversationId = conversation.id;
        selectedConversation = conversation.id;
      }
      return command("/conversations/" + keyOf(request.conversationId) + "/messages", {
        text: input,
        requestId: request.id,
        requireApproval: reviewGate || runMode === "live",
        mode: runMode,
        ...(runMode === "live" ? { confirmLive: liveConfirmed } : {})
      });
    }, "Objective submitted.");
    if (response) {
      pendingRequest = undefined;
      text = "";
      liveConfirmed = false;
    }
  }

  async function inspect(kind: string, row: Row) {
    selected = { kind, id: row.id, initial: row };
    artifactText = undefined;
    artifactError = "";
    artifactBusy = false;
    agentHistory = undefined;
    await tick();
    if (inspector && !inspector.open) inspector.showModal();
  }

  async function loadPreview() {
    if (!record || !available || artifactBusy) return;
    const id = record.id;
    artifactBusy = true;
    try {
      const result = await preview(id);
      if (selected?.id === id && inspector?.open) artifactText = result;
    } catch (error) {
      if (selected?.id === id && inspector?.open) artifactError = detailsMessage(error);
    } finally {
      if (selected?.id === id) artifactBusy = false;
    }
  }

  function clearInspector() {
    selected = undefined;
    artifactText = undefined;
    artifactError = "";
    artifactBusy = false;
    agentHistory = undefined;
  }

  async function loadAgentHistory(id: string) {
    if (!available) return;
    try {
      const history = await api<Record<string, unknown>[]>("/agents/" + keyOf(id) + "/history");
      if (selected?.id === id) agentHistory = history;
    } catch (error) {
      if (selected?.id === id) notify(detailsMessage(error), true);
    }
  }

  async function inviteMember(event: SubmitEvent) {
    event.preventDefault();
    const result = await operation(() => command<{ token: string }>("/members", { name: memberName.trim(), role: memberRole }));
    if (result) {
      memberName = "";
      newMemberToken = result.result.token;
    }
  }

  function revokeMember(member: Row) {
    if (confirm("Revoke access for " + label(member) + "?")) {
      void operation(() => command("/members/" + keyOf(member.id), {}, "DELETE"), "Member access revoked.");
    }
  }

  function decideKnowledge(id: string, decision: "approve" | "reject") {
    void operation(() => command("/knowledge/" + keyOf(id) + "/decision", { decision }));
  }

  function lookup(collection: Row[] | undefined, id: string) {
    return label(collection?.find((item) => item.id === id), id);
  }

  function selectArtifact(id: string) {
    const artifact = snapshot?.artifacts.find((row) => row.id === id);
    if (artifact) void inspect("artifact", artifact);
  }

  function control(action: "pause" | "resume" | "stop") {
    if (stopDialog?.open) stopDialog?.close();
    void operation(() => command("/control", { action }));
  }

  async function reconcileAttempt(id: string) {
    const result = await operation(() => command("/attempts/" + keyOf(id) + "/reconcile"));
    if (result) notify("Reconciliation requested.");
  }

  function decide(id: string, decision: "approve" | "reject") {
    void operation(() => command("/approvals/" + keyOf(id), { decision }));
  }

  function saveBudget(event: SubmitEvent) {
    event.preventDefault();
    if (budget === undefined) return;
    const micros = Math.round(Number(budget) * 1_000_000);
    if (!Number.isSafeInteger(micros) || micros < 0) {
      notify("Enter a valid workspace budget in dollars.", true);
      return;
    }
    void operation(() => command("/budgets", { scope: "workspace", targetId: snapshot?.workspace.id, limitMicros: micros }, "PUT"), "Workspace budget saved.");
  }

  async function createAgent(event: SubmitEvent) {
    event.preventDefault();
    const result = await operation(() => command("/agents", {
      name: newAgentName.trim(), role: newAgentRole.trim(), instructions: newAgentInstructions.trim()
    }), "Agent created.");
    if (result) {
      showCreateAgent = false;
      newAgentName = "";
      newAgentRole = "";
      newAgentInstructions = "";
    }
  }

  function setAgentStatus(id: string, next: string) {
    void operation(() => command("/agents/" + keyOf(id), { status: next }, "PATCH"));
  }

  function rowTime(row: Row, ...keys: string[]) {
    for (const key of keys) {
      const value = row[key];
      if (typeof value === "number" || typeof value === "string") return timestamp(value);
    }
    return "—";
  }

  function scalar(value: unknown): string {
    if (value === null || value === undefined) return "—";
    if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") return String(value);
    if (Array.isArray(value)) return value.map(scalar).join(", ");
    return Object.entries(value).map(([key, entry]) => words(key) + " · " + scalar(entry)).join("\n");
  }
</script>

{#snippet panelHeader(title: string, hint?: string)}
  <div class="panel-header">
    <div><h2>{title}</h2>{#if hint}<p>{hint}</p>{/if}</div>
  </div>
{/snippet}

{#snippet actionRow(row: Row, kind: string, subtitle: string)}
  <button class="item-row" onclick={() => inspect(kind, row)}>
    <span><strong>{label(row)}</strong><small>{subtitle}</small></span>
    <Status value={status(row)} /><ArrowUpRight size={15} aria-hidden="true" />
  </button>
{/snippet}

{#snippet installButton()}
  <button class="button primary" disabled={!dispatchAllowed || busy} onclick={installTeam}><Plus size={16} aria-hidden="true" />Install research team</button>
{/snippet}

<svelte:head><title>{snapshot ? currentPage.label + " · CHH Command Center" : "CHH Command Center"}</title></svelte:head>

{#if !snapshot}
  <main class="login-shell">
    <section class="login-panel" aria-labelledby="login-title">
      <div class="login-brand"><span class="mark"><Activity size={22} aria-hidden="true" /></span><span>CODEX HARNESS HARNESS</span></div>
      <h1 id="login-title">Command Center</h1>
      <p>Sign in to manage your agent workspace.</p>
      {#if booting}
        <div class="login-status" role="status"><Status value="connecting" /><span>Checking your workspace…</span></div>
      {:else}
        <form onsubmit={login} class="stack">
          <label for="workspace-token">Workspace access token</label>
          <input id="workspace-token" type="password" bind:value={token} autocomplete="off" spellcheck="false" placeholder="chh_…" required disabled={!available || busy} />
          <button class="button primary" disabled={!available || busy || !token.trim()}>Open workspace<ArrowRight size={16} aria-hidden="true" /></button>
        </form>
      {/if}
      {#if banner}<p class="login-error" role={fault ? "alert" : "status"}>{banner}</p>{/if}
      {#if !available && !booting}
        <div class="login-status"><Status value={connection} /><button class="text-button" onclick={reconnect}>Reconnect</button></div>
      {/if}
    </section>
  </main>
{:else}
  <div class="app-shell" class:nav-collapsed={saved.collapsed} class:mobile-open={mobileNav}>
    <a class="skip-link" href="#main-content">Skip to content</a>
    <aside class="sidebar">
      <div class="brand">
        <span class="mark"><Activity size={21} aria-hidden="true" /></span>
        <span class="brand-copy"><strong>Command Center</strong><small>CODEX HARNESS HARNESS</small></span>
      </div>
      <div class="sidebar-body">
        <div class="nav-caption">Workspace</div>
        <nav aria-label="Workspace">
          {#each navigation as item (item.id)}
            <button class="nav-item" class:selected={page === item.id} aria-current={page === item.id ? "page" : undefined} aria-label={item.label} title={item.label} onclick={() => navigate(item.id)}>
              <item.icon size={17} aria-hidden="true" /><span>{item.label}</span>
              {#if item.id === "approvals" && snapshot.approvalQueue.total}<small class="nav-count">{snapshot.approvalQueue.total}</small>{/if}
            </button>
          {/each}
        </nav>
      </div>
      <div class="sidebar-footer">
        <span class="avatar" aria-hidden="true">{snapshot.member.name.slice(0, 1).toUpperCase()}</span>
        <span class="identity"><strong>{snapshot.member.name}</strong><small>{words(snapshot.member.role)}</small></span>
        <button class="icon-button" aria-label="Sign out" title="Sign out" disabled={!available || busy} onclick={logout}><LogOut size={15} aria-hidden="true" /></button>
      </div>
    </aside>
    {#if mobileNav}<button class="mobile-scrim" aria-label="Close navigation" onclick={() => mobileNav = false}></button>{/if}
    <div class="app-content">
      <header class="toolbar">
        <div class="toolbar-left">
          <button class="icon-button mobile-menu" aria-label="Open navigation" aria-expanded={mobileNav} onclick={() => mobileNav = !mobileNav}><Menu size={20} aria-hidden="true" /></button>
          <button class="icon-button collapse-button" title={saved.collapsed ? "Expand navigation" : "Collapse navigation"} aria-label={saved.collapsed ? "Expand navigation" : "Collapse navigation"} onclick={() => saved.collapsed = !saved.collapsed}>
            {#if saved.collapsed}<PanelLeftOpen size={18} aria-hidden="true" />{:else}<PanelLeftClose size={18} aria-hidden="true" />{/if}
          </button>
          <span class="toolbar-separator"></span>
          <span class="workspace-name"><Network size={15} aria-hidden="true" />{snapshot.workspace.name || "Workspace"}</span>
          <span class="trail">/</span><span class="breadcrumb">{currentPage.label}</span>
        </div>
        <div class="toolbar-right">
          <Status value={connection} display={available ? "Live" : connection === "offline" ? "Offline" : "Reconnecting"} />
          <button class="icon-button" aria-label={saved.theme === "dark" ? "Use light theme" : "Use dark theme"} title="Switch theme" onclick={() => saved.theme = saved.theme === "dark" ? "light" : "dark"}>
            {#if saved.theme === "dark"}<Sun size={17} aria-hidden="true" />{:else}<Moon size={17} aria-hidden="true" />{/if}
          </button>
        </div>
      </header>

      <main id="main-content" class="content" tabindex="-1">
        {#if updateWorker}
          <div class="notice" role="status"><span>Application update available.</span><button class="text-button" onclick={() => { updateApplying = true; updateWorker?.postMessage({ type: "CHH_ACTIVATE" }); }}>Reload to update</button></div>
        {/if}
        {#if !available}
          <div class="notice warning" role="status"><span>Showing stale workspace data. Operational controls are disabled while disconnected.</span><button class="text-button" onclick={reconnect}><RefreshCw size={14} aria-hidden="true" />Reconnect</button></div>
        {/if}
        {#if banner}
          <div class="notice" class:warning={fault} role={fault ? "alert" : "status"}><span>{banner}</span><button class="icon-button" aria-label="Dismiss notice" onclick={() => notify("")}><X size={16} aria-hidden="true" /></button></div>
        {/if}

        <div class="page-heading">
          <div>
            <h1>{currentPage.label}</h1>
            {#if page === "overview"}<p>Agent activity, work progress, and workspace controls.</p>
            {:else if page === "conversations"}<p>Give the orchestrator an objective and follow the work it creates.</p>
            {:else if page === "organization"}<p>Inspect the teams and persistent agents in this workspace.</p>
            {:else if page === "work"}<p>Track objectives, task dependencies, and delivery.</p>
            {:else if page === "workflows"}<p>Inspect versioned definitions and their execution history.</p>
            {:else if page === "sessions"}<p>Review agent execution attempts and their operational events.</p>
            {:else if page === "approvals"}<p>Inspect the scope of proposed actions before you decide.</p>
            {:else if page === "artifacts"}<p>Inspect and download deliverables produced by the workspace.</p>
            {:else if page === "infrastructure"}<p>Inspect registered services and execution environments.</p>
            {:else if page === "knowledge"}<p>Search the knowledge records visible to your account.</p>
            {:else if page === "analytics"}<p>Measure execution outcomes and recorded usage.</p>
            {:else}<p>Manage workspace controls and spending policy.</p>{/if}
          </div>
          {#if page === "overview" || page === "settings"}
            <div class="page-actions">
              <Status value={workspaceStatus} />
              {#if owner}
                {#if ["paused", "stopped"].includes(workspaceStatus)}
                  <button class="button" disabled={!available || busy} onclick={() => control("resume")}><Play size={15} aria-hidden="true" />Resume</button>
                {:else if dispatchAllowed}
                  <button class="button" disabled={busy} onclick={() => control("pause")}><Pause size={15} aria-hidden="true" />Pause</button>
                {/if}
                <button class="button danger" disabled={!available || busy || ["stopped", "stopping"].includes(workspaceStatus)} onclick={() => stopDialog?.showModal()}><OctagonAlert size={16} aria-hidden="true" />Emergency stop</button>
              {/if}
            </div>
          {:else if page === "organization" && owner}
            <div class="page-actions">
              {#if !installedResearch}{@render installButton()}{/if}
              <button class="button" disabled={!dispatchAllowed || busy} onclick={() => showCreateAgent = !showCreateAgent}><Plus size={16} aria-hidden="true" />Create agent</button>
            </div>
          {/if}
        </div>

        {#if page === "overview"}
          {#if !installedResearch && owner}
            <div class="team-callout"><div><strong>Set up your first team</strong><span>Install the research template with planning, research, and independent review agents.</span></div>{@render installButton()}</div>
          {/if}

          <div class="metrics">
            <div class="metric"><span><Bot size={16} aria-hidden="true" />Agents</span><strong>{activeAgents.length}</strong><small>{activeAgentIds.size} executing · {activeAgents.filter((agent) => !activeAgentIds.has(agent.id)).length} idle</small></div>
            <div class="metric"><span><Workflow size={16} aria-hidden="true" />Active workflows</span><strong>{currentRuns.length}</strong><small>{runningTasks.length} running · {blockedTasks.length} blocked tasks</small></div>
            <button class="metric metric-link" onclick={() => navigate("approvals")}><span><ClipboardCheck size={16} aria-hidden="true" />Pending approvals<ArrowUpRight size={13} aria-hidden="true" /></span><strong>{snapshot.approvalQueue.total}</strong><small>Awaiting a decision</small></button>
            <div class="metric"><span><CircleDollarSign size={16} aria-hidden="true" />Confirmed spending</span><strong class:unavailable={spend === undefined}>{currency(spend)}</strong><small>{limit === undefined ? "No recorded workspace limit" : currency(limit) + " workspace limit"}</small>{#if limit !== undefined && limit > 0 && spend !== undefined}<progress aria-label="Workspace budget committed" max={limit} value={Math.min((spend ?? 0) + (reserved ?? 0), limit)}></progress>{/if}</div>
          </div>

          <div class="overview-grid">
            <section class="panel">
              <div class="panel-header"><div><h2>Operational map</h2><p>Select a team or agent to inspect it.</p></div><button class="text-button" onclick={() => navigate("organization")}>Organization<ArrowUpRight size={14} aria-hidden="true" /></button></div>
              <OrgGraph workspace={snapshot.workspace} teams={snapshot.teams} agents={snapshot.agents} {inspect} />
            </section>
            <section class="panel">
              <div class="panel-header"><div><h2>Live activity</h2><p>Recent workspace events</p></div><span class="activity-icon"><Radio size={17} aria-hidden="true" /></span></div>
              <div class="feed-scroll"><ActivityFeed events={events.slice(0, 60)} /></div>
            </section>
          </div>

          <div class="overview-grid bottom-grid">
            <section class="panel">
              <div class="panel-header"><div><h2>Current work</h2></div><button class="text-button" onclick={() => navigate("work")}>Work board<ArrowUpRight size={14} aria-hidden="true" /></button></div>
              <RecordTable rows={snapshot.objectives.slice(0, 6)} kind="objective" {inspect} context="Priority" contextFor={(row) => String(row.priority ?? "—")} empty="Objectives appear after an operator submits work." />
            </section>
            <section class="panel">
              {@render panelHeader("Workspace health")}
              <dl class="simple-list">
                <div><dt>Services healthy</dt><dd>{snapshot.services.length ? health + " / " + snapshot.services.length : "No registered services"}</dd></div>
                <div><dt>Environments</dt><dd>{snapshot.environments.length}</dd></div>
                <div><dt>Reserved spending</dt><dd>{currency(reserved)}</dd></div>
                <div><dt>Recent errors</dt><dd>{events.filter((event) => /\.failed$|\.error$/.test(event.type)).length}</dd></div>
              </dl>
            </section>
          </div>

        {:else if page === "conversations"}
          <section class="panel conversation-layout" aria-label="Conversations">
            <aside class="conversation-nav">
              <div class="panel-header"><h2>Conversations</h2><button class="icon-button" aria-label="New conversation" title="New conversation" disabled={!dispatchAllowed || !canOperate || busy} onclick={newConversation}><Plus size={17} aria-hidden="true" /></button></div>
              <div class="conversation-list">
                {#each snapshot.conversations as conversation (conversation.id)}
                  <button class:active={selectedConversation === conversation.id} class="conversation-item" onclick={() => { selectedConversation = conversation.id; text = ""; pendingRequest = undefined; }}>
                    <MessageSquare size={15} aria-hidden="true" /><span>{label(conversation)}</span>
                  </button>
                {:else}
                  <p class="muted">No conversations yet.</p>
                {/each}
              </div>
            </aside>
            <div class="thread">
              <div class="thread-header"><span class="node-icon"><Command size={17} aria-hidden="true" /></span><div><h2>{activeChat ? label(activeChat) : "Workspace orchestrator"}</h2><small>{activeChat ? "Workspace orchestrator" : "New conversation"}</small></div></div>
              <div class="thread-messages" aria-live="polite" aria-label="Conversation history">
                {#each researchMessages as message (message.id)}
                  {@const human = ["user", "human", "operator"].includes(read(message, "role", "authorType"))}
                  {@const body = read(message, "text", "content", "message")}
                  <article class="message" class:human>
                    <div class="message-avatar">{#if human}<Users size={15} aria-hidden="true" />{:else}<Command size={15} aria-hidden="true" />{/if}</div>
                    <div class="message-body">
                      <header><strong>{human ? "Operator" : read(message, "authorName", "author") || "Orchestrator"}</strong><span>{rowTime(message, "createdAt", "at")}</span></header>
                      <div class="prose">{@html markdown(body)}</div>
                      {#if read(message, "workflowId", "runId")}
                        {@const run = snapshot.runs.find((row) => row.id === read(message, "workflowId", "runId"))}
                        {#if run && !human}
                          <div class="composer-options">
                            <button class="text-button" onclick={() => inspect("run", run)}><Workflow size={15} aria-hidden="true" />Inspect workflow<ArrowUpRight size={13} aria-hidden="true" /></button>
                            <Status value={status(run)} />
                            {#each list(run, "finalArtifactIds") as deliverable (deliverable)}
                              {@const artifact = snapshot.artifacts.find((row) => row.id === deliverable)}
                              {#if artifact}<button class="text-button" onclick={() => selectArtifact(deliverable)}><FileText size={15} aria-hidden="true" />{label(artifact)}<ArrowUpRight size={13} aria-hidden="true" /></button>{/if}
                            {/each}
                          </div>
                        {/if}
                      {/if}
                      {#if read(message, "artifactId")}
                        <button class="text-button" onclick={() => selectArtifact(read(message, "artifactId"))}><FileText size={15} aria-hidden="true" />Open deliverable<ArrowUpRight size={13} aria-hidden="true" /></button>
                      {/if}
                    </div>
                  </article>
                {:else}
                  <div class="empty thread-empty">
                    <span class="node-icon"><MessageSquare size={23} aria-hidden="true" /></span>
                    <h3>{installedResearch ? "Start with an objective" : "Install the research team"}</h3>
                    <p>{installedResearch ? "Describe the outcome you need and any acceptance criteria. The workspace will track the resulting tasks and deliverables." : "The first research workflow needs the planning, research, and review agents from the template."}</p>
                    {#if !installedResearch && owner}{@render installButton()}{/if}
                  </div>
                {/each}
              </div>
              {#if canOperate}
                <form onsubmit={sendObjective} class="composer">
                  <label for="objective-message">Message the orchestrator</label>
                  <textarea id="objective-message" rows="3" maxlength="8000" bind:value={text} required disabled={!dispatchAllowed || !installedResearch || busy} placeholder="Write a briefing on how evidence provenance improves research handoffs. Cite the approved sources."></textarea>
                  <div class="composer-actions">
                    <div class="composer-options">
                      {#if snapshot.liveAvailable}
                        <label class="compact-field">Execution<select aria-label="Execution mode" bind:value={runMode} onchange={() => liveConfirmed = false} disabled={!dispatchAllowed || busy}><option value="offline">Offline fixture</option><option value="live">OpenAI live</option></select></label>
                      {/if}
                      {#if runMode === "live"}
                        <label class="check"><input type="checkbox" bind:checked={liveConfirmed} disabled={!dispatchAllowed || busy} />Confirm paid execution after approval</label>
                      {:else}
                        <label class="check"><input type="checkbox" bind:checked={reviewGate} disabled={!dispatchAllowed || busy} />Require approval</label>
                      {/if}
                    </div>
                    <button class="button primary" disabled={!text.trim() || !dispatchAllowed || !installedResearch || busy || runMode === "live" && !liveConfirmed}><Send size={15} aria-hidden="true" />Send objective</button>
                  </div>
                </form>
              {/if}
            </div>
          </section>

        {:else if page === "organization"}
          {#if showCreateAgent && owner}
            <section class="panel form-panel">
              {@render panelHeader("Create persistent agent")}
              <form onsubmit={createAgent} class="stack">
                <label for="agent-name">Name</label><input id="agent-name" bind:value={newAgentName} maxlength="150" required />
                <label for="agent-role">Role</label><input id="agent-role" bind:value={newAgentRole} maxlength="150" required />
                <label for="agent-instructions">Instructions</label><textarea id="agent-instructions" bind:value={newAgentInstructions} rows="3" maxlength="12000" required></textarea>
                <div class="page-actions"><button type="button" class="button" onclick={() => showCreateAgent = false}>Cancel</button><button class="button primary" disabled={!dispatchAllowed || busy}>Save agent</button></div>
              </form>
            </section>
          {/if}
          <div class="overview-grid">
            <section class="panel">
              {@render panelHeader("Teams and relationships")}
              <OrgGraph workspace={snapshot.workspace} teams={snapshot.teams} agents={snapshot.agents} {inspect} />
            </section>
            <section class="panel">
              {@render panelHeader("Teams")}
              {#each snapshot.teams as team (team.id)}
                {@render actionRow(team, "team", read(team, "description", "responsibilities") || list(team, "agentIds").length + " agents")}
              {:else}
                <div class="empty"><Users size={23} aria-hidden="true" /><p>No teams installed.</p></div>
              {/each}
            </section>
          </div>
          <section class="panel">
            {@render panelHeader("Agent roster")}
            <RecordTable rows={snapshot.agents} kind="agent" {inspect} context="Role" contextFor={(row) => read(row, "role") || "—"} empty="The workspace does not have any agents." />
          </section>

        {:else if page === "work"}
          <section class="panel">
            {@render panelHeader("Objectives")}
            <RecordTable rows={snapshot.objectives} kind="objective" {inspect} context="Priority" contextFor={(row) => String(row.priority ?? "—")} empty="Submit an objective from Conversations to start work." />
          </section>
          <section aria-label="Task board">
            <h2 class="section-heading">Task board</h2>
            <div class="task-board">
              {#each taskLanes as lane (lane.label)}
                {@const laneTasks = snapshot.tasks.filter((row) => lane.states.length ? lane.states.includes(status(row)) : !definedLaneStates.includes(status(row)))}
                <section class="lane" aria-label={lane.label}>
                  <header><h3>{lane.label}</h3><span>{laneTasks.length}</span></header>
                  {#each laneTasks as task (task.id)}
                    <button class="task-card" onclick={() => inspect("task", task)}>
                      <strong>{label(task)}</strong><Status value={status(task)} />
                      {#if read(task, "assignedAgentId", "agentId")}<small><Bot size={14} aria-hidden="true" />{lookup(snapshot.agents, read(task, "assignedAgentId", "agentId"))}</small>{/if}
                    </button>
                  {:else}
                    <p class="muted">No tasks</p>
                  {/each}
                </section>
              {/each}
            </div>
          </section>

        {:else if page === "workflows"}
          <section class="panel">
            {@render panelHeader("Workflow executions")}
            <RecordTable rows={snapshot.runs} kind="run" {inspect} context="Mode" contextFor={(row) => read(row, "mode") ? words(read(row, "mode")) : "—"} empty="Executions appear once an objective is submitted." />
          </section>
          <section class="panel">
            {@render panelHeader("Workflow definitions")}
            <RecordTable rows={snapshot.workflows} kind="workflow" {inspect} context="Version" contextFor={(row) => String(row.version ?? row.revision ?? "—")} empty="Installing the research team adds a versioned workflow definition." />
          </section>

        {:else if page === "sessions"}
          <section class="panel">
            {@render panelHeader("Execution attempts")}
            <RecordTable rows={sessionRows} kind="session" {inspect} context="Agent" contextFor={(row) => lookup(snapshot?.agents, read(row, "agentId", "assignedAgentId"))} empty="Attempts appear when the worker starts a task." />
          </section>

        {:else if page === "approvals"}
          {@const queue = snapshot.approvalQueue}
          {@const pages = Math.ceil(queue.total / queue.pageSize)}
          <section class="panel">
            {@render panelHeader("Pending decisions")}
            {#each pendingApprovals as item (item.id)}
              <div class="approval-row">
                <div><strong>{read(item, "target") || words(read(item, "action", "type") || "Workflow approval")}</strong><small>{read(item, "purpose", "reason") || "Review the proposed operation and its scope."}</small></div>
                <button class="button" onclick={() => inspect("approval", item)}>Inspect request<ArrowUpRight size={14} aria-hidden="true" /></button>
              </div>
            {:else}
              <div class="empty"><ClipboardCheck size={24} aria-hidden="true" /><p>No pending approvals.</p></div>
            {/each}
            {#if pages > 1}
              <div class="approval-row" aria-label="Pending approval pages">
                <p>Page {queue.page + 1} of {pages}</p>
                <button class="button" onclick={() => changeApprovalPage(queue.page - 1)} disabled={approvalPaging || !available || queue.page === 0}>Previous</button>
                <button class="button" onclick={() => changeApprovalPage(queue.page + 1)} disabled={approvalPaging || !available || queue.page + 1 === pages}>Next</button>
              </div>
            {/if}
          </section>
          <section class="panel">
            {@render panelHeader("Decision history")}
            <RecordTable rows={snapshot.approvals.filter((item) => status(item) !== "pending")} kind="approval" {inspect} context="Decision by" contextFor={(row) => read(row, "decidedBy", "reviewerId") || "—"} empty="There are no recorded decisions." />
          </section>

        {:else if page === "artifacts"}
          <section class="panel">
            {@render panelHeader("Deliverables")}
            {#each snapshot.artifacts as item (item.id)}
              <div class="approval-row">
                <div><strong>{label(item, read(item, "filename", "fileName"))}</strong><small>{read(item, "mediaType", "contentType", "mimeType") || "Artifact"} · {rowTime(item, "createdAt", "at")}</small></div>
                <button class="button" onclick={() => inspect("artifact", item)}>Inspect artifact<ArrowUpRight size={14} aria-hidden="true" /></button>
              </div>
            {:else}
              <div class="empty"><FileText size={24} aria-hidden="true" /><p>Artifacts will appear as the team produces them.</p></div>
            {/each}
          </section>

        {:else if page === "infrastructure"}
          <div class="overview-grid">
            <section class="panel">
              {@render panelHeader("Services")}
              <RecordTable rows={snapshot.services} kind="service" {inspect} context="Health" contextFor={(row) => read(row, "health") || "—"} empty="The workspace has no registered services." />
            </section>
            <section class="panel">
              {@render panelHeader("Execution environments")}
              <RecordTable rows={snapshot.environments} kind="environment" {inspect} context="Type" contextFor={(row) => read(row, "type", "kind") || "—"} empty="The workspace has no registered execution environments." />
            </section>
          </div>

        {:else if page === "knowledge"}
          <section class="panel">
            <div class="panel-header"><div><h2>Knowledge records</h2></div><label class="compact-field">Search<input type="search" aria-label="Search knowledge" bind:value={knowledgeFilter} maxlength="100" /></label></div>
            <RecordTable rows={knowledge} kind="knowledge" {inspect} context="Scope" contextFor={(row) => read(row, "scope") || "—"} empty={knowledgeFilter ? "No records match the search." : "No knowledge records are visible."} />
          </section>

        {:else if page === "analytics"}
          {@const completed = snapshot.tasks.filter((row) => status(row) === "completed").length}
          {@const successful = snapshot.runs.filter((row) => ["completed", "accepted"].includes(status(row))).length}
          {@const terminal = snapshot.runs.filter((row) => ["completed", "accepted", "cancelled", "failed"].includes(status(row))).length}
          <div class="metrics">
            <div class="metric"><span>Completed tasks</span><strong>{completed}</strong><small>{snapshot.tasks.length} recorded tasks</small></div>
            <div class="metric"><span>Workflow success rate</span><strong class:unavailable={!terminal}>{terminal ? Math.round(successful / terminal * 100) + "%" : "Unavailable"}</strong><small>{successful} of {terminal} terminal runs</small></div>
            <div class="metric"><span>Confirmed spending</span><strong class:unavailable={spend === undefined}>{currency(spend)}</strong><small>{currency(reserved)} reserved</small></div>
            <div class="metric"><span>Confirmed cost per completed task</span><strong class:unavailable={!completed || spend === undefined}>{currency(completed && spend !== undefined ? spend / completed : undefined)}</strong><small>Workspace aggregate</small></div>
          </div>
          <section class="panel">
            {@render panelHeader("Recorded usage")}
            {#if snapshot.usage.length}
              <div class="table-scroll">
                <table aria-label="Usage records">
                  <thead><tr><th scope="col">Recorded</th><th scope="col">Agent</th><th scope="col">Kind</th><th scope="col">Cost</th></tr></thead>
                  <tbody>
                    {#each snapshot.usage as item (item.id)}
                      <tr>
                        <td>{rowTime(item, "createdAt", "at")}</td><td>{lookup(snapshot.agents, read(item, "agentId") || read(snapshot.attempts.find((row) => row.id === read(item, "attemptId")), "agentId"))}</td>
                        <td>{words(read(item, "kind", "source", "status") || "unknown")}</td>
                        <td class="numeric">{currency(count(item, "actualMicros", "costMicros", "confirmedMicros", "amountMicros"))}</td>
                      </tr>
                    {/each}
                  </tbody>
                </table>
              </div>
            {:else}
              <div class="empty"><Gauge size={24} aria-hidden="true" /><p>No usage has been recorded.</p></div>
            {/if}
          </section>

        {:else if page === "settings"}
          <div class="overview-grid">
            <section class="panel">
              {@render panelHeader("Workspace budget", "Admission uses the local limit and outstanding reservations. Provider costs can settle later.")}
              <dl class="simple-list budget-reading">
                <div><dt>Confirmed spending</dt><dd>{currency(spend)}</dd></div>
                <div><dt>Reserved spending</dt><dd>{currency(reserved)}</dd></div>
                <div><dt>Current limit</dt><dd>{currency(limit)}</dd></div>
              </dl>
              {#if owner}
                <form onsubmit={saveBudget} class="budget-form">
                  <div class="stack"><label for="budget-limit">New limit (USD)</label><input id="budget-limit" type="number" step="0.000001" min="0" bind:value={budget} placeholder="0.00" required disabled={!available || busy} /></div>
                  <button class="button primary" disabled={!available || busy}>Save limit</button>
                </form>
              {/if}
            </section>
            <section class="panel">
              {@render panelHeader("Account and workspace")}
              <dl class="simple-list">
                <div><dt>Workspace</dt><dd>{snapshot.workspace.name || snapshot.workspace.id}</dd></div>
                <div><dt>Member</dt><dd>{snapshot.member.name}</dd></div>
                <div><dt>Role</dt><dd>{words(snapshot.member.role)}</dd></div>
                <div><dt>Live execution</dt><dd>{snapshot.liveAvailable ? "Configured · approval required" : "Offline fixture"}</dd></div>
              </dl>
            </section>
          </div>
          {#if owner}
            <section class="panel">
              {@render panelHeader("Workspace access")}
              {#each snapshot.members ?? [] as member (member.id)}
                <div class="approval-row">
                  <div><strong>{label(member)}</strong><small>{words(read(member, "role") || "member")}{member.revokedAt ? " · revoked" : ""}</small></div>
                  {#if read(member, "role") !== "owner" && !member.revokedAt}<button class="button danger" onclick={() => revokeMember(member)} disabled={!available || busy}>Revoke access</button>{/if}
                </div>
              {/each}
              <form class="budget-form" onsubmit={inviteMember}>
                <div class="stack"><label for="member-name">New member name</label><input id="member-name" maxlength="128" required bind:value={memberName} disabled={!available || busy} /></div>
                <div class="stack"><label for="member-role">Role</label><select id="member-role" bind:value={memberRole} disabled={!available || busy}><option value="operator">Operator</option><option value="reviewer">Reviewer</option><option value="viewer">Viewer</option></select></div>
                <button class="button primary" disabled={!available || busy}>Issue access token</button>
              </form>
              {#if newMemberToken}
                <div class="budget-form"><div class="stack"><label for="new-member-token">New access token · share securely</label><input id="new-member-token" class="mono" value={newMemberToken} readonly /></div><button class="button" onclick={() => newMemberToken = ""}>Dismiss token</button></div>
              {/if}
            </section>
          {/if}
        {/if}
      </main>
    </div>
  </div>

  <dialog class="drawer" bind:this={inspector} onclose={clearInspector} aria-labelledby="drawer-title">
    {#if selected && record}
      <div class="drawer-header">
        <div><span class="section-label">{words(selected.kind)}</span><h2 id="drawer-title">{label(record, read(record, "filename", "fileName", "action"))}</h2></div>
        <button class="icon-button" aria-label="Close detail" onclick={() => inspector?.close()}><X size={21} aria-hidden="true" /></button>
      </div>
      <div class="drawer-body">
        <div class="drawer-status"><Status value={status(record)} /><span class="mono" title="Record ID">{record.id}</span></div>

        {#if selected.kind === "artifact"}
          <div class="drawer-actions">
            <button class="button" onclick={loadPreview} disabled={!available || artifactBusy}>{artifactBusy ? "Loading preview…" : "Read preview"}</button>
            {#if available}<a class="button primary" href={artifactUrl(record.id)} download><ArrowDownToLine size={16} aria-hidden="true" />Download</a>{/if}
          </div>
          {#if artifactError}<p class="notice warning" role="alert">{artifactError}</p>{/if}
          {#if artifactText !== undefined}
            {#if /markdown|\.md$/i.test(read(record, "mediaType", "contentType", "mimeType", "name", "filename"))}
              <div class="prose artifact-prose">{@html markdown(artifactText)}</div>
            {:else}
              <pre class="artifact-preview">{artifactText}</pre>
            {/if}
          {/if}
        {/if}

        {#if selected.kind === "approval"}
          <div class="approval-scope">
            <h3>Exact requested operation</h3>
            <p>{read(record, "purpose", "reason", "description") || "Review the stored action and its arguments before approval."}</p>
            {#if record}
              {@const request = {
                action: record.action, target: record.target, objectiveId: record.objectiveId, workflowId: record.workflowId,
                taskId: record.taskId, definitionVersion: record.definitionVersion, mode: record.mode, requestedBy: record.requestedBy,
                maximumLocalReservation: currency(count(record, "maximumReservationMicroUsd"))
              }}
              <dl class="detail-list">
                {#each Object.entries(request).filter(([, value]) => value != null) as [key, value] (key)}
                  <div><dt>{words(key.replace(/([A-Z])/g, " $1"))}</dt><dd>{scalar(value)}</dd></div>
                {/each}
              </dl>
            {/if}
            {#if status(record) === "pending" && canReview}
              <div class="drawer-actions">
                <button class="button danger" onclick={() => decide(record!.id, "reject")} disabled={!available || busy}>Reject</button>
                <button class="button primary" onclick={() => decide(record!.id, "approve")} disabled={!dispatchAllowed || busy}>Approve exact operation</button>
              </div>
            {/if}
          </div>
        {/if}

        {#if selected.kind === "session" && owner && status(record) === "uncertain" && read(record, "remoteHandle")}
          <div class="drawer-actions">
            <button class="button" onclick={() => reconcileAttempt(record!.id)} disabled={!available || busy}><RefreshCw size={15} aria-hidden="true" />Reconcile remote attempt</button>
          </div>
          {#if banner}<p class="notice" class:warning={fault} role={fault ? "alert" : "status"}>{banner}</p>{/if}
        {/if}

        {#if selected.kind === "run" && currentRunStates.includes(status(record)) && canOperate}
          <div class="drawer-actions"><button class="button danger" onclick={() => operation(() => command("/runs/" + keyOf(record!.id) + "/cancel"))} disabled={!available || busy}>Cancel workflow</button></div>
        {/if}

        {#if selected.kind === "knowledge" && status(record) === "proposed" && canReview}
          <div class="drawer-actions">
            <button class="button danger" disabled={!available || busy} onclick={() => decideKnowledge(record!.id, "reject")}>Reject proposal</button>
            <button class="button primary" disabled={!available || busy} onclick={() => decideKnowledge(record!.id, "approve")}>Validate knowledge</button>
          </div>
        {/if}

        {#if selected.kind === "agent" && owner}
          <div class="drawer-actions">
            {#if status(record) === "active"}<button class="button" disabled={!available || busy} onclick={() => setAgentStatus(record!.id, "suspended")}>Suspend agent</button>{/if}
            {#if status(record) === "suspended"}<button class="button primary" disabled={!dispatchAllowed || busy} onclick={() => setAgentStatus(record!.id, "active")}>Reactivate agent</button>{/if}
            {#if status(record) !== "retired"}<button class="button danger" disabled={!available || busy} onclick={() => { if (confirm("Retire this agent? Its execution history is retained.")) setAgentStatus(record!.id, "retired"); }}>Retire agent</button>{/if}
          </div>
        {/if}

        <dl class="detail-list">
          {#each ["role", "description", "responsibilities", "objectiveId", "workflowId", "workflowVersion", "runId", "taskId", "agentId", "assignedAgentId", "version", "revision", "priority", "instructions", "model", "environment", "concurrency", "capabilities", "tools", "toolGrants", "serviceGrants", "acceptanceCriteria", "input", "output", "reviewOutcome", "review", "error", "failure", "reason", "filename", "mediaType", "source", "scope", "provenance", "content", "action", "requestedBy", "requestedById", "policy", "estimatedCostMicros", "createdAt", "startedAt", "updatedAt", "finishedAt", "completedAt", "deadlineAt", "endedAt", "number", "toolCalls", "reconciliationCount", "remoteHandle", "sha256", "bytes"] as field (field)}
            {#if record[field] !== undefined && record[field] !== null && record[field] !== ""}
              <div><dt>{words(field.replace(/([A-Z])/g, " $1"))}</dt>
                <dd>{field.endsWith("At") ? timestamp(record[field]) : field.endsWith("Micros") ? currency(count(record, field)) : field === "agentId" || field === "assignedAgentId" ? lookup(snapshot.agents, read(record, field)) : scalar(record[field])}</dd>
              </div>
            {/if}
          {/each}
        </dl>

        {#if selected.kind === "workflow" && record.definition && typeof record.definition === "object" && "steps" in record.definition && Array.isArray(record.definition.steps)}
          <h3>Definition steps</h3>
          <ol class="workflow-steps">
            {#each record.definition.steps as step}
              <li><span class="step-marker"></span><div><strong>{step.title}</strong>{#if step.needs?.length}<p class="muted">Depends on {step.needs.map(words).join(", ")}</p>{/if}{#if step.when?.length}<p class="muted">Runs when its branch condition passes</p>{/if}</div></li>
            {/each}
          </ol>
        {/if}

        {#if related.length}
          <h3>{selected.kind === "run" ? "Execution steps and outputs" : "Related records"}</h3>
          <ol class="workflow-steps">
            {#each related as item (item.kind + item.row.id)}
              <li><span class="step-marker"></span><button class="item-row" onclick={() => inspect(item.kind, item.row)}><span><strong>{label(item.row, read(item.row, "filename", "fileName"))}</strong><small>{words(item.kind)}</small></span><Status value={status(item.row)} /><ArrowUpRight size={14} aria-hidden="true" /></button></li>
            {/each}
          </ol>
        {/if}

        {#if selected.kind === "agent"}
          <div class="drawer-actions"><button class="button" disabled={!available} onclick={() => loadAgentHistory(record!.id)}>Load revision history</button></div>
          {#if agentHistory}
            <ol class="workflow-steps">
              {#each agentHistory as revision}
                <li><span class="step-marker"></span><div><strong>Revision {scalar(revision.revision)}</strong><p>{timestamp(revision.at)}</p></div></li>
              {/each}
            </ol>
          {/if}
        {/if}

        <h3>Recent events</h3>
        <ActivityFeed events={events.filter((event) => event.entityId === record?.id || event.correlationId === record?.id || event.details?.taskId === record?.id).slice(0, 20)} empty="No recent events for this record." />
      </div>
    {/if}
  </dialog>

  <dialog class="confirmation panel" bind:this={stopDialog} aria-labelledby="stop-title">
    <div class="confirmation-inner">
      <div class="stop-icon"><OctagonAlert size={25} aria-hidden="true" /></div>
      <h2 id="stop-title">Emergency stop</h2>
      <p>The control plane will block new work and request cancellation of active work. Operations with uncertain outcomes remain visible for review.</p>
      <div class="drawer-actions"><button class="button" onclick={() => stopDialog?.close()}>Keep running</button><button class="button danger" disabled={!available || busy} onclick={() => control("stop")}>Stop workspace</button></div>
    </div>
  </dialog>
{/if}
