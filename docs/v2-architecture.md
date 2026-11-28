# CHH V2 architecture

```mermaid
flowchart LR
  Operator --> Console[Svelte PWA]
  Console -->|REST and SSE| API[Control plane]
  API --> Store[(Local SQLite)]
  Worker[Durable worker] --> Store
  Worker --> Artifacts[Local artifact files]
  Worker -->|Explicit live approval| Agents[OpenAI Agents API]
  Host[Host service provisioner] --> Engine[Docker Engine]
```

## Authority and persistence

SQLite is the source of truth for organizations, workspaces, hashed credentials, human membership, team membership, agent revisions, objectives, workflow definitions and runs, dependencies, approval gates, attempts, budgets, usage and events. Work persists independently of conversations. The initial V2 migration creates a separate database under `CHH_STATE_DIR`; V1 data and interfaces retain their own lifecycle. The runtime creates its tables transactionally. The API and worker share a local disk and use WAL. Keep the database off network filesystems.

A runtime handler has a pinned task and agent configuration, scoped upstream artifact references, a bounded tool guard, and an execution deadline. The stable agent ID preserves its identity across config revisions, teams, and attempts. Team templates create distinct persistent identities. Steps can schedule parallel dependency branches, conditional gates, independent validation and correction without changing the core runtime. Applications register approved deterministic handlers. Live providers remain optional.

The API owns authenticated human authority. It translates requests into structured application operations and persists decisions with actor and entity references. Reference conversational management interprets each submitted message as an objective for the installed team. It never treats model text as authorization or as proof of task completion.

## Execution and recovery

An immediate SQLite transaction chooses a ready task, checks its agent and scopes, reserves applicable budget, and sets a lease on a new attempt. SQLite serializes claims across worker connections. Per-attempt fencing prevents a previous owner from completing after lease loss. Running workers renew leases at bounded intervals. Local deterministic failures have bounded backoff. Before the first paid turn can be sent, the worker records a durable local session binding. An interrupted attempt without that binding releases its reservation and can retry. Once the binding exists, the worker reconciles the same operation. Unknown external results retain reservations and continue to block a claim on the affected agent.

Workflows pin a definition version and record every attempted transition. A planner can update only its assigned downstream placeholders. Independent review validates the stored artifact using a different identity. The DAG bounds correction and uses explicit success outputs with artifact references. Pause closes admission. Emergency stop requests active cancellation and keeps the workspace closed while any active operation remains unknown.

The provider adapter reuses the pinned TypeScript client's managed saved agents, durable session state, native event streaming, persisted items, and turn cancellation. The local worker owns the business workflow. The live adapter uses environment-free sessions and retains the evidence submitted with each bound attempt for reconciliation. Native hosted and self-hosted capabilities require separate verified adapters. [Agents API architecture](https://developers.openai.com/api/docs/guides/agents-api/architecture) · [Provider errors and recovery](https://developers.openai.com/api/docs/guides/agents-api/errors)

## Events and files

Workspace-qualified event IDs support pagination and replay. SSE delivers bounded batches, verifies session validity, and signals a reset when the cursor falls outside retention. A short database read transaction creates each coherent snapshot. One static build serves the browser. The service worker caches application assets and avoids API responses.

Artifacts have immutable metadata and opaque server-generated file IDs with checksums and ownership. Workers receive only their dependency artifact references. Application routes serve only scoped attachment downloads. The Docker service provisioner runs on the operator host with config-driven resources, no application route to Docker, and its own lifecycle.

## Portability

The V2 application ships as a small Compose deployment with a separate worker. Static assets can be used with S3 and CloudFront when requests are routed to a compatible same-origin API. A remote rollout must configure TLS, trusted proxy authorities, cookie security, durable storage, and worker coordination. SQLite and local files are the implemented storage choices.
