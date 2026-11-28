# Managed Agents API lifecycle

CHH uses `client.beta.agents` from OpenAI’s TypeScript client. The client supplies the API’s beta header. The application authenticates to the official API endpoint using an operator-supplied project key. SDK logging is disabled. CHH records normalized lifecycle events and error codes. The local database and normal logs omit raw protocol envelopes and secrets. Explicit history inspection displays the saved remote conversation and should be treated as sensitive.

## Native and application responsibilities

| Capability | CHH integration |
| --- | --- |
| Saved agents | Map a stable local identity to a native saved agent on first use. Edits to the saved configuration affect new sessions. |
| Session settings | Create with the local configuration snapshot and initial input for `none`. Native session updates allow independent tools, model, reasoning effort, and service tier. Change instructions by starting a new session. |
| Turns and history | Post input events and use a session-scoped cancel event for an active turn. Retrieve session state, saved items, and turns separately from observing their live events. |
| Function tools | Retrieve current required actions, claim and authorize the call locally, then submit `agent.session.input.tool_result` with its `turn_id` and `call_id`. |
| MCP and delegation | The API supports managed HTTP MCP and environment-origin HTTP or stdio MCP. Native subagents delegate within a session. The milestone enables application functions only. |
| Scheduling | The API supports automations for new or existing sessions and separate invocation records. CHH requires explicit CLI submission in this milestone. |
| Observability | Use Platform traces and best-effort token usage. Inspect reported session spend in USD cents. Missing readings are unknown. The native session budget is best effort and may be exceeded. |
| Environments | The API supports `none`, OpenAI-hosted compute, and self-hosted executor connections. CHH enables `none`. Docker’s offline lifecycle is available separately. |

[Configuration](https://developers.openai.com/api/docs/guides/agents-api/configuration) · [Functions](https://developers.openai.com/api/docs/guides/agents-api/tools/functions) · [Multi-agent](https://developers.openai.com/api/docs/guides/agents-api/multi-agent) · [Observability](https://developers.openai.com/api/docs/guides/agents-api/observability)

## Turn execution

```mermaid
sequenceDiagram
    participant User as CLI
    participant DB as Local SQLite
    participant API as Agents API
    participant Tool as Authorized tool
    User->>API: Subscribe to session events
    User->>DB: Reserve the logical submission
    User->>API: Submit input with persistent idempotency key
    API-->>User: Root turn and required action
    User->>DB: Claim the pending call and check grants
    User->>Tool: Invoke with validated arguments
    User->>DB: Record the outcome
    User->>API: Submit tool result
    API-->>User: Root turn terminal event
```

New sessions stream from the creation request. A continuation subscribes before submission. CHH requires the session to be idle and serializes local work admission to avoid accidentally steering an active turn. Use one writer for each remote session. Other API clients sharing that session can race the CLI because input and cancel events are session-scoped.

A terminal root turn can complete, fail, or cancel. Session status, Docker status, and individual subagent outcomes are tracked separately from that result. A completed turn can contain a rejected or failed tool call. Follow the call outcome as well as the turn when verifying work.

## Recovery

- After a connection loss, CHH subscribes again before retrieving saved turns and matching the local submission against its saved input item. Saved items recover final answers and pending actions. The live stream has no missed-event replay. Use `session watch` or `session inspect --history` for later inspection. [Event recovery](https://developers.openai.com/api/docs/guides/agents-api/sessions/events#how-to-recover-a-disconnected-stream)
- If a creation response is lost, use the saved local session ID with `session inspect --remote` or `session watch`. CHH can bind a unique remote session using its metadata. When no unique match exists, local state preserves the unresolved operation. Inspect the OpenAI project before deciding to start a different session. An ambiguous message submission is never automatically posted again.
- If a session settings update is interrupted, inspect remote status first. If CHH still shows the update as unresolved, explicitly reissue the same settings to finish it.
- A function executes only for a live required action. Repeated notifications use the durable call claim. A saved result can be redelivered using the same key if its action remains pending. An interrupted handler with an uncertain outcome must be inspected and the turn cancelled if necessary. CHH preserves the claim and avoids invoking the handler again.
- `chh stop` persists a gate on new work across CLI processes. Work admitted before the gate closed can still run. An observer can continue servicing already-admitted work. `session cancel` requests remote cancellation and verifies the resulting turn state. A successful HTTP response means acceptance. Watch or inspect the turn for the outcome. Session deletion is explicit and separate from cancellation. [Input events](https://developers.openai.com/api/reference/resources/beta/subresources/agents/subresources/sessions/subresources/events/methods/create)
- A future scheduler must gate new local work and explicitly pause remotely owned schedules. Local stop alone cannot control a remote automation, and pausing a schedule cannot cancel a turn that has already started. [Scheduled automations](https://developers.openai.com/api/docs/guides/agents-api/sessions/automations)
