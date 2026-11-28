# CHH V2 developer guide

Use Node 24 and start from the repository root.

```sh
npm ci --ignore-scripts
npm ci --prefix console-v2 --ignore-scripts
npm run dev:v2
```

Open `http://localhost:5173` and sign in with the owner token printed on the first launch. Use that same address on later launches to retain your browser session. The launcher starts Vite with frontend hot reload, the API on `127.0.0.1:4781`, and the offline worker. It saves workspace data under `.chh/dev-v2` between runs. Stop with Ctrl+C and rerun after backend changes to rebuild the API and worker. If you lose the token, stop the launcher and run `npm run dev:v2 -- --rotate-owner` to issue a new one and invalidate existing sessions.

Set `CHH_DEV_PORT`, `CHH_PORT`, or `CHH_STATE_DIR` before launching to override the frontend port, API port, or workspace directory. Use a separate state directory for each concurrently running instance.

## Verification

Use Docker Compose for deployment parity and service lifecycle checks.

```sh
npm run demo:offline:v2
npm run frontend:verify
npm run frontend:build
npm run test:v2-compose
npm run test:v2-services
npm --prefix console-v2 exec -- playwright install chromium
npm --prefix console-v2 run test:browser
```

The full suite `npm test` runs on Windows, Linux, and WSL2. From a non-root Linux or WSL2 shell, build the V1 sandbox image with `npm run sandbox:setup`, then run `npm run test:docker` to verify its real Docker behavior. No test command needs a project key.

## Application boundaries

- `src/v2/store.ts` owns persistence, transaction boundaries, file metadata, credentials, accounting and workspace events.
- `src/v2/control.ts` owns authenticated human operations shared by the REST adapter. After validating HTTP context, `src/v2/server.ts` passes the authenticated member into these operations. Cross-process clients can use a workspace bearer token outside the browser.
- `src/v2/runtime.ts` owns workflow definitions, state transitions, dependency checks, claim fencing, retries, cancellation and recovery. `worker.ts` is the daemon entry point.
- `src/v2/reference.ts` owns the research-specific template, tool access and validators. `live.ts` adapts the same scoped research steps to the pinned Agents API.
- `src/v2/infra.ts` owns independent Docker service profiles. It is restricted to the host CLI.
- `console-v2` is the Svelte and Vite static application. Keep state and permissions authoritative on the server.

## HTTP interface

Use `/api/v2`. Send `Content-Type: application/json` and `X-CHH-Action: 1` with mutations. Authenticate with the browser session or `Authorization: Bearer <workspace-token>`. The browser fetches `GET /snapshot`, then opens `GET /events?after=<cursor>`. An expired cursor returns a stream reset that requires fetching a fresh snapshot. Use the zero-based `approvalPage` snapshot parameter to page pending approvals from oldest to newest. The `approvalQueue` field gives the current page, page size, and total pending count. The `approvals` field includes that page and up to 200 recent decisions. `GET /events/history` accepts `after`, `type`, and a bounded `limit`.

| Operation | Route |
| --- | --- |
| Exchange token | `POST /auth/login` |
| Install research team | `POST /teams/research` |
| Create or revise agents and teams | `POST /agents`, `PATCH /agents/:id`, `POST /teams`, `PATCH /teams/:id` |
| Publish an archetype version | `POST /archetypes` with an ID, next version, and configuration defaults |
| Inspect agent revisions | `GET /agents/:id/history` |
| Submit a research objective | `POST /conversations`, then `POST /conversations/:id/messages` with text and requestId |
| Install reusable deterministic workflow | `POST /workflows` with an immutable workflow definition |
| Start a workflow directly | `POST /objectives` with title, description, workflowKey, agentIds by slot and requestId |
| Decide workflow gate | `POST /approvals/:id` with approve or reject |
| Control execution | `POST /runs/:id/cancel`, `POST /control`, `POST /attempts/:id/reconcile` for known unresolved handles |
| Schedule offline work | `POST /schedules`, `PATCH /schedules/:id`, `GET /schedules/:id/history` |
| Set budgets | `PUT /budgets` with scope, targetId where required, and limitMicros |
| Knowledge proposals | `POST /knowledge`, `POST /knowledge/:id/decision` |
| Members | `POST /members`, `DELETE /members/:id` |
| Download artifact | `GET /artifacts/:id/content` |

Schedules accept an objective with explicit assignments and a due time in epoch milliseconds. Recurring schedules require a finite occurrence count, with a default of 30 and a minimum one-minute interval. The worker coalesces missed occurrences after downtime and uses the pinned workflow version. Use the same approval flag as for direct work.

For work creation, keep the same request ID and body when retrying. The server returns the same work IDs. Treat SSE as a refresh signal and the snapshot as authoritative.

## Add an execution handler

Register a trusted StepHandler under a fixed identifier in the worker. Validate structured output and publish files through the attempt result. Check supported input sizes, cancellation, lease-loss, and timeout behavior. For paid or otherwise consequential external operations, persist the local operation record and checkpoint its identifier under the current lease immediately before submitting. A claim with no checkpoint is eligible for a bounded retry. Once checkpointed, reconcile the same operation after transport failures. Never add a fallback that retries an unknown submission. Gate each tool call via the step context and keep tool permissions bound to the current identity and step. Deploy and test handlers alongside their registered definitions.
