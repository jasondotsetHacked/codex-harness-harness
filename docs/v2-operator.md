# CHH V2 operator guide

## Install and start

Install Docker with Compose V2 and run these commands from the repository root.

```sh
docker compose up --build -d --wait
docker compose exec -T command-center node dist/src/v2/cli.js owner
```

Sign in at http://127.0.0.1:4780 with the printed token. The server exchanges it for an HttpOnly browser session. Keep the token in a password manager. The CLI can rotate it and invalidate existing owner sessions.

```sh
docker compose exec -T command-center node dist/src/v2/cli.js owner --rotate
docker compose exec -T command-center node dist/src/v2/cli.js owner --workspace lab --name "Research lab"
```

Each workspace has its own owner and data. Sign out before switching tokens. The owner can invite operator, reviewer, and viewer members in **Settings** or through the membership API. Owners administer identities, budgets, membership and workspace controls. Operators submit and cancel work. Reviewers decide approvals. Viewers inspect workspace work. Conversation transcripts are limited to the author and workspace owner. Objective descriptions and execution metadata remain workspace-visible.

Use `CHH_PUBLIC_PORT` to choose a different loopback port. Use a Compose project name with `-p` for an independent deployment. Leave the bind address local unless you implement a secure deployment boundary appropriate to your environment.

## Reproduce the offline reference workflow

1. Sign in as the owner. In **Conversations** install the research team. Inspect the three identities under **Organization**.
2. Submit an objective through the conversation. Select the approval option to exercise the approval gate. In **Approvals**, inspect the exact objective, workflow version, and execution mode, then approve it. Pending decisions are listed oldest first, with paging for longer queues.
3. Open **Workflows** or **Mission Control**. Follow planning, collection, first review rejection, correction and final review acceptance. The planner creates bounded structured tasks. The reviewer reads the persisted draft, identifies missing comparison evidence, and validates the corrected draft.
4. Close the browser after approving and revisit the URL. SQLite owns the workflow state, so progress continues. The browser reconnects to events and requests a fresh snapshot.
5. Inspect the final Markdown and JSON deliverables, associated attempts, agent revisions, and usage. Offline fixture work carves out small admission reservations and records zero provider cost.
6. In your workspace budget settings, use a zero limit and submit another objective. Observe its blocked task with the budget reason. Restore the limit to continue. Pause blocks new objectives and queued claims while active work can finish.
7. Use emergency stop while another objective is active. Follow cancellation progress through the workspace status. Queued jobs wait and the active job receives cancellation. Resume as owner after the status becomes stopped. If an external attempt remains unresolved, the workspace remains closed to new admissions until the attempt is safely resolved.

The automated Compose acceptance test covers this scenario, including an interrupted worker process, a restart of the application, event reconnection, download authorization, rejection/correction, and workspace controls.

```sh
npm run test:v2-compose
```

For visible manual inspection, use the ordinary Compose project. A restart of `command-center` does not interrupt the worker. Restarting the worker during an offline step lets the runtime reclaim safely after its lease expires or after graceful relinquishment. Enable no live provider during a crash demonstration.

```sh
docker compose restart command-center
docker compose restart execution-worker
docker compose ps
docker compose logs --tail 80 command-center execution-worker
```

## Explicit live execution

Start by completing the offline demo. Live V2 currently uses the Agents API for drafting and correction with the same approved bundled evidence. Planning and independent review remain deterministic. Verify the chosen project model and restricted key have access to managed agents and sessions. See the [Agents API quickstart](https://developers.openai.com/api/docs/guides/agents-api/quickstart).

Put an existing project key in a protected file outside the checkout, with read access for the worker's mapped UID. Set `CHH_OPENAI_KEY_FILE` to the file path in your Compose environment. Optionally set `CHH_MODEL` before installing the team or revise the research agent's model via the owner API. After authorizing paid execution, set `CHH_ENABLE_LIVE=1` and run the live overlay.

```sh
docker compose -f compose.yaml -f compose.live.yaml up --build -d --wait
```

Set a positive workspace limit. Select live mode, explicitly confirm the submission, and approve the exact request in the inbox. Each live step reserves one US cent and sets that per-session best-effort provider limit. The provider spend value is floored to whole cents. CHH retains the reservation and records provider usage metadata when exact cost is unavailable. The provider may report additional or delayed consumption. Live cancellation and billing require project validation before use beyond a bounded smoke test.

Turn off the live overlay only after its live sessions have settled. Otherwise a worker without provider access cannot reconcile them.

```sh
docker compose -f compose.yaml -f compose.live.yaml down
docker compose up -d --wait
```

## Shutdown, backup, restore, and upgrades

Run `docker compose down` for a normal shutdown. Avoid `down -v` unless you intend to remove the workspace. Take backups when all writers are stopped. Copy the complete V2 data volume, including database sidecars, the artifact directory, and any `provider-v2` records, to access-controlled storage. The default volume is project-prefixed and is named `workspace-v2` in Compose. Verify which volume is mounted before copying.

For example, use the deployed image as a local helper to write a tar stream. The commands below use shell syntax that preserves binary stdout.

```sh
docker compose stop
docker compose run --rm -T --no-deps --entrypoint tar command-center -C /var/lib/chh -cf - . > chh-v2-backup.tar
```

To restore, start with an empty, isolated Compose project volume. Keep writers stopped and extract the archive with the same image. Run verification on the restored copy before using it.

```sh
docker compose -p chh-restored run --rm -T --no-deps --entrypoint tar command-center -C /var/lib/chh -xf - < chh-v2-backup.tar
```

Choose an unused loopback port if the original project is still running. A restored volume includes credentials and provider bindings, so rotate its owner token if necessary. Run only one active copy of a workspace tied to live provider sessions.

Before upgrading, stop writers and back up. Build and start the new version with `docker compose up --build -d --wait`. Review schema and release notes before rolling back an upgraded database. V1 and V2 deployments are separate. Existing V1 records stay accessible through the V1 configuration and are not imported by V2.

## Troubleshooting

| Symptom | Action |
| --- | --- |
| Worker unavailable | Inspect `docker compose ps` and worker logs. The worker should share the V2 data volume with the API. |
| Budget block | Compare the workspace, team, agent, objective and workflow reservations with their configured limits. A session budget applies to each new attempt. |
| Access denied | Check workspace identity and role. Rotate the owner token via the local CLI if required. |
| Events interrupted | The UI marks state stale and disables writes while disconnected. Reconnection recovers from the latest snapshot and durable cursor. |
| Unresolved provider operation | Keep live access enabled, inspect the attempt and provider activity, and allow bounded reconciliation. For a known handle, request another bounded check from the attempt. Investigate in the project dashboard if a handle cannot be matched. An uncertain submission is never resubmitted automatically. |
| Offline app shell | Install through the browser where supported. Cached assets allow the shell to open. Sign in and reconnect to fetch operational data. |
