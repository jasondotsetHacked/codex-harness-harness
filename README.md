# Codex Harness Harness

CHH is a local-first control plane for persistent AI agents. The managed [OpenAI Agents API](https://developers.openai.com/api/docs/guides/agents-api/overview) runs the agent and keeps its session context. CHH manages agent identity, tool permissions, execution records, and local operating controls. Research, software development, analysis, and business workloads can share the same platform.

## Docker Command Center

Open a browser workspace with orchestrator chat, agent and session inspection, human approvals, and role, tool, and shared source grants. Docker Compose gives each workspace independent state and an offline tool worker. See the [Command Center guide](docs/command-center.md) for setup, a walkthrough, and the isolation boundaries.

## Setup

Use Node.js 22.16 or later. On Windows, run from a non-root WSL2 shell and put the checkout on the Linux filesystem. Enable Docker Desktop's WSL integration for sandbox commands. The environment-free agent runtime and offline API tests need no Docker engine.

```bash
npm ci --ignore-scripts
npm run build
npm run chh -- doctor
```

The examples use `npm run chh --`. After building, run `npm link` from a user-writable npm installation if you prefer the standalone `chh` command. Run sandbox commands from the checkout that contains `sandboxes.config.json`.

## Research agent

Run the offline demonstration first. It exercises the real TypeScript client's HTTP and SSE contract against a local fixture and uses a real SQLite database.

```bash
npm run demo:offline
```

For managed execution, supply an existing restricted project key as `OPENAI_API_KEY` in your shell. The key needs `api.agents.read`, `api.agents.write`, and `api.responses.write`. Choose a managed Agents API model available to your project. Local agent and tool commands work before you configure a key. [Agents API quickstart](https://developers.openai.com/api/docs/guides/agents-api/quickstart)

```bash
npm run chh -- tool list
npm run chh -- agent create --name Researcher --role "Research methods" \
  --instructions "Use lookup_reference when asked for a research procedure." \
  --model gpt-6.1-terra --tool lookup_reference --permission reference.read

# Substitute the local IDs printed by the preceding commands.
npm run chh -- session create <agent-id> --message "Use lookup_reference to find the provenance procedure."
npm run chh -- agent list
npm run chh -- session list --agent <agent-id>
npm run chh -- session send <session-id> --message "Summarize the procedure in one sentence."
npm run chh -- session inspect <session-id> --history
npm run chh -- session watch <session-id>
# From a second terminal while a turn is active.
npm run chh -- session cancel <session-id>
npm run chh -- session delete <session-id> --yes
```

The `none` environment requires initial input, so creation also runs the first turn. Each CLI command is a separate process. `--message-file -` reads a task from stdin. `session inspect` reads local operation records, `--remote` refreshes remote status, and `--history` also retrieves OpenAI-managed items. `Ctrl+C` stops observation. Reattach with `session watch` to handle any pending function calls, or use `session cancel` to request remote cancellation.

Use `agent inspect`, `agent configure`, and `agent disable` to manage persistent identities. Configuration changes apply to future sessions by default. Use `session configure` to change supported session settings such as `--model`, `--effort`, `--tier`, or the assigned `--tool` set. `--clear-tools` removes session tools. Use `chh stop` and `chh resume` to persistently close or reopen local work admission.

The optional live smoke test creates billable OpenAI resources and attempts to clean them up. Its session budget is 25 cents and the provider enforces it on a best-effort basis. Set `CHH_DEMO_MODEL` to override the example model.

```bash
npm run demo:live -- --confirm-live
```

## Offline Docker sandboxes

```bash
npm run sandbox:setup
npm run sandbox:doctor
npm run sandbox:smoke -- coder
npm run chh -- sandbox list
npm run chh -- sandbox inspect <environment-id>
npm run chh -- sandbox logs <environment-id>
npm run chh -- sandbox reconcile
npm run chh -- sandbox cleanup <environment-id>
```

The sandbox manager supplies isolated offline compute. Connected self-hosted sessions and managed hosted execution are future milestones. See [sandbox security and recovery](docs/sandbox-security.md).

## Development

Run `npm test` from non-root Linux or WSL2. Run `npm run test:docker` after `npm run sandbox:setup` to exercise the real engine. CI uses the committed lockfile for both suites. Normal tests make zero paid API calls.

- [Architecture, state, service contracts, and roadmap](docs/platform-architecture.md)
- [Agents API integration and operational recovery](docs/agents-api-lifecycle.md)
- [Sandbox security and dependency updates](docs/sandbox-security.md)
