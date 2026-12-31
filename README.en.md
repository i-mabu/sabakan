# sabakan

[日本語](README.md) | [English](README.en.md)

A toolkit for running your own servers (VPS, home servers, etc.) with
browser-based monitoring and management, plus self-monitoring and
first-response actions by the server itself. Written in TypeScript +
Bun; both components ship as single binaries with no runtime dependencies.

| Component | Role | Details |
|---|---|---|
| **sabakan-portal** | A unified management portal (Web UI + API) showing multiple hosts on one screen. One per host; hosts reference each other via peer settings | [packages/portal](packages/portal/README.md) |
| **sabakan-guard** | A self-monitoring agent that detects anomalies and performs first-response actions (restart, log truncation, etc.) and notifications. Run every minute by a systemd timer (not resident) | [packages/guard](packages/guard/README.md) |

> **⚠️ Security premise (read first)**
>
> sabakan-portal has **no login authentication**. It is meant to be used
> only where it is reachable from a trusted network (recommended: inside
> a Tailscale tailnet). **Never expose it directly to a public network
> (the internet).** Defaults are safe-sided (`127.0.0.1` bind, dangerous
> features all disabled, guard actions opt-in), but if you enable
> features and run as root, anyone who can reach it can perform
> root-equivalent operations. See [SECURITY.en.md](SECURITY.en.md) for details.

## Division of roles

- **Portal is for seeing and operating**: metrics history, service
  status, logs, files, web terminal, deploys, a settings GUI, bulk
  operations across all hosts, and more.
- **Guard is for watching and responding**: declarative checks detect
  process stops, connection loss, resource pressure, log bloat, HTTP
  non-response, certificate expiry, inode exhaustion, listening ports,
  and systemd timers, then notify and (only when opted in) take
  first-response actions.
- Guard writes state to `state.json` / `events.jsonl`, and portal
  displays it **read-only** (home guard display, timeline integration).
  Actions are executed only by guard, avoiding double implementation.
  During dry-run operation, verdicts alone can be shown via a dedicated
  state output (`dryRunStateDir`).

## Architecture

```mermaid
flowchart TB
    browser["Browser<br/>(trusted network only)"]
    webhook["Webhook notifications<br/>(Discord / Slack / generic)"]
    subgraph hostA["host-a"]
        portalA["sabakan-portal :8800"]
        stateA[("state.json / events.jsonl")]
        guardA["sabakan-guard<br/>(systemd timer, 1 min)"]
        guardA -->|write| stateA
        stateA -->|read| portalA
    end
    subgraph hostB["host-b"]
        portalB["sabakan-portal :8800"]
        stateB[("state.json / events.jsonl")]
        guardB["sabakan-guard<br/>(systemd timer, 1 min)"]
        guardB -->|write| stateB
        stateB -->|read| portalB
    end
    subgraph hostC["host-c"]
        portalC["sabakan-portal :8800"]
        stateC[("state.json / events.jsonl")]
        guardC["sabakan-guard<br/>(systemd timer, 1 min)"]
        guardC -->|write| stateC
        stateC -->|read| portalC
    end
    browser -->|"HTTP / SSE / WebSocket<br/>(optional Tailscale Serve HTTPS)"| portalA
    browser --> portalB
    browser --> portalC
    portalA <-->|"peer API"| portalB
    portalB <-->|"peer API"| portalC
    portalA <-->|"peer API"| portalC
    guardA --> webhook
    guardB --> webhook
    guardC --> webhook
    portalA -.->|"update artifact distribution<br/>/updates/ (optional, one host suffices)"| portalB
    portalA -.-> portalC
```

- Portals show each other's summaries, guard state, and logs across
  hosts via the peer API. No central server is needed; every host is
  visible from any host's portal.
- Guard runs independently on each host and keeps detecting, acting,
  and notifying even if portal is down.
- Browser access assumes a trusted network; features that need HTTPS
  (such as Web Push) use HTTPS via Tailscale Serve.
- The self-update source can be a public URL (such as GitHub Releases)
  or `/updates/<filename>` served by one portal via
  `updateArtifactsDir` (fully inside the private network, with SHA-256
  verification on the receiving side).

## Quick start

Prerequisites: Linux (x86_64); [Bun](https://bun.sh) is needed to build
(not at runtime). Depending on what you monitor, systemd / pm2 /
iproute2 (`ss`) are used.

```bash
# Build both packages (dist/sabakan-portal, dist/sabakan-guard)
bun run build

# --- portal ---
sudo install -m 0755 packages/portal/dist/sabakan-portal /usr/local/bin/sabakan-portal
sudo mkdir -p /etc/sabakan /var/lib/sabakan/portal
sudo cp packages/portal/hosts/host-a.example.toml /etc/sabakan/portal.toml
sudoedit /etc/sabakan/portal.toml        # edit for your environment
sudo install -m 0600 packages/portal/deploy/env.example /etc/sabakan/portal.env
sudo cp packages/portal/deploy/sabakan-portal.service /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now sabakan-portal

# --- guard (first verify verdicts with dry-run) ---
sudo install -m 0755 packages/guard/dist/sabakan-guard /usr/local/bin/sabakan-guard
sudo mkdir -p /etc/sabakan /var/lib/sabakan/guard
sudo cp packages/guard/examples/guard.example.toml /etc/sabakan/guard.toml
sudoedit /etc/sabakan/guard.toml         # edit for your environment
sudo install -m 0600 packages/guard/deploy/env.example /etc/sabakan/guard.env
sudo /usr/local/bin/sabakan-guard run --config /etc/sabakan/guard.toml --dry-run
sudo cp packages/guard/deploy/sabakan-guard.service packages/guard/deploy/sabakan-guard.timer /etc/systemd/system/
sudo systemctl daemon-reload
sudo systemctl enable --now sabakan-guard.timer
```

Run guard in dry-run for a few days to verify its verdicts, then set
`dryRun = false`, and only after further observation enable actions
with `actions.enabled = true`.
To link portal and guard, add the following to the portal config:

```toml
[guard]
stateDir = "/var/lib/sabakan/guard"
# During dry-run operation, match dryRunStateDir with the guard side
# dryRunStateDir = "/var/lib/sabakan/guard-dry-run"
# dryRun = true
```

Each package's README and example configs are the authoritative source
for configuration details. For migration from the old names
(server-portal / server-guard), see
[docs/migration-to-sabakan.md](docs/migration-to-sabakan.md).

## Development

This is a monorepo, but each package has its own `package.json` /
`bun.lock`. Both packages can be verified together from the root.

```bash
bun run install:all   # install dependencies for both packages
bun run typecheck     # type-check both packages
bun run test          # test both packages
bun run build         # build both binaries
bun run check-public  # check for personal infrastructure info / secrets
bun run verify        # all of the above
```

## Releases

Pushing a `vX.Y.Z` tag makes GitHub Actions build both binaries
(`sabakan-portal-linux-x64` / `sabakan-guard-linux-x64`) and
`SHA256SUMS` and attach them to the Release. See
[docs/release.md](docs/release.md) for the procedure.
Portal's self-update feature can use these artifacts only when the
source URL and SHA-256 are declared in the config (with no declaration,
nothing is fetched).

## License

[MIT](LICENSE)
