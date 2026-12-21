# AGENTS Guidelines for Polyratings

Lerna + Nx monorepo: Cal Poly professor ratings (React frontend, Cloudflare Workers API).

If this file is wrong, update it.

## Packages

| Package | Path | Role |
| --- | --- | --- |
| `@polyratings/frontend` | `packages/frontend/` | Vite React app (polyratings.dev) |
| `@polyratings/backend` | `packages/backend/` | Workers tRPC API |
| `@polyratings/cron` | `packages/cron/` | Nightly sync / backup |
| `@polyratings/e2e` | `packages/e2e/` | Playwright |
| `@polyratings/mcp-server` | `packages/mcp-server/` | Local MCP server for public and admin tools |

Class schedule data comes from a separate Schedule API (sibling repo **[cal-poly-schedule-scraper](../cal-poly-schedule-scraper/)**). Polyratings does not publish a class schedule. The backend makes one Schedule API call per rating, with the professor's name, the course and the rating's post date, to attach non-blocking `scheduleMatch` metadata on rating logs and reports. The Schedule API decides coverage and matching. Polyratings stores no term dates and only maps the returned `confirmed` / `course_not_taught` / `not_applicable`; a non-200, network error, 2.5 s timeout (the check runs inline before moderation), or unexpected body is `unavailable`, and unexpected 4xx responses are logged with `console.error` as contract bugs. A blank first name is left out of the query. Reporting a rating reuses its stored result unless that result is `unavailable`, which is re-checked. Pending professor submissions also carry a `scheduleMatch`, from their first review's course and post date, re-checked when an admin renames the pending row. Admins see that status on processed ratings, reported ratings and pending professors. The signal never blocks or deletes a rating. Separately, the admin-only `admin.scheduleInstructorSearch` route (MCP tool `polyratings_admin_schedule_instructors`) looks up instructors by name in the Schedule API and returns, per instructor, the schedule spelling, subjects, department hints, courses and terms; it returns `unavailable: true` when the Schedule API is unconfigured or fails.

Frontend, cron and mcp-server depend on backend. Lint/format: root `.oxlintrc.json` + `.oxfmtrc.json` (Oxlint / Oxfmt).

## Commands (repo root)

| Command | Purpose |
| --- | --- |
| `npm install` | Install + Lerna bootstrap |
| `npm run build` | Build all (dependency order) |
| `npm run start:local` | Frontend + backend, hot reload, local KV |
| `npm run start:dev` | Same with Cloudflare dev KV |
| `npm run test` / `lint` / `fmt` / `fix` | Tests, Oxlint (type-aware), Oxfmt, fix |
| `npm run e2e` | Playwright (local Vite) |
| `npm run e2e:prod` | Production host, skip `@write` |

Per-package: `start:local` (frontend/backend), `npm t` (frontend Vitest), `run:local` (cron), `dev` (mcp-server). Schedule service plan: [cal-poly-schedule-scraper/docs/plan.md](../cal-poly-schedule-scraper/docs/plan.md). Rebuild backend after router/type changes (generates types for frontend).

## Stack and conventions

- **Frontend:** React 18, Vite, Tailwind (inline classes), tRPC, TanStack Query, React Router. `index.ts` re-exports; no `../` imports. One public component per file. Local error UX at the query/mutation; `meta.suppressGlobalErrorToast` when handled locally. Public routes set unique titles/canonicals with `PageMeta`; keep `packages/frontend/public/robots.txt` and `SITEMAP_STATIC_PATHS` in sync when adding indexable pages. `robots.txt` points `Sitemap:` at the API worker sitemap (cross-host is supported).
- **Theming:** Tailwind v4 CSS-first; all tokens live in `packages/frontend/src/index.css`. Colors come from the [Cal Poly brand palette](https://ucm.calpoly.edu/color-guidelines). Dark mode is class-based (`:root.dark`): the inline script in `index.html` applies the stored theme — or the OS setting on a first visit — before first paint, and `useTheme` keeps it in sync; `ThemeToggle` in the navbar flips light/dark. There is no separate "system" mode, and CSS never reads `prefers-color-scheme`, so the storage key must stay in sync between that script and `useTheme`. Two brand tokens: `bg-primary` for filled brand surfaces (Poly Green + white in both schemes), `text-brand`/`border-brand` for brand color drawn on a surface (lightens to Dexter Green in dark). Prefer semantic tokens over raw palette classes so both schemes follow.
- **Backend:** Workers, tRPC (`src/index.ts`), KV DAOs, Zod in `src/types/schema.ts` (public vs internal parsers). Public routes: `publicProcedure` and omit `anonymousIdentifier`. Discord notifications production-only; e2e sends `x-polyratings-skip-notifications: 1`, which the backend ignores where `ENABLE_DISCORD_NOTIFICATIONS = "true"` (production) so clients cannot mute alerts. Admin password hashes are PBKDF2 (`pbkdf2$<iter>$<salt>$<hash>`); legacy SHA-256 hashes upgrade on the next successful login. `users` is not an admin bulk key and the cron does not sync it. `auth.login` uses its own `LOGIN_RATE_LIMITER` binding (5 per minute per IP and per username in beta; 60 in prod until polyratings-data#2 merges, then 5), so scripts must log in once and reuse the token.
- **MCP Server:** Node stdio MCP over the backend (`packages/mcp-server/`, `npm run dev`).
- **General:** TypeScript; root Oxlint (`oxlint-tsgolint` type-aware) + Oxfmt; `npm run fix` before commit.

## E2E 1:1 with specs

Requirement **specs** in `packages/e2e/docs/*.md` define the tests. Playwright in `packages/e2e/src/` implements them. Do not invent tests without a spec, or shrink specs to match leftover tests.

Keep **1:1 parity**: each spec file ↔ one suite; each acceptance ID ↔ a `test` or `test.step`; scenario titles match test names. Change the spec first, then the `.spec.ts`.

- Local: `npm run e2e` (`http://localhost:5173`). Beta/prod: `e2e:beta` / `e2e:prod`. `@write` skipped in production. `@visual` is skipped here too.
- A11y: WCAG 2.1 AA; `npm run e2e:a11y` (`@a11y`, axe in `src/support/axe-test.ts`). Frontend also uses Oxlint `jsx-a11y` and jest-axe on new UI primitives.
- Visual: `npm run e2e:visual` compares `@visual` screenshots of pages end users cannot change. The post-deploy Playwright run sets `PLAYWRIGHT_VISUAL=compare` and checks the committed `*-chromium-linux.png` baselines.

## Deploy (GitHub Actions)

- Workers: `deploy:prod` / `deploy:beta`; PRs use `wrangler versions upload --env dev --preview-alias pr-<number>`.
- Pages: workflow-only `wrangler pages deploy` (`NX_NO_CLOUD=true`, Vite `--mode` per env). Disable Pages Git auto-deploy. Closed same-repo PRs drop Pages + Worker preview alias.
- Cron ships with production worker deploys.
