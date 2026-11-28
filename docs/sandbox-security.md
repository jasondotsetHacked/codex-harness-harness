# Sandbox security and recovery

The local operator runs Docker through the CLI. Workloads run as a non-root Linux UID/GID with `--network none`, a read-only root filesystem, all capabilities dropped, no-new-privileges, and CPU, memory, and PID ceilings. Temporary space is limited. The per-run workspace is the only host bind. The coder profile mounts it writable and the reviewer profile mounts it read-only. Docker sockets, host home directories, SSH keys, and the application’s OpenAI key stay outside the sandbox.

Docker daemon access is privileged. Run the CLI as the trusted operator in a non-root Linux or WSL2 shell. The Docker engine and local sandbox registry are trusted. Containers help isolate workloads and still share the host kernel.

## Ownership

CHH verifies the full immutable container ID, managed labels, profile, session and environment hashes, and workspace bind before removal. New launches also have a unique marker kept outside the mounted workspace. Legacy registry entries can be used if their full ID, labels, and mount agree. Startup rollback verifies ownership before removing anything. If Docker cannot verify removal, CHH preserves the workspace.

## Recovery

1. Run `chh sandbox reconcile` to list registered resources, unregistered launches, untracked workspaces, lock ages, incomplete writes, and flagged Docker containers. The command leaves these resources in place.
2. Use `chh sandbox inspect <environment-id>` to check the associated container and workspace. Retry `chh sandbox cleanup <environment-id>` for an unwanted, verified registered container. If the container is missing, CHH keeps the workspace and registry for manual review.
3. Linux lock records distinguish a known running process from an old boot, exited process, or reused PID. An old-style or foreign lock can report `unknown`. Stop other CHH processes using that workspace and verify no host is provisioning or cleaning the environment. Move the individual lock directory to a backup path outside `.chh-state` only after that verification, then reconcile again.
4. For an orphan or missing container, compare its reconcile report, Docker inspection, the registry, and the launch marker in `.chh-ownership`. Keep any workspace you cannot attribute. After preserving needed files and confirming no container references the workspace mount, the operator can archive the individual stale registry or marker and remove its workspace. Use the verified full ID for manual Docker removal of an attributed orphan. Avoid broad cleanup commands.

## Dependency updates

Update Node package versions in a branch, regenerate the lockfile with `npm install --ignore-scripts`, and verify `npm ci --ignore-scripts` and `npm test`. To update the Docker base, inspect the intended official multi-platform image with `docker buildx imagetools inspect` and update the digest in the Dockerfile. Check the Codex executor release and pin an explicit package version. Rebuild and run the real Docker integration test before merging. Debian packages are installed from the image’s configured repositories during the build and may receive updates between builds. The build context excludes workspace files and credentials. [Docker image pinning](https://docs.docker.com/build/building/best-practices/#pin-base-image-versions)

## Connected executor design

A future self-hosted adapter will use the native environment ID and connection information issued by the Agents API. It will provision a verified Docker sandbox and run `codex exec-server` with isolated egress through an externally enforced allowlist for the documented HTTPS registration and WebSocket endpoints. Keep egress disabled for local sandbox profiles until escape, DNS, and policy tests pass. Give the executor its own restricted environment key through a controlled delivery channel. Keep the application key on the host. Environment credentials must stay out of image layers, command arguments, Docker metadata, state records, and logs. Test how the executor exposes its environment before enabling untrusted workloads. [Self-hosted sandboxes](https://developers.openai.com/api/docs/guides/agents-api/environments/self-hosted) · [Sandbox lifecycle](https://developers.openai.com/api/docs/guides/agents-api/environments/lifecycle)
