# Legacy Docker Command Center (V1)

The [Command Center V2 operator guide](v2-operator.md) covers the default deployment.

A V1 Compose project is one workspace. It has its own local web app, SQLite volume, account tokens, network, and Unix socket to its tool worker. The worker has Docker network mode none. It receives only text explicitly supplied to its search handler. It has no access to SQLite, OpenAI credentials, host files, or a Docker daemon. The application container connects to the OpenAI Agents API for model execution. The browser listens on a loopback port on the host.

## Start the console

Use Docker Desktop in Linux container mode with Docker Compose. The example project name is research. From this checkout in PowerShell:

~~~powershell
$env:CHH_PUBLIC_PORT = '4780'
docker compose -f compose.v1.yaml -p research up --build -d --wait
docker compose -f compose.v1.yaml -p research exec -T command-center node dist/src/command-owner.js
~~~

Open [the Command Center](http://127.0.0.1:4780) and enter the owner token shown by the second command. This token grants full browser access to this workspace. Keep it private. The database stores its hash. To invalidate a lost token, run the same command with --rotate. The Docker operator can always reset access.

Without a key you can create local agent definitions, grant tools and sources, invite members, and configure approvals. Chat is unavailable until you connect the managed API. In Access and policy, create a worker directly as the owner if you want to try the local controls first.

## Connect the Agents API

Use an existing authorized OpenAI API key file. Keep it outside the build context and ensure the container user (UID 1000 on Linux) can read it. Compose mounts the file in only the command-center service. The file must contain the key alone. See [Docker Compose secrets](https://docs.docker.com/compose/how-tos/use-secrets/) and [Agents API access](https://developers.openai.com/api/docs/guides/agents-api/quickstart).

~~~powershell
$env:CHH_OPENAI_KEY_FILE = 'C:\path\outside-the-repo\openai-api-key.txt'
docker compose -f compose.v1.yaml -f compose.v1.live.yaml -p research up -d --wait
~~~

This restarts the command center with the key, retaining the workspace volume and owner token. Set CHH_MODEL before starting the workspace if your OpenAI project needs a different supported model. Sending chat or approving a worker run can use paid API capacity. Each new managed session has a 25 USD cent spend limit. Set separate project keys if you also want to separate provider access and billing across workspaces.

1. In Orchestrator, ask “Create a worker named Researcher that uses approved sources and cites them by name.”
2. Open Approvals and inspect the requested action. Approve it to create the local record.
3. In Access and policy, grant Researcher search_shared_source and add a harmless text source named Notes. Grant Researcher access to Notes as a separate setting.
4. Return to Orchestrator and ask “Have Researcher search Notes for the word provenance, and summarize the matching lines.”
5. Review the proposed worker run. After approval, open its session details to see turn and tool outcomes. Load conversation history to read the worker's response.

Restart the Compose project and reopen the console to see saved local agents, approvals, and session associations. The OpenAI service owns remote conversation history.

## Roles and approvals

| Role | Capability |
| --- | --- |
| Owner | Full workspace controls. Manages member tokens, agent tool grants, source grants, approval rules and the pause switch. |
| Operator | Chats privately with the orchestrator and can request runs for assigned agents. Can control its own sessions. |
| Reviewer | Inspects and decides approval requests. Sees execution metadata. |
| Viewer | Sees session metadata. |

The orchestrator gets two management tools. One lists the current human's visible agents. The other requests a create, run, or disable action. The server identifies the human from the session association and checks their current role on each call. Create and disable require the owner. Run requires the owner or an operator with that agent grant. An approval never gives the original requester a wider role or agent scope.

Each action can require review, run automatically, or be blocked. Review is the default. The owner can require a second person to approve. The reviewer sees the exact requested action and arguments. Only the proposed action is executed, and a second approval cannot repeat it. Automatic delegation can start at most one worker session per orchestrator turn. Approved operations that were interrupted or whose result is uncertain remain visible for inspection rather than being replayed automatically.

The owner can pause new submissions. Use the session's cancellation control for an active remote turn and check its final status. If a browser disconnects, the server keeps observing within its request time limit. Use Reconnect to check or continue watching.

Agent tool grants and source grants are separate. The search tool only returns excerpts from the requested source if both grants are present. Treat a member who can run an agent as someone who can receive data that agent is allowed to read. Revoking a grant applies to future tool calls. Excerpts already delivered to a remote session can remain in its history. Use non-sensitive sources until you are comfortable with this boundary.

## Multiple workspaces

Use a different project name and host port for each instance:

~~~powershell
$env:CHH_PUBLIC_PORT = '4781'
docker compose -f compose.v1.yaml -p development up -d --wait
docker compose -f compose.v1.yaml -p development exec -T command-center node dist/src/command-owner.js
~~~

Open [the second workspace](http://127.0.0.1:4781). Each token works with its issuing workspace. Use the right project name and port when recreating or restarting an instance. The Docker daemon and host are trusted across projects. Use a separate Docker host or VM if the workspaces are administered by mutually untrusted people. Separate project names create separate Compose resources. [Docker Compose project names](https://docs.docker.com/compose/how-tos/project-name/)

Use docker compose -f compose.v1.yaml -p research down to stop and remove its containers while retaining the database. Back up the named project volume while the command center is stopped. Store backups privately because they contain local conversations, source text and credential hashes. Restoring a volume restores its member token hashes and remote session references. The live key file is backed up or rotated separately. Removing Compose volumes explicitly deletes local workspace data. Remote sessions have their own lifecycle.

## Scope of the first version

The managed model runs in OpenAI's Agents API. The Docker worker performs a fixed, bounded search operation without shell or network access. The existing offline Docker coding sandbox CLI remains separate. The browser does not yet launch self-hosted Codex executors, schedule work or enable arbitrary service access. A self-hosted executor integration needs its own scoped connection credential and a narrow, independently managed Docker provisioner, without giving the browser control plane access to the Docker socket.

Local roles and bearer tokens are meant for a loopback deployment on a trusted host. A shared network deployment would need TLS, an identity provider and a separate threat model.

## Verification

Run npm test in a non-root Linux or WSL2 environment. The command center test uses a local Agents API fixture for streaming, role gates, approvals and source scope. Run npm run test:command-compose to build two test-owned Docker projects and verify volumes, access tokens, sandbox settings, restart persistence and the worker socket. The Compose test cleans up its own projects and makes no model calls.
