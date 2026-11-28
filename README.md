# Codex Harness Harness

CHH is a local-first command center for persistent agent teams. Create a workspace, assign a team an objective, and follow tasks, approvals, reviews, and deliverables while a background worker runs independently of the browser.

The bundled research team runs entirely offline by default. It uses three distinct agent identities to plan a research brief, collect evidence from bundled procedure sources, and independently review the draft. The first review rejects an incomplete draft. A bounded correction produces a validated brief and a structured evidence file.

## Start Command Center V2

Requires Docker Engine with Compose V2.

```sh
docker compose up --build -d --wait
docker compose exec -T command-center node dist/src/v2/cli.js owner
```

Open http://127.0.0.1:4780 and sign in with the token printed by the second command. Treat the owner token as a password. In **Conversations**, install the research team and submit an objective such as “Compare how provenance and comparable conditions affect an evidence review.” Return to **Work**, **Workflows**, or **Sessions** to follow the run. The accepted report and evidence appear in **Artifacts**.

```sh
docker compose down
```

The named volume preserves work across restarts. See the [operator guide](docs/v2-operator.md) for the complete offline demonstration, access management, backups, and the explicitly authorized live option.

For local development with frontend hot reload, use `npm run dev:v2` after installing both sets of dependencies. See the [developer guide](docs/v2-developer.md) for setup.

## Verify offline

```sh
npm ci --ignore-scripts
npm test
npm run demo:offline:v2
npm run test:v2-compose
npm run test:v2-services
npm ci --prefix console-v2 --ignore-scripts
npm run frontend:verify
npm run frontend:build
```

Use Node 24 for the V2 development workflow. Run `npm test` from Windows, Linux, or WSL2. The Docker CLI test uses a POSIX shell fixture and skips on Windows. The V1 sandbox commands and real sandbox integration tests require a non-root Linux or WSL2 shell. The offline and Compose demonstrations use local fixtures with zero paid calls.

## Guides

- [Operator guide](docs/v2-operator.md)
- [Architecture and persistence](docs/v2-architecture.md)
- [Developer guide](docs/v2-developer.md)
- [Security and governance](docs/v2-security.md)
- [Remaining-work roadmap](docs/v2-roadmap.md)
- [Independent Docker service manager](docs/docker-services.md)

V1 uses a separate SQLite database and deployment. Its [Command Center guide](docs/command-center.md), [Agents API lifecycle and CLI](docs/agents-api-lifecycle.md), [original architecture](docs/platform-architecture.md), and [offline sandbox commands](docs/sandbox-security.md) remain available.
