# OrcaTeam repository conventions

- Use Node.js 22 and npm for the application toolchain.
- Keep application work on `feat/dashboard-mvp`; `main` contains repository baseline only.
- Run the relevant checks before reporting an implementation complete.
- Keep secrets in local environment configuration. Commit `.env.example`, never `.env`.
- The application is internal/VPN-only and must bind to `192.168.0.200`.
- Do not start or enable the production service until QA passes.
- PostgreSQL is independent from all business project databases.

