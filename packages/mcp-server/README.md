# @polyratings/mcp-server

Local MCP server that exposes public read-only tools over the Polyratings backend, with optional admin moderation tools for authenticated moderators.

## Setup

- Ensure you have Node.js installed (same version used for other packages).
- From the repo root, run `npm install` to install dependencies.

## Configuration

| Variable | Required | Description |
|----------|----------|-------------|
| `POLYRATINGS_BACKEND_URL` | Yes | URL of the Polyratings backend, e.g. `https://api-prod.polyratings.org` |
| `POLYRATINGS_ADMIN_TOKEN` | No | JWT for admin tools. See [Admin Authentication](#admin-authentication). |
| `POLYRATINGS_MCP_ALLOW_WRITES` | No | Set to `1` to register tools that change data (approve, reject, remove, merge, edit). Off by default. See [Write tools](#write-tools). |

## Running

**Dev mode** (runs the TypeScript source with tsx; restart it to pick up changes):

```bash
POLYRATINGS_BACKEND_URL=https://api-prod.polyratings.org npm run dev
```

**Build and run:**

```bash
npm run build
POLYRATINGS_BACKEND_URL=https://api-prod.polyratings.org npm run start
```

## Cursor Integration

Add to `.cursor/mcp.json` in the repo root:

```json
{
  "mcpServers": {
    "polyratings": {
      "command": "npx",
      "args": ["tsx", "packages/mcp-server/src/index.ts"],
      "env": {
        "POLYRATINGS_BACKEND_URL": "https://api-prod.polyratings.org",
        "POLYRATINGS_ADMIN_TOKEN": "<your-jwt-here>"
      }
    }
  }
}
```

Restart Cursor after editing the config.

## Admin Authentication

Admin tools require a JWT. **Do not pass credentials through the AI.** Instead, obtain a token yourself and provide it as an environment variable.

### 1. Get a token

Run the helper script from this package directory:

```bash
./scripts/get-token.sh
```

It will prompt for your username and password, call the backend's login endpoint, and print a JWT (valid for 2 hours).

### 2. Configure the token

Paste the token into your `.cursor/mcp.json` as `POLYRATINGS_ADMIN_TOKEN`, or export it in your shell:

```bash
export POLYRATINGS_ADMIN_TOKEN="eyJhbGci..."
npm run dev
```

### 3. Refresh when expired

Tokens expire after 2 hours. Re-run `./scripts/get-token.sh`, update your config, and restart the MCP server (in Cursor, reload the server or the window). A running server keeps the environment it was started with, so it won't see a new token until it restarts.

## Write tools

By default the server registers only read-only tools, even with an admin token. Rating text and report reasons come from anonymous users and reach the model verbatim, so a malicious report could try to talk an agent into removing or approving things. To moderate through MCP, set `POLYRATINGS_MCP_ALLOW_WRITES=1` for that session, and keep your client asking for confirmation before each write tool call (don't auto-approve them).

The server runs write tools one at a time, even when a client sends several calls at once. Each backend write rewrites the shared professor search index in Workers KV, and overlapping writes would lose index updates while every call reported success. This holds within one server process only: avoid writing from the admin UI or a second MCP session at the same time. The nightly cron rebuilds the index from the professor records, which repairs any entry that still went stale.

## Tools

### Public tools

- `polyratings_list_professors` – Search professors with optional name/department filters. Returns a page (`total`, `hasMore`, `items`).
- `polyratings_get_professor` – Fetch a single professor's full record by ID.
- `polyratings_get_professors` – Batch fetch up to 100 professors by ID.
- `polyratings_get_professor_ratings` – Get a professor's ratings, newest first, optionally filtered by course. Returns a page (`total`, `hasMore`, `items`). Public data: no anonymous author ids.

### Admin tools (require `POLYRATINGS_ADMIN_TOKEN`)

- `polyratings_admin_get_pending_professors` – List pending professors, sorted by name and paged. By default each row is a summary: review count, courses, `scheduleMatch`, `nameFlags` (non-ASCII, casing, whitespace), and duplicate candidates (`liveSameLastName`, `pendingSameLastName`), with accents and case ignored. Set `includeReviews: true` for full review text (up to 15 rows per page), or pass `ids` to read specific rows.
- `polyratings_admin_schedule_instructors` – Search the official Cal Poly class schedule for instructors by name. Returns one entry per instructor: the schedule's spelling from the newest term it appears (`Last, First` in older terms, `First Last` in newer ones; may contain accents, so ASCII-fold before using it on Polyratings), any other spellings merged into that entry (`otherScheduleNames`), subjects, `departmentHints`, course keys and terms taught. Read-only. Goes through the backend's `admin.scheduleInstructorSearch` route, so it needs a backend deploy that includes that route; `unavailable: true` means the Schedule API is not configured or failed.
- `polyratings_admin_approve_pending_professor` – Approve a pending submission (promotes it, plus all attached reviews, to live).
- `polyratings_admin_reject_pending_professor` – Reject and delete a pending submission.
- `polyratings_admin_bulk_approve_pending` – Approve many pending submissions in one call. The backend approves up to 50 at a time with one search-index write; returns a per-id success/error summary.
- `polyratings_admin_bulk_reject_pending` – Reject many pending submissions in one call (sequential, per-id success/error summary).
- `polyratings_admin_change_pending_professor_name` – Fix first/last name on a pending row before approval.
- `polyratings_admin_change_pending_professor_dept` – Fix department code on a pending row before approval.
- `polyratings_admin_change_professor_name` – Fix first/last name on a LIVE (already-approved) professor row.
- `polyratings_admin_change_professor_dept` – Fix department code on a LIVE professor row.
- `polyratings_admin_merge_professors` – Merge two live professors (dest kept, source deleted).
- `polyratings_admin_submit_pending_under_existing` – Move every review on a pending row onto an existing live professor and remove the pending row (same endpoint as the admin UI's "Submit under" action).
- `polyratings_admin_get_bulk_keys` – List keys for a bulk-key group.
- `polyratings_admin_get_bulk_values` – Read values for keys in a bulk-key group.
- `polyratings_admin_list_reported_ratings` – View currently reported ratings with professor/rating context and `scheduleMatch`. Returns a page (`total`, `hasMore`, `items`).
- `polyratings_admin_keep_reported_rating` – Keep a rating by clearing its report.
- `polyratings_admin_remove_reported_rating` – Remove a reported rating and clear its report.
- `polyratings_admin_bulk_keep_reported_ratings` – Keep many reported ratings in one call (sequential, per-id success/error summary).
- `polyratings_admin_bulk_remove_reported_ratings` – Remove many reported ratings in one call. The backend removes up to 50 at a time, writing each affected professor and the search index once; returns a per-id success/error summary.
- `polyratings_admin_patch_rating` – Correct a live rating's course, grade, grade level or course type at the author's request.
- `polyratings_admin_get_ratings_by_anon_id` – List a professor's ratings by one anonymous author.
- `polyratings_admin_remove_ratings_bulk` – Remove several ratings from one professor in a single backend write.
