# Platform architecture

CHH gives humans a local control plane for creating and operating persistent agents. The system supports a single trusted OS-user workspace. Access to that workspace gives access to its configuration and CLI. The runtime can later expose the same application functions through an authenticated management MCP adapter.

```mermaid
flowchart LR
    CLI[Operator CLI] --> Platform[Application functions]
    Platform --> DB[(Local SQLite)]
    Platform --> API[Managed OpenAI Agents API]
    API -->|Pending function call| Platform
    Platform --> Registry[Tool registry and grants]
    Registry --> Reference[Bundled reference procedure]
    Sandbox[Offline Docker sandbox manager] --> Docker[Docker Engine]
    Registry -. Future service adapter .-> Services[Independent Docker services]
    Platform -. Future self-hosted adapter .-> Sandbox
```

## Domain and ownership

| Concept | Owner and lifecycle |
| --- | --- |
| Workspace | Local operating boundary for agents, permissions, tools, and state. The database has a stable instance ID. |
| Agent | Local UUID, role, instructions, settings, grants, limits, environment requirements, and knowledge references. A saved OpenAI configuration is synchronized on demand. An agent can own many sessions. |
| Session | Local association and remote session ID. OpenAI owns the session’s conversation, compaction, turn history, and trace. Deletion preserves local audit metadata. |
| Environment | Execution capability selected per session. `none` is enabled. OpenAI-hosted and self-hosted are reserved environment types. The latter will use the Docker sandbox registry, with its own environment-to-container mapping. |
| Tool | Structured capability. CHH applies explicit assignment, grant, schema, timeout, and side-effect policy for application functions. |
| Service | Independently operated capability. Its health, data, secrets, and uptime are independent of any agent or session. |
| Workflow | Future coordination of agent sessions and deterministic steps. The platform will own policy and cross-session routing. Native subagents can perform scoped delegation inside a session. |

## Decisions

- **Managed runtime.** Use the official pinned TypeScript client and OpenAI’s saved agents and persisted sessions. An application-owned SDK loop would duplicate execution and context management. Start with no compute per agent because the reference use case only needs a local function. [Agents API architecture](https://developers.openai.com/api/docs/guides/agents-api/architecture)
- **SQLite and a foreground CLI.** SQLite transactions serialize application admission and tool claims across CLI processes. JSON files would need separate cross-process locking and a crash-safe operation journal. A database server and background queue would introduce an installation requirement for otherwise idle work. Built-in SQLite emits an experimental-feature warning on supported Node 22 releases. The schema uses SQLite’s `user_version`. Local settings, identities, session associations, executions, turns, tool outcomes, and lifecycle events use indexed records. Use a local disk and keep the state directory out of Docker mounts.
- **Authoritative grants.** Model requests cannot grant privileges. A fresh local check intersects the session’s offered functions with current assignments and grants before executing a handler. Native remote MCP needs its own application or server authorization before exposure, because the Agents API calls the server directly. [Function tools](https://developers.openai.com/api/docs/guides/agents-api/tools/functions) · [MCP connection origins](https://developers.openai.com/api/docs/guides/agents-api/tools/mcp)
- **Resource separation.** The sandbox manager owns per-environment containers and temporary workspaces. The future service manager will own independent Docker services. Session deletion, sandbox cleanup, and service shutdown are separate operations.

### State and recovery

The default state directory is `.chh/` in the current working directory. Set `CHH_STATE_DIR` to reuse it from another directory. Its database is `platform.sqlite`. Credentials remain in the operator environment. Local state retains instructions and operational metadata but keeps user messages in native session history. The database stores an input digest for recovery and a bounded delivery record for tool results. The bundled tool returns public data.

For a consistent backup, let CLI processes exit and copy the entire CHH state directory to an access-controlled local destination. Back up preserved sandbox workspaces and registry metadata separately while provisioning and cleanup are stopped. Restore into an empty local state directory while CHH is stopped and run `session inspect --remote` on known sessions to reconcile restored state. Remote history and deleted remote resources depend on OpenAI retention. A restored database inherits its workspace instance ID. Use only one active copy to avoid duplicate control of the same sessions.

### Services and knowledge

A service adapter contributes tool definitions through the `ServiceAdapter` contract. An operator will configure the service and grant each tool independently. The service manager design uses pinned images, configurable CPU, memory and process limits, startup and shutdown, readiness probes, dedicated volumes, private networking, and per-service credentials delivered outside bake-time image layers and the CHH database. Agent tool invocations reach a scoped host-side handler. Direct network access and service secrets stay outside the agent’s workspace. Before adding write-capable tools, require an idempotent downstream operation contract and explicit policy for updates whose outcome is unknown.

Persistent knowledge will use records owned by an agent, a role, or the organization. Records carry source, producer, date, validation state, and access policy. An experimental observation stays a draft until an authorized review accepts it as authoritative knowledge. Store knowledge separately from native sessions and temporary volumes so it survives environment or session replacement. Archetypes and onboarding can reference procedures and validated knowledge by ID.

### Reference workloads

- A software team installs planning, coding, and review agent definitions. Each implementation and review can use a separate session and isolated repository snapshot. A workflow applies the correction loop. A GitHub service exposes narrowly authorized repository operations, with deterministic guards on changes to the remote.
- A crypto research team installs a Coinbase market-data service and scoped read tools. Research agents consume historical data through these grants. Future offline backtest and paper-trading adapters persist experiments and apply deterministic risk limits. This milestone has no trading or financial-account capabilities.

## Roadmap

1. General-purpose managed runtime with the environment-free CLI.
2. Persistent identities, session discovery, and deterministic tool authorization.
3. Independent Docker service provisioning and scoped adapters.
4. Secure self-hosted Agents API environments with controlled egress and restricted credentials.
5. Native or application-managed scheduling and event-driven research.
6. Persistent knowledge with provenance, review, and access controls.
7. Reusable agent archetypes and onboarding from validated templates.
8. Multi-agent workflows across persistent identities.
9. Conversational organization management over authenticated application functions.
10. Operational dashboard with live state and usage visualization.
11. Software development organization with guarded repository operations.
12. Cryptocurrency research and paper-trading organization.

Check the supported native contract before implementing each stage. Project-scoped tracing, webhook delivery, scheduled session execution, native subagents, and managed MCP provide starting points. Local work admission must be applied by additional remote scheduling controls before autonomous execution is enabled. [Agents API overview](https://developers.openai.com/api/docs/guides/agents-api/overview) · [Scheduled automations](https://developers.openai.com/api/docs/guides/agents-api/sessions/automations)
