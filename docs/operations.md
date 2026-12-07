# OrcaTeam operations

The board is an internal/VPN-only service. Both the Vite development preview and Node API bind to `192.168.0.200`; the API refuses any other `HOST`. Do not put a public reverse proxy, webhook relay, or firewall rule in front of it. There is no login. Reads are available to clients that can reach the internal interface. Writes are denied by default until an operator explicitly configures `ALLOWED_CLIENT_CIDRS`; Markdown preview/confirmation/rollback also require `IMPORT_ADMIN_CIDRS`. Configure narrow, trusted VPN CIDRs only. Do not include broad LAN ranges without the owner's approval.

## PostgreSQL setup

Use a dedicated PostgreSQL role and database named for OrcaTeam. Never point `DATABASE_URL` at SellYond or another application database.

```sh
sudo -u postgres createuser --pwprompt orcateam
sudo -u postgres createdb --owner=orcateam orcateam
cp .env.example .env
chmod 600 .env
```

Edit `.env` locally with the database password. Keep `DATABASE_URL` local; `.env` is ignored by Git. Leave both CIDR allowlists empty until network ACL ranges have been reviewed. `ORCA_PROJECT_MAPPING` accepts only explicit item-ID to `PROJ-03` mappings; tasks without a mapping remain Unassigned.

Apply versioned migrations with `npm run migrate`. The migrations only create OrcaTeam tables. They do not create or modify any SellYond database.

## Development preview and API

```sh
npm ci
npm run dev -- --port 4173
```

This UI-only preview is at `http://192.168.0.200:4173/`. Stop it with Ctrl-C in the terminal running npm. It remains clearly marked as a snapshot preview if the database/API is unavailable.

For a separate API development process, first configure `.env`, then run `npm run dev:api`. The API binds to `http://192.168.0.200:8787` only. The client CIDR write ACL is default-deny, and import actions use the separate admin CIDR ACL.

## Health check

```sh
curl --fail http://192.168.0.200:8787/api/health
```

The endpoint returns HTTP 503 when PostgreSQL is unavailable. `/api/orca/status` reports last successful sync, error and stale state; polling target is 30 seconds and data is stale after 120 seconds. Orca sync uses only the four fixed bot names and read-only `orca bot item list` calls.

## Backup and restore

Back up the dedicated database using a protected destination outside the repository. The archive contains audit history and project data, so restrict file access.

```sh
pg_dump --format=custom --file=/secure-backups/orcateam-$(date +%F-%H%M%S).dump "$DATABASE_URL"
```

For restore, stop the API, create a fresh independent OrcaTeam database, then restore the selected archive into it. Verify the database name before running `pg_restore`; do not restore over a SellYond database.

```sh
pg_restore --clean --if-exists --no-owner --dbname="$DATABASE_URL" /secure-backups/orcateam-YYYY-MM-DD-HHMMSS.dump
npm run migrate
```

After restore, verify `/api/health`, project isolation, and recent audit entries before allowing writes. Import rollback is narrower than a database restore: it restores only rows from that batch and refuses when an imported row has since changed or been deleted.

## Disabled user service

`deploy/orcateam.service` is a systemd **user** unit and is not enabled or started by this repository. Use it only after QA passes and a local `.env` is configured. Install it under `~/.config/systemd/user/`, run `systemctl --user daemon-reload`, and inspect it with `systemctl --user status orcateam.service`. Explicitly enabling or starting it is an operator deployment step; this MVP task does not do that.
