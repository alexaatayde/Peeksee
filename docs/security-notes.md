# Security notes (dev dependencies)

Status: Phase 1. `npm audit` findings as of 2026-10-05.

| Package chain | Severity | Context | Decision |
|---|---|---|---|
| `braces` (via chokidar via tailwindcss 3.4.x) | high | Dev-only: stack-exhaustion DoS when the **build-time** file watcher processes attacker-controlled glob patterns. Not shipped in the production bundle (Tailwind is compiled at build time; `braces` never runs on the Pi). | **Accepted.** Tailwind 4 would fix it but is a breaking rewrite that conflicts with the locked "Tailwind v3 build" decision (Phase 0, round 2). Revisit when Tailwind v3 is EOL or on any upgrade pass. |
| `esbuild <=0.24.2`, `vite <=6.4.2` | moderate | Dev-server file-read advisory. | **Fixed** — frontend on vite ^6.4.3 (esbuild 0.25+). |
| `react-router 6.x` (open redirect / SSR constructor injection) | moderate | The constructor injection is SSR-only (this app is a client SPA, no SSR). Open redirect via backslash-in-Link is real but low impact on a LAN-only device. | **Fixed** — frontend on react-router-dom ^7.18.4. |
| `vitest <=4.1.10`, `@vitest/mocker` | moderate/high/critical | Dev test-runner only. | **Fixed** — backend + frontend on vitest ^4.1.11. |

`npm audit` now reports only the accepted Tailwind/braces chain (5 high, dev-only).
