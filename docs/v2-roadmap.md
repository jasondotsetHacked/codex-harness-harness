# Remaining work

The first milestone is a durable multi-agent research workflow. The runtime generalizes its local coordination while the shipped production-facing workload remains deliberately bounded.

| Area | Shipped | Next |
| --- | --- | --- |
| Conversation | Authenticated workspace conversations that create durable research objectives and correlate events and artifacts | General model-backed orchestration with typed management proposals, individual conversations, and safe continuation |
| Organization | Workspace roles, team membership, versioned archetypes, stable agent identities and revisions | A user-authored team template registry, delegation policy, service grants, and selective agent context |
| Runtime | Atomic claims, leases, branching, independent review, retries, approval, cancellation, recovery and bounded offline schedules | Broader workflow authoring, evaluation cases, event-triggered work, richer resource quotas, and support for conclusively resolving unknown handles |
| Providers | Environment-free live reference adapter, tested with the pinned SDK against local HTTP and SSE fixtures | Authorized project smoke test, exact billing settlement where available, hosted and restricted self-hosted environments, native subagents |
| Infrastructure | Hardened Compose, existing offline sandbox, separate host Docker service provisioner | Scoped service integration with runtime, infrastructure inventory and authorized lifecycle controls |
| Knowledge | Workspace records with explicit review, revision and provenance | Scope-specific agent retrieval, authoritative procedure composition and proposal tooling |
| Console | Live mission control, conversations, work and agent views, approvals, infrastructure health, event timeline and artifact download | Full policy settings, visual workflow editor, long-history pagination beyond snapshots, richer analytics and multi-workspace navigation |
| Deployment | Static PWA build and local persistent storage | Same-origin remote hosting, TLS/SSO, object storage, backup automation, and migration from V1 |

The recommended next milestone is a bounded live validation of the existing adapter, followed by the authorized orchestration tools that let operators create and manage durable work through conversation. Add hosted or self-hosted compute only after its execution and cancellation contract is validated.
