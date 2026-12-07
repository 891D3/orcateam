# OrcaTeam

Self-hosted internal multi-project board. The approved V1 business project is SellYond (`891D3/SellYond`). The OrcaTeam GitHub repository contains the board system and is not a business project.

## Runtime conventions

- Node.js 22, npm, TypeScript, React/Vite, Hono, and PostgreSQL.
- Install with `npm ci`; local configuration belongs in `.env` (see `.env.example`).
- Never commit secrets or connect the board to SellYond databases.
- The application is intended to bind only to `192.168.0.200` on the internal/VPN network.

## Product constraints

- PostgreSQL is the source of truth after an explicitly confirmed Markdown import. `global-board.md` remains a read-only snapshot/export and rollback source.
- Orca item reads use the fixed allowlist `项目经理`, `产品经理`, `开发经理`, `QA 经理` and the documented local CLI only.
- GitHub data in V1 is a clearly labeled mock provider; there is no live GitHub connection.
- No login is configured. Clients on the permitted network can view and edit the board; changes are audited with request metadata.

See the implementation and operations documentation for startup, health checks, backup, restore, and service setup.
