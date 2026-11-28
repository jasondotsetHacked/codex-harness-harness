# Independent Docker services

CHH includes a host-only service provisioner for trusted, operator-installed Docker profiles. These containers have their own names, health, logs, and optional volumes. An agent or session can end while the service continues running.

## Install a profile

Build CHH, then put this example in a local `services.json` file. Replace the workspace name with your workspace identifier when managing a workspace's services. The example runs an offline Node service and demonstrates the health check and lifecycle commands.

```json
{
  "workspace": "local-research",
  "services": [
    {
      "id": "catalog",
      "image": "node:24.19.0-bookworm-slim@sha256:a9f5f7c91a432850b2a8a7797adf5eadb6c733ceed61167806cee7ea7fbc29df",
      "command": ["node", "-e", "console.log('ready'); setInterval(() => {}, 1000)"],
      "healthCommand": "node --version",
      "cpus": 0.5,
      "memoryMiB": 128,
      "pids": 64,
      "restart": "unless-stopped"
    }
  ]
}
```

```sh
node dist/src/v2/infra-cli.js services.json status
node dist/src/v2/infra-cli.js services.json start catalog
node dist/src/v2/infra-cli.js services.json logs catalog 30
node dist/src/v2/infra-cli.js services.json stop catalog
```

Run these commands from the host with an authorized Docker context. The control plane and execution worker have neither a Docker socket mount nor a service provisioning endpoint. Keep the profile under operator control. An image controls its own entry point and receives the files and resources declared by its profile. Only install trusted images and reference each by digest. [Docker Engine security](https://docs.docker.com/engine/security/) · [Pin base image versions](https://docs.docker.com/build/building/best-practices/#pin-base-image-versions)

Use `dependsOn` to name prerequisite profiles in the same file. CHH checks for cycles and unknown dependencies before issuing Docker commands. Prerequisites must pass their health check before CHH starts the dependent container. Stop dependents first. Without a health check, a running container is treated as ready. An image's built-in health check applies unless the profile overrides it.

The default restart policy is `unless-stopped`. Use `"restart": "no"` for a service requiring an explicit start after a Docker restart. The provisioner reuses a healthy running container when start is requested again and inspects Docker before any mutation. [Docker restart policies](https://docs.docker.com/engine/containers/start-containers-automatically/)

## Storage and secret access

Set `"persistent": true` to mount a service-specific local volume at `/var/lib/chh-service`. Prepare this path in your pinned image with ownership for the declared service user. The default user is `1000:1000`, and the profile can select another non-root numeric user. Stopping and starting a service retains the volume. Back up the data with your Docker volume procedure while the service is stopped.

If a service needs a private file, set `CHH_SERVICE_SECRETS_DIR` to an operator-owned directory and list the file names in `secrets`. Each name maps to a read-only file under `/run/secrets/` for that container. Use mode 0600 on Linux and an equivalent private ACL on Windows. The service user needs read access. The provisioner exposes status for these services and leaves log inspection to the operator's Docker session to reduce accidental disclosure. [Docker Compose secrets](https://docs.docker.com/compose/how-tos/use-secrets/)

Every profile runs without network access, with a read-only root filesystem, all Linux capabilities dropped, privilege escalation disabled, and CPU, memory, process, and log limits. Inter-service dependencies express readiness. Service-to-service connections, remote integrations, and access from agents require a separately implemented and explicitly granted application adapter. [Docker none network driver](https://docs.docker.com/engine/network/drivers/none/) · [Docker resource constraints](https://docs.docker.com/engine/containers/resource_constraints/)

## Reconcile and repair

Run `status` after an interrupted call or Docker restart. Status is derived directly from Docker and distinguishes missing, unrelated, and drifted containers. The provisioner refuses mutations against a container whose ownership or current configuration cannot be verified.

Each start or stop records a request and outcome in a private workspace audit file in `.chh/service-manager/`, or under `CHH_SERVICE_STATE_DIR` if set. Use a single host state directory for all operators of a workspace. If a process is interrupted, review the audit and observed Docker state before attempting another mutation. If the workspace lock remains, verify that no provisioner is active and that the affected Docker operation has settled before removing that individual empty lock directory.

To change a service definition, stop its dependents, then stop the service with the existing profile. Verify its full container ID and ownership labels in Docker, and remove that specific stopped container. Keep the named volume if the replacement should continue using its data. Start with the new profile and verify health and data. Update Docker restart-policy changes in the profile and repeat this process.

Run the automated real-Docker service test after building CHH.

```sh
npm run build
node --test dist/test/v2-infra-docker.integration.js
```
