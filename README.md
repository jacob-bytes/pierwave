# PierWave

**English** | [简体中文](README.zh-CN.md)

A Rust control plane for Xray: a master, an agent on every host, and a web UI. Agents dial **out** to the
master, so servers behind NAT never expose an inbound management port. Configuration is shipped as desired
state and converged locally; master and agent are each a single binary.

![Overview: traffic trends, protocol mix and top servers](docs/images/readme/en/overview.png)

## What it solves

Running Xray on a few hosts is rarely about installing Xray. The hard parts are which node runs where, how
much each user consumed, and what happens when the quota runs out. PierWave puts all of it behind one control plane:

- **Agents only dial out.** A reverse WebSocket means no management port per server, and NAT is a non-issue.
- **Desired state, not commands.** The master ships a full config; the agent validates, backs up, swaps atomically and rolls back on failure.
- **Derived credentials.** Every `(user, node)` UUID is HMAC-derived and never stored, so subscriptions and server configs agree.

## Features

### Servers and agents
- One-time token on create (only the hash is stored); rotate it to reissue the install command.
- The agent dials out over WebSocket; heartbeats carry version, load, memory, disk, NICs and traffic counters.
- NIC pinning, allowed port ranges and extra ports, internal addresses for hop dialing.
- Agent upgrades verify Ed25519 + SHA256; after the first Ack the new version must stay healthy through a stable window (`upgrade_confirm_stable_secs`, default 60 s, clamped below the rollback watchdog) before confirming, and a crash inside the window still rolls back. Upgrade history adds a derived `phase` (`waiting_ack`, `stabilizing`, `succeeded`, `failed`, `cancelled`).

### Nodes
- Protocol × transport × security: vless/vmess/trojan/shadowsocks; tcp/ws/grpc/httpupgrade/xhttp; none/tls/reality. The 28 supported combinations are enforced by the form and the API: vless tcp (none/tls/reality), vless other transports (none/tls), vmess all five transports (none/tls), trojan tcp (none/tls), trojan other transports (tls), shadowsocks tcp+none. Transports removed by Xray 26 (http/h2/quic and mKCP) and the SOCKS/HTTP inbound protocols are no longer offered.
- TLS certificates ship with desired state (keys 0600); REALITY public keys are derived. Nodes carry tags, a region and a bandwidth cap.
- NAT: set a separate public port; subscriptions and probes use `public_port`, while the agent still listens on `port`.

### Subscriptions
- 14 formats: clash/mihomo/stash/surge/egern/surfboard/loon/qx/singbox/uri/shadowrocket/v2ray, plus singbox-full/surge-full.
- `?target=` wins, otherwise UA sniffing; `Subscription-Userinfo` lets clients show quota and expiry.
- Subscription templates make proxy groups declarative (select/url-test/fallback/load-balance, filtered by tag/region/protocol); rule templates bind to users or packages.

### Users and packages
- Several package instances per user, each with its own quota, expiry and reset day; billing is waterfall by creation order. A user-level quota still acts as an account-wide cap across packages.
- Direction (both/upload/download) × node ratio, through one conversion path.
- Exhausted or expired instances leave the server config and return after renewal; the overview renews expired instances and disables over-quota users in bulk.
- Self-service store: listed packages carry a CNY price; members confirm the price when ordering, cancel pending orders and redeem codes. Admins may cancel a paid order only with refund confirmation, which records the refund note and time; refunds are not issued online. See [docs/STORE.md](docs/STORE.md).
- Orders and redemptions snapshot their terms at that moment: quota, speed limit, package name, node scope, forward/chain quotas and allowlists, and rule/subscription template bindings. Later template edits do not silently change purchased instances; renewals inherit the reset day of the latest active same-template instance.

### Forwarding and chains
- Four engines: native, realm (supervised subprocess), nftables (kernel DNAT), tunnel (our own TLS/Noise relay).
- 1–6 hops, single hosts or groups; six strategies: round-robin, failover, lowest latency, IP hash, weighted, least-connections.
- Ports are auto-allocated; chain templates plus user self-service chains. Single-hop forwards are metered and reconciled daily.
- Chain health comes from per-hop TCP probes; only native TCP chains are measurable, while realm, nftables and tunnel show `unknown` instead of a false failure.

### Observability
- Overview: online servers, today/month traffic, protocol mix and trend, top servers/users, chain health and alerts.
- Public status page without login: 24h/7d availability, load/memory/disk, current rate and totals; it can be disabled.
- Rates are heartbeat counter deltas; availability approximates TCP probe success. Alerts cover 11 event types (server offline, quota exhausted, chain degraded, upgrade failed, backup failed, update available, login failed, new-IP login, new subscription client, sustained CPU, connection spike) and go to Telegram / https webhook channels with a configurable cooldown (default 600 s); CPU/connection anomaly detection uses its own 30-minute cooldown. Webhook URLs must be `https://`.
- Upgrade notes: legacy `http://` Webhook values are preserved but flagged invalid (and not delivered) until changed to https; chain availability alerts use a healthy-streak hysteresis; admins can reset a user's cumulative account usage from the Users menu. See [docs/ROUND-16.md](docs/ROUND-16.md).

### Operations
- Backups are one SQLite snapshot (`VACUUM INTO` + gzip), encrypted by default as AES-256-GCM `PWSB` envelope (`backup_encrypt=true`), optionally uploaded to WebDAV and pruned by retention. Keep the original `secret.key` / `PIERWAVE_SECRET_KEY` separately: an encrypted backup cannot be restored elsewhere without it. See [docs/BACKUP_ENCRYPTION.md](docs/BACKUP_ENCRYPTION.md).
- Restores are explicit: replacing an existing pending restore requires `?overwrite=true`, the pending file's digest and free disk space are checked, and WAL-mode raw `.db` snapshots are supported.
- `/api/v1/ready` is the readiness probe (read-only database check plus master-key decryption of the stored HMAC secret; 503 when not ready), while `/api/v1/health` stays liveness. Docker health checks, systemd install/upgrade and status probe `/ready`.
- Update checks cover master and agent versions; audit log, read-only MCP stdio server and an admin Telegram bot.

## Architecture

```
        browser / subscription clients
                    │ HTTPS
       ┌────────────▼────────────────────────┐
       │ pierwave-master                     │
       │ axum API · SPA · subscriptions ·    │
       │ scheduler / enforcement             │
       └───────┬─────────────────────▲───────┘
               │ desired state + files│ heartbeat / traffic / probes
               │ (agent dials in)     │
       ┌───────▼────────┐    ┌────────┴────────┐
       │ pierwave-agent │    │ pierwave-agent  │
       └───────┬────────┘    └────────┬────────┘
               │ local stats API        │
           xray-core               xray-core
```

The master only renders desired state: node configs, certificate files, forwards and tunnels. The agent runs
`xray -test`, writes certificates with their target modes, swaps the config atomically and keeps the old one on
failure. Heartbeats carry facts only; the agent's single action is "converge to desired state".

### Crates

| Crate | Responsibility |
|---|---|
| `pierwave-proto` | Wire protocol and cross-end DTOs |
| `pierwave-common` | Shared low-level utilities: private-file permissions, release signature/checksum verification, translatable errors |
| `pierwave-domain` | Data models, SQL and business rules; re-exports `pierwave-common` |
| `pierwave-master` | axum API, auth, SPA assets |
| `pierwave-agent` | Converger, process supervision, reporting; depends on `common` + `proto`, **not** on `domain`; released on its own `v*` track since 0.19.x from [pierwave-agent](https://github.com/jacob-bytes/pierwave-agent) |
| `pierwave-mcp` | Read-only MCP stdio server |

The agent does not depend on `pierwave-domain`: it only shares `pierwave-common`, so it carries none of
the control plane's SQL/tokio stack. Since 0.19.x it is released from its own repository on its own `v*`
tag line; the in-tree `crates/agent` source is kept for e2e and verification and no longer ships with
the master.

## Screens

| Public status | Servers |
|---|---|
| ![Public status page: published nodes, uptime and live rates](docs/images/readme/en/status.png) | ![Server list: agents, Xray state, load and heartbeat](docs/images/readme/en/servers.png) |

| Node detail | Settings |
|---|---|
| ![Node detail: availability, runtime and billing](docs/images/readme/en/status-detail.png) | ![Settings: public addresses, agent upgrades and the public status page](docs/images/readme/en/settings.png) |

| Forward chains | Subscription templates |
|---|---|
| ![Forward chains: engines, status and availability](docs/images/readme/en/chains.png) | ![Subscription templates: proxy groups, usage and updates](docs/images/readme/en/subscription-templates.png) |

The user view returns only the signed-in user's data: quota, usage, subscription link, self-service forwards, packages and sign-in devices.

| User view | Sign-in |
|---|---|
| ![User view: quota, usage, resources and sign-in devices](docs/images/readme/en/me.png) | ![Sign-in page](docs/images/readme/en/login.png) |

## Quick start

Before exposing the panel, check [Network & host prerequisites](docs/DEPLOY.md#prerequisites) (HTTPS
reverse proxy, loopback 8787, Agent outbound `wss://` 443, node/forward ports, stats API
`127.0.0.1:10085`, `nft`/realm/tunnel capabilities and optional outbound checks).

### Docker

```bash
git clone https://github.com/jacob-bytes/pierwave.git && cd pierwave
cp .env.example .env      # set PIERWAVE_ADMIN_PASSWORD
docker compose up -d
```

The panel is published on **loopback only** (`http://127.0.0.1:8787`); put nginx or Caddy in front
with TLS before exposing it, see [docs/DEPLOY.md](docs/DEPLOY.md) for the reverse-proxy and
`X-Forwarded-*` requirements. Sign in as `admin` with the password you set in `.env`; `docker compose`
refuses to start while `PIERWAVE_ADMIN_PASSWORD` is empty. If you start the image directly with
`docker run` and no password variable, the master writes a generated password to
`/data/initial-admin-password` (0600) on first database creation and logs only that path (only when
the database is in memory or that file cannot be written and stderr is an interactive terminal does
it print the password to that terminal; non-interactive runs never print plaintext). The image builds the SPA during `docker build` and runs the master
as a non-root user (uid/gid 1000) that only writes `/data`; a one-shot `prepare-data` service
chowns the `./data` bind mount to that user first. The database, `secret.key` and agent release
cache live in `./data` (bind-mounted), so recreating the container keeps your data. If your host
user is not 1000, pass `PIERWAVE_UID=$(id -u) PIERWAVE_GID=$(id -g)` to compose. Do not
containerize the agent: it supervises the host's xray process and systemd unit.

### systemd

```bash
git clone https://github.com/jacob-bytes/pierwave.git && cd pierwave
sudo bash scripts/install.sh install
sudo scripts/install.sh status
```

The script verifies the release (Ed25519 + SHA256), installs the signed Agent distribution to
`/opt/pierwave/agent-dist`, writes the systemd unit, generates an admin password and prints it once,
and checks the API health endpoint plus the panel HTML at `/`. The installer listens on **loopback
only** (`127.0.0.1:8787`) by default and sets `PIERWAVE_AGENT_CACHE=/var/lib/pierwave/agent-cache`
(inside the unit's writable data directory), so the panel is not reachable over plaintext HTTP from
other hosts and Agent release caching works under `ProtectSystem=strict`. Put an HTTPS reverse proxy
in front and configure `agent_base_url` (Settings) or forward `X-Forwarded-Proto: https` before
enrolling Agents; the Agent install command must be `https://`. Pass `--bind <addr>` to listen
elsewhere explicitly (IPv4 or IPv6 without a port, e.g. `10.0.0.5` or `::1`; IPv6 is written
bracketed in `PIERWAVE_ADDR`); the installer prints a prominent security warning for any non-loopback
bind. `upgrade` / `status` derive the health-probe address from the actual bind (`0.0.0.0`/`::`
probe loopback, a specific IP probes itself) and prefer `/api/v1/ready`, falling back to
`/api/v1/health` only when `/ready` returns 404 (older masters). Sign in as `admin`: the password
comes from `/etc/pierwave/pierwave.env` (`PIERWAVE_ADMIN_PASSWORD`); a generated password is printed
once for a new database (or, when the master starts a new database without that variable, it is
written to `<data-dir>/initial-admin-password`, 0600, and only the path is logged; interactive
local runs may fall back to printing it to the terminal when that file cannot be written). Delete
that file after changing the password. Releases
`>=0.20.5` embed the panel frontend in the master binary (old releases may still install it to
`/opt/pierwave/web/dist`; use `PIERWAVE_WEB_DIR` to override the embedded frontend with a directory).
Later:

```bash
sudo scripts/install.sh upgrade
sudo scripts/install.sh uninstall --purge   # also deletes the data directory
```

`upgrade` snapshots the database consistently in `/opt/pierwave/backups/upgrade-<timestamp>/` before
starting the new version. Successful upgrades keep the latest 5 snapshots
(`PIERWAVE_UPGRADE_BACKUP_KEEP`; non-numeric, zero or negative values warn and fall back to 5). A
failed snapshot aborts the upgrade without changing the installation. The installer first checks
schema compatibility (signed `schema-compat` asset, or the target binary's `--schema-compat` probe):

- **Compatible failure** (default): the installer stops the service, rolls back the binary,
  frontend, Agent distribution and unit, **keeps the database** (including writes made after the
  snapshot), restarts and verifies the previous version. The pre-upgrade snapshot stays for
  disaster recovery and is **not** restored automatically; `--restore-db` is the only path that
  restores it, and it first saves the post-migration database as `<snapshot>/migrated.db` and warns
  that writes made after the snapshot are lost. No `migrated.db` is created when the database is kept.
- **Breaking upgrade** (`breaking` or unknown compatibility): requires `--maintenance`, otherwise the
  installer refuses before changing anything. Maintenance mode stops the service before taking the
  stopped-writes snapshot. If a breaking upgrade fails, the service stays **stopped** and the unit is
  **disabled** (`systemctl disable pierwave-master`) so a reboot cannot start the old binary on the
  migrated database; the migrated database is kept as `<snapshot>/migrated.db`, the snapshot is not
  restored automatically, and the output points to `install.sh upgrade --restore-db` (or a later
  `install --restore-db`). Only `--restore-db` restores the pre-upgrade snapshot, re-enables the
  unit and starts the previous version. A compatible upgrade may also pass `--maintenance`
  (stop, then snapshot) and never disables the unit on failure.

Re-running `install` on an existing installation snapshots the database and existing config under
`/opt/pierwave/backups/install-<timestamp>/` and follows the same compatibility/rollback rules;
`install-*` snapshots are not auto-pruned (delete them manually or with `uninstall --purge`), and
fresh installs create no snapshot. Full semantics and recovery commands are in
[docs/DEPLOY.md](docs/DEPLOY.md) and [docs/RELEASE.md](docs/RELEASE.md).

Every Agent host needs Xray-core (`xray` on PATH and a running `xray` service); `geoip.dat` / `geosite.dat` are not required. `sudo scripts/install.sh install --with-xray` installs the official binary on the master host (verified against the published `.dgst` SHA2-256) without creating an xray service. If the Agent distribution could not be downloaded during master install, the installer warns that panel enrollment will return 502 until you fix it; see [docs/DEPLOY.md](docs/DEPLOY.md) for mirrors and `PIERWAVE_AGENT_VERSION`.

### Install an agent

Create a server in the panel, copy the one-time command and run it on the target host:

```bash
(umask 077; TMP=$(mktemp) || exit 1; trap 'rm -f "$TMP"' 0 1 2 3 15; curl --proto '=https' --tlsv1.2 -fsSL "https://<master>/api/agent/install.sh?token=<token>" -o "$TMP" && sudo bash "$TMP")
```

The command downloads the script into a `mktemp` file (0600) and removes it on exit, Ctrl-C or a
dropped connection (HUP). A failed download exits non-zero and never runs an empty script, and the
token never sits at a predictable path. The URL is double-quoted so the same command pastes cleanly
into both bash and zsh (zsh does not expand the `?` inside quotes).

The installer picks the architecture, downloads the agent, writes `/etc/pierwave-agent/config.toml` (0600),
installs a systemd unit and starts it. The generated script also accepts `install` / `upgrade` / `uninstall`;
upgrade and uninstall read `token` and `master_url` from the local config, so the panel's static
commands do not embed the token. Prebuilt Linux binaries (musl, x86_64 / aarch64) are published in the
[pierwave-agent](https://github.com/jacob-bytes/pierwave-agent/releases) repository, which also feeds the
master's install/upgrade proxy by default; drop `pierwave-agent-<target>` into the `PIERWAVE_AGENT_DIST`
directory for offline installs. Paths, environment variables and reverse-proxy requirements are in
[docs/DEPLOY.md](docs/DEPLOY.md).

## Security

Server tokens are stored as hashes only; per-`(user, node)` credentials are HMAC-derived; a chain whose
certificates or capabilities are missing is rejected as a whole (fail closed), never downgraded to plaintext.

## Documentation

- [Deployment](docs/DEPLOY.md) · [Backup encryption](docs/BACKUP_ENCRYPTION.md) · [Plan](docs/PLAN.md)
- [Subscriptions](docs/SUBSCRIBE.md) · [Store](docs/STORE.md) · [Chain templates](docs/CHAIN-TEMPLATES.md) · [Telemetry](docs/TELEMETRY.md)
- [Error codes](docs/ERRORS.md) · [MCP](docs/MCP.md) · [User forwards](docs/USER-FORWARDS.md)

## Development

```bash
make check    # fmt + clippy(-D warnings) + test + web build + web test
make e2e      # real master + agent: delivery, metering and subscription loop
make size     # what each build cache takes on disk
make clean    # drop target/ and web/dist (keeps offline dependency caches)
```

`target/` grows with every build and every cross target; if the checkout reaches
tens of gigabytes, `make size` finds it and `make clean` reclaims it. Keep
`.cargo-home/` — it holds the offline dependency cache and is not cheap to
rebuild on a throttled network.

## License

[AGPL-3.0](LICENSE). You may self-host, modify and redistribute; a modified version run as a network service
must publish its changes. Commercial licensing is available on request.

Before contributing, read [CONTRIBUTING.md](CONTRIBUTING.md): submitting a PR means licensing your contribution
under AGPL-3.0 and granting the maintainer a right to relicense.
