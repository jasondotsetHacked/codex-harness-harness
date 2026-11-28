const $ = (id) => document.getElementById(id);
const nav = [...document.querySelectorAll("nav button")];
let state, page = "chat", sending = false;
let token = sessionStorage.getItem("chh-access") ?? "";

function node(tag, text, cls) {
  const el = document.createElement(tag);
  if (text !== undefined) el.textContent = text;
  if (cls) el.className = cls;
  return el;
}
function button(text, run, cls) {
  const el = node("button", text, cls);
  el.type = "button";
  el.onclick = async () => {
    el.disabled = true;
    try { await run(); } catch (error) { notice(error.message); }
    finally { el.disabled = false; }
  };
  return el;
}
function notice(text) {
  $("notice").textContent = text ?? "";
  $("notice").hidden = !text;
}
async function request(path, body, stream = false) {
  const headers = { Authorization: "Bearer " + token };
  if (body !== undefined) headers["Content-Type"] = "application/json";
  const response = await fetch("/api/" + path, {
    method: body === undefined ? "GET" : "POST", headers, body: JSON.stringify(body)
  });
  if (!response.ok) throw new Error((await response.json()).error);
  return stream ? response.body : response.json();
}
const labelFor = (id) => state.agents.find((agent) => agent.id === id)?.name ?? id;
const nameOf = (id) => state.members.find((member) => member.id === id)?.name ?? id;
const display = (text) => text ? text.replaceAll("_", " ") : "Unknown";
const time = (date) => new Date(date).toLocaleString();
const pending = () => state.proposals.filter((p) => p.status === "pending").length;
const owner = () => state.member.role === "owner";
const canChat = () => owner() || state.member.role === "operator";
const canReview = () => owner() || state.member.role === "reviewer";
const workers = () => state.agents.filter((agent) => agent.id !== state.orchestrator).map((agent) => [agent.id, agent.name]);

async function refresh() {
  state = await request("workspace");
  $("identity").textContent = state.member.name;
  $("role").textContent = display(state.member.role);
  $("workspace-id").textContent = state.instance.slice(0, 8);
  $("workspace-status").textContent = state.stopped ? "Paused" : "Ready";
  $("workspace-status").dataset.paused = String(state.stopped);
  $("pause").hidden = !owner();
  $("pause").textContent = state.stopped ? "Resume submissions" : "Pause submissions";
  $("pending-count").textContent = pending() || "";
  nav.find((b) => b.dataset.page === "access").hidden = !owner();
  nav.find((b) => b.dataset.page === "chat").hidden = !canChat();
  nav.find((b) => b.dataset.page === "approvals").hidden = state.member.role === "viewer";
  if (nav.find((b) => b.dataset.page === page).hidden) page = "agents";
  show(page);
}
function show(next) {
  page = next;
  for (const el of nav) {
    const selected = el.dataset.page === page;
    $(el.dataset.page).hidden = !selected;
    if (selected) {
      el.setAttribute("aria-current", "page");
      $("page-title").textContent = el.firstChild.textContent.trim();
    } else el.removeAttribute("aria-current");
  }
  if (page === "chat" && !sending) showChat();
  if (page === "approvals") showApprovals();
  if (page === "agents") showAgents();
  if (page === "access") showAccess();
}
for (const el of nav) el.onclick = () => { notice(); show(el.dataset.page); };
$("refresh").onclick = () => { void refresh().catch((error) => notice(error.message)); };
$("pause").onclick = async () => {
  try { await request("settings/control", { stopped: !state.stopped }); await refresh(); }
  catch (error) { notice(error.message); }
};

function bubble(role, content) {
  const item = node("div", undefined, "bubble " + role);
  item.append(node("small", role === "human" ? "You" : "Main orchestrator"));
  const body = node("p", content);
  item.append(body);
  $("messages").append(item);
  $("messages").scrollTop = $("messages").scrollHeight;
  return body;
}
function chatControls() {
  const disabled = sending || state.stopped || !state.apiAvailable;
  $("message").disabled = disabled;
  $("chat-form").querySelector("button").disabled = disabled;
  if (!sending) $("chat-status").textContent = state.stopped ? "New work is paused."
    : state.apiAvailable ? "Agent actions follow the workspace approval policy." : "Start with the live Compose override to connect the Agents API.";
}
function showChat() {
  $("messages").replaceChildren();
  if (!state.chat.length) {
    $("messages").append(node("p", "Ask the orchestrator to create an agent, delegate a task, or show available agents.", "empty"));
  }
  for (const message of state.chat) bubble(message.role, message.text);
  chatControls();
}
$("chat-form").onsubmit = async (event) => {
  event.preventDefault();
  const message = $("message").value.trim();
  if (!message || sending || state.stopped) return;
  notice();
  sending = true;
  chatControls();
  $("message").value = "";
  $("messages").querySelector(".empty")?.remove();
  bubble("human", message);
  const answer = bubble("assistant", "");
  $("chat-status").textContent = "Starting turn…";
  try {
    const stream = await request("chat", { message }, true);
    let buffer = "";
    function eventLine(line) {
      if (!line) return;
      const data = JSON.parse(line);
      if (data.type === "chat.error") throw new Error(data.message);
      if (data.type === "text") answer.append(document.createTextNode(data.text));
      if (data.type === "turn.answer" && !answer.textContent) answer.textContent = data.summary;
      if (data.type === "chat.outcome") {
        $("chat-status").textContent = "Turn " + display(data.result.status);
        if (data.result.status !== "completed") notice("Turn " + display(data.result.status) + ". Open Agents and sessions to inspect or reconnect.");
      } else if (!["text", "turn.answer"].includes(data.type)) {
        $("chat-status").textContent = data.summary ?? data.type.split(".").at(-1).replaceAll("_", " ");
      }
      $("messages").scrollTop = $("messages").scrollHeight;
    }
    for await (const chunk of stream.pipeThrough(new TextDecoderStream())) {
      buffer += chunk;
      const lines = buffer.split("\n");
      buffer = lines.pop();
      lines.forEach(eventLine);
    }
    eventLine(buffer);
  } catch (error) { notice(error.message); }
  finally {
    sending = false;
    await refresh().catch((error) => notice(error.message));
  }
};

function card(title) {
  const el = node("article", undefined, "panel");
  el.append(node("h2", title));
  return el;
}
function showApprovals() {
  const entries = [...state.proposals].reverse();
  $("requests").replaceChildren(...entries.map((entry) => {
    const panel = card(display(entry.action));
    const group = node("div", undefined, "stack");
    group.append(node("div", display(entry.status) + " · " + time(entry.createdAt)),
      node("small", "Requested by " + nameOf(entry.requestedBy)));
    for (const [key, value] of Object.entries(entry.input)) {
      group.append(node("small", key === "agentId" ? "Agent" : key));
      group.append(key === "agentId" ? node("p", labelFor(value)) : node("pre", value));
    }
    if (entry.decidedBy) group.append(node("small", "Decided by " + nameOf(entry.decidedBy)));
    if (entry.result) group.append(node("p", entry.result));
    if (entry.sessionId) group.append(button("Inspect session", async () => { show("agents"); await inspect(entry.sessionId); }));
    if (entry.status === "pending" && canReview()) {
      const comment = state.policy.separateReviewer && entry.requestedBy === state.member.id;
      if (!comment) group.append(button("Approve", () => decide(entry.id, "approve"), "primary"));
      else group.append(node("small", "Requires a different reviewer."));
      group.append(button("Deny", () => decide(entry.id, "deny")));
    }
    panel.append(group);
    return panel;
  }));
  if (!entries.length) $("requests").append(node("p", "No requests yet.", "empty"));
}
async function decide(id, decision) {
  notice(decision === "approve" ? "Submitting approved action…" : undefined);
  try {
    const result = await request("approvals", { id, decision });
    notice(result.status === "needs_attention" ? result.result : undefined);
  } finally { await refresh(); }
}
function row(name, description, action) {
  const el = node("div", undefined, "row");
  const title = node("div");
  title.append(node("strong", name), node("small", description));
  el.append(title);
  if (action) el.append(action);
  return el;
}
function showAgents() {
  $("agent-list").replaceChildren(...state.agents.map((agent) => row(agent.name,
    agent.status + " · " + agent.model.model + " · " + (agent.toolIds.join(", ") || "No tools"))));
  if (!state.agents.length) $("agent-list").append(node("p", "No visible agents.", "empty"));
  $("session-list").replaceChildren(...[...state.sessions].reverse().map((session) => row(
    labelFor(session.agentId), session.id + " · " + (session.deleted ? "Deleted" : display(session.remoteStatus ?? "local")),
    button("Inspect", () => inspect(session.id)))));
  if (!state.sessions.length) $("session-list").append(node("p", "No sessions yet.", "empty"));
}
async function inspect(id) {
  const endpoint = "sessions/" + id;
  const data = await request(endpoint);
  const panel = $("session-detail");
  const actions = node("div", undefined, "header-actions");
  if (data.controls) {
    actions.append(button("Reconnect", async () => {
      notice("Reconnecting to the active turn…");
      try {
        const result = await request(endpoint + "/watch", {});
        notice("Turn " + display(result.status));
      } finally { await inspect(id); }
    }), button("Request remote cancellation", async () => {
      const result = await request(endpoint + "/cancel", {});
      notice(result.accepted ? "Cancellation request accepted. Inspect the turn status to confirm." : "No active turn to cancel.");
      await inspect(id);
    }, "warn"));
  }
  if (data.historyAllowed) actions.append(button("Load conversation history", async () => {
    const result = await request(endpoint + "/history", {});
    panel.querySelector(".history")?.remove();
    panel.append(node("pre", JSON.stringify(result.history ?? [], null, 2), "history"));
  }));
  actions.append(button("Close", () => { panel.hidden = true; panel.replaceChildren(); }));
  panel.replaceChildren(node("h2", "Session details"), node("p", id, "detail"), actions);
  const overview = node("div", undefined, "rows");
  overview.append(row(display(data.session.remoteStatus ?? "local"), data.session.model.model +
    " · " + data.session.environment.type + " environment"));
  if (data.session.spend) overview.append(row("Session spend", data.session.spend.consumed +
    " / " + data.session.spend.limit + " USD cents"));
  for (const turn of data.turns.slice(-8)) overview.append(row("Turn " + display(turn.status), turn.id));
  for (const tool of data.tools.slice(-8)) overview.append(row(tool.toolId,
    tool.success === undefined ? display(tool.status) : tool.success ? "Succeeded" : tool.error ?? "Failed"));
  panel.append(overview);
  const metadata = { session: data.session, turns: data.turns, tools: data.tools, executions: data.executions,
    recentEvents: data.events.slice(-25) };
  const raw = node("details");
  raw.append(node("summary", "Execution records and events"), node("pre", JSON.stringify(metadata, null, 2)));
  panel.append(raw);
  panel.hidden = false;
  panel.scrollIntoView({ block: "nearest" });
}

function field(label, tag = "input", value = "") {
  const wrapper = node("label", label);
  const input = node(tag);
  if (tag !== "select") input.value = value;
  wrapper.append(input);
  return { wrapper, input };
}
function select(label, values, value) {
  const result = field(label, "select");
  for (const [id, text] of values) {
    const option = node("option", text);
    option.value = id;
    result.input.append(option);
  }
  if (value !== undefined) result.input.value = value;
  return result;
}
function checks(title, options, active) {
  const group = node("div", undefined, "checks");
  group.append(node("small", title));
  const inputs = options.map(([id, text]) => {
    const label = node("label");
    const check = node("input");
    check.type = "checkbox"; check.value = id; check.checked = active.includes(id);
    label.append(check, document.createTextNode(text));
    group.append(label);
    return check;
  });
  if (!inputs.length) group.append(node("small", "No available entries."));
  return { group, selected: () => inputs.filter((input) => input.checked).map((input) => input.value) };
}
function form(panel, items, text, save) {
  const element = node("form", undefined, "stack");
  const submit = node("button", text, "primary");
  element.append(...items, submit);
  element.onsubmit = async (event) => {
    event.preventDefault();
    submit.disabled = true;
    notice();
    try { await save(); } catch (error) { notice(error.message); }
    finally { submit.disabled = false; }
  };
  panel.append(element);
}
async function save(section, value) {
  const result = await request("settings/" + section, value);
  await refresh();
  return result;
}
function showAccess() {
  const policy = card("Approval policy");
  const keys = ["create_agent", "run_agent", "disable_agent"];
  const modes = [["review", "Require approval"], ["allow", "Allow automatically"], ["blocked", "Block"]];
  const rules = keys.map((key) => select(display(key), modes, state.policy[key]));
  const separation = checks("Reviewer independence", [["different", "Require a different person to approve"]], state.policy.separateReviewer ? ["different"] : []);
  form(policy, [...rules.map((rule) => rule.wrapper), separation.group], "Save policy", () => save("policy", {
    ...Object.fromEntries(keys.map((key, index) => [key, rules[index].input.value])),
    separateReviewer: separation.selected().length > 0
  }));

  const roles = card("Workspace members");
  for (const member of state.members) {
    roles.append(row(member.name, member.revoked ? "Revoked" : display(member.role)));
    if (!member.revoked && member.role === "operator") {
      const scope = checks("Agent access", workers(), member.agents);
      form(roles, [scope.group], "Save access", () => save("member-access", { id: member.id, agents: scope.selected() }));
    }
    if (!member.revoked && member.role !== "owner") {
      roles.append(button("Revoke " + member.name, async () => {
        if (confirm("Revoke access for " + member.name + "?")) await save("member-access", { id: member.id, revoke: true });
      }, "warn"));
    }
  }
  const name = field("Member name");
  const role = select("Role", [["operator", "Operator"], ["reviewer", "Reviewer"], ["viewer", "Viewer"]]);
  const grant = checks("Initial operator grants", workers(), []);
  form(roles, [name.wrapper, role.wrapper, grant.group], "Issue access token", async () => {
    const result = await save("member", { name: name.input.value, role: role.input.value, agents: grant.selected() });
    const box = node("div", undefined, "panel");
    const secret = field("Copy this token to the member. It is shown once.", "input", result.token);
    secret.input.readOnly = true;
    box.append(secret.wrapper, button("Hide token", () => box.remove()));
    $("access-panels").prepend(box);
    secret.input.focus();
    secret.input.select();
  });

  const tools = card("Agent tool grants");
  const newAgent = field("New agent name");
  const instructions = field("Instructions", "textarea");
  form(tools, [newAgent.wrapper, instructions.wrapper], "Create agent as owner", () => save("agent", {
    name: newAgent.input.value, instructions: instructions.input.value
  }));
  for (const [id, label] of workers()) {
    const agent = state.agents.find((candidate) => candidate.id === id);
    const options = checks(label, state.tools.map((tool) => [tool.id, display(tool.id)]), agent.toolIds);
    form(tools, [options.group], "Save tools", () => save("agent-access", { id, toolIds: options.selected() }));
  }
  if (!workers().length) tools.append(node("p", "Create a worker agent from the Orchestrator page to assign tools.", "empty"));

  const sources = card("Shared text sources");
  for (const source of state.sources) {
    const grants = checks(source.name, workers(), source.agents);
    form(sources, [grants.group], "Save source grants", () => save("source-access", { id: source.id, agents: grants.selected() }));
  }
  const sourceName = field("New source name");
  const body = field("Source text", "textarea");
  body.input.rows = 4;
  const access = checks("Agent grants", workers(), []);
  form(sources, [sourceName.wrapper, body.wrapper, access.group], "Add local source", () => save("source", {
    name: sourceName.input.value, body: body.input.value, agents: access.selected()
  }));
  const audit = card("Recent access and policy changes");
  for (const entry of [...state.audit].reverse()) {
    audit.append(row(display(entry.section), nameOf(entry.actor) + " · " + time(entry.at)));
  }
  if (!state.audit.length) audit.append(node("p", "No changes recorded.", "empty"));
  $("access-panels").replaceChildren(policy, roles, tools, sources, audit);
}

async function login() {
  await refresh();
  sessionStorage.setItem("chh-access", token);
  $("login").hidden = true;
  $("app").hidden = false;
  $("token").value = "";
}
function logout() {
  token = "";
  state = undefined;
  sessionStorage.removeItem("chh-access");
  $("login").hidden = false;
  $("app").hidden = true;
  $("messages").replaceChildren();
  $("requests").replaceChildren();
  $("access-panels").replaceChildren();
  $("session-detail").replaceChildren();
  $("session-detail").hidden = true;
  $("message").value = "";
  $("token").focus();
}
$("logout").onclick = () => { logout(); location.reload(); };
$("login-form").onsubmit = async (event) => {
  event.preventDefault();
  token = $("token").value.trim();
  try { await login(); }
  catch (error) { logout(); $("login-status").textContent = error.message; }
};
if (token) login().catch((error) => { logout(); $("login-status").textContent = error.message; });
