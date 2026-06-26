# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## What this is

A weekly automation that mirrors the SqlDBM `#insights_calls` Slack channel into a
team-facing Google Sheets dashboard. There is no app to build, no test suite, and no
package manager — the repo is three coordinated artifacts plus setup docs.

## Architecture

The data flows in one direction. The routine sends the full snapshot every run, but the
sheet is **append-only**: rows are upserted by Message TS, never wiped (see "Write model").

```
#insights_calls (Slack)  →  routine (Claude, weekly)  →  Apps Script web app  →  Google Sheet
   C0ATY3Y6Q9E              routine-prompt.md             apps-script/Code.gs     Data + Dashboard + per-role tabs
```

The three pieces and where the contract between them lives:

- **`routine-prompt.md`** — the prompt for the scheduled Claude routine (runs Fridays
  13:00 America/Los_Angeles in the claude.ai/code cloud env). It fetches channel history from
  **2026-05-08 onward** (`oldest=1778191200`, a fixed Unix instant; dates rendered in
  America/Los_Angeles) via the Slack Web API, parses insight messages, computes status,
  applies the Product sub-role split, writes editorial "🚩 worth flagging" bullets, and
  POSTs a `{secret, run_timestamp, rows, flags}` payload to the web app. On success it posts
  a "dashboard updated" notification (with `@here` and the sheet link) to #insights_calls via
  `chat.postMessage` (needs the `chat:write` scope); on failure it Slack-DMs Ivan (user
  `U074WRB060G`) rather than failing silently.
- **`apps-script/Code.gs`** — Google Apps Script bound to the spreadsheet. `doPost`
  authenticates by shared secret, **upserts** the `Data` rows (append-only, keyed by
  Message TS), rebuilds the `Dashboard` KPIs/flags/aggregate tables and the materialized
  per-role tabs (each role tab sorted newest-first by Date), and returns the spreadsheet
  `url` in its success response so the routine can link to the sheet.
- **`SETUP.md`** — the one-time human setup (Slack app + token, Apps Script deploy, env
  vars). Read this before changing the contract.

### Write model (append-only upsert)

`upsertSheet_` is the heart of `Code.gs` and is used for both `Data` and every role tab:
it maps automation columns **by header name** (so a user inserting a column anywhere doesn't
break writes), keys rows on **Message TS**, overwrites only its own columns on an existing
row, appends genuinely new insights at the bottom, and **never deletes rows**. That is what
lets Status flip Open→Complete in place and keeps user-added columns glued to their insight.

### Role tabs

`ensureRoleTabs_` materializes one tab per **role** (`Sales`, `Customer Success`,
`Account Management`, `Customer Support`, `Product`, `Product Integration`, `Product AI`,
plus any unmatched role text). Each tab has an `Owner` column (a role can have multiple
owners — e.g. `"Kevin / Ajay"`), a clickable **Slack Link** (a `HYPERLINK` built in `Code.gs`
from Message TS via `slackLink_`), and shows **all statuses**. Column A (`Message TS`) is the
hidden upsert key. The Product role is split by tagged owner Slack user ID: Serge
`U01NU9F0Q8H`→Product, Artem `U039G4HPRC7`→Product Integration, Ed `U9Q4TRDM1`→Product AI
(`PRODUCT_ROLE_BY_ID`, mirrored in `routine-prompt.md`).

### The row contract (most important thing to keep in sync)

`routine-prompt.md` Step 2/4 and `Code.gs` `DATA_HEADERS` must agree on column order.
The routine sends **11 values per row** in this exact order:

```
Message TS, Date, Owner, Owner User ID, Role, Category, Account, Insight Summary, Call Link, Status, Auto Notes
```

`Code.gs` owns a 12th column, **Manual Notes**, itself — the routine never sends it. The
Slack Link shown on role tabs is also derived in `Code.gs` (from Message TS), not sent. If
you add/reorder a column, update both files together. `Code.gs` reads `Data` back via
`readDataRows_` into canonical `DATA_HEADERS` order before `rebuildDashboard_` /
`ensureRoleTabs_` index it positionally (e.g. `r[2]`=Owner, `r[4]`=Role, `r[5]`=Category,
`r[8]`=Call Link, `r[9]`=Status) — so physical column order on the sheet can drift without
breaking them, but the canonical names must stay in sync.

## Invariants that are easy to break

- **Status rule:** an insight is `Complete` only when one of the *tagged owner* user IDs
  appears in the message's `white_check_mark` reaction `users` array. ✅ from anyone else
  does **not** count. (See `routine-prompt.md` Step 2 #10.)
- **Message TS is a string identity key**, not a number — `"1781041523.787929"`. It is the
  upsert key on `Data` and every role tab, and the key column is forced to text format (`@`).
  Never let it be coerced to a float.
- **User columns are preserved by row stability, not by special-casing.** `upsertSheet_` only
  ever writes automation columns (located by header name) and never deletes rows, so
  Manual Notes (Data col 12) **and any column a user adds to the right** of either Data or a
  role tab stay attached to the same insight across runs. Don't add logic that wipes rows or
  writes outside the automation columns.
- **Role tabs are materialized and append-only** (not `FILTER` formulas). `ensureRoleTabs_`
  upserts rows per role via `upsertSheet_`; only presentation (hidden key column, Date format,
  Insight Summary width) is reapplied each run. Duplicate insights stay as separate rows
  (distinct Message TS), flagged via Auto Notes. Edge case: if an insight's role ever changes,
  its old role tab keeps a now-stale row (we never delete).
- **CALLS ≠ insights.** The `CALLS` dashboard KPI counts distinct Gong calls (dedupe by the
  `id=` param of the Call Link), computed in `rebuildDashboard_`; one call can spawn many
  insight rows.

## Common operations

- **Run / test the routine manually:** trigger it from https://claude.ai/code/routines
  (or follow `routine-prompt.md` step by step). Requires env vars `SLACK_BOT_TOKEN`,
  `SHEETS_WEBAPP_URL`, `SHEETS_WEBAPP_SECRET`.
- **Smoke-test the web app** without the full routine — POST a tiny payload (note `-L`;
  Apps Script replies with a redirect). Expect `{"ok":true,"rows":N,...}`:
  ```
  curl -sL -X POST -H "Content-Type: application/json" --data @payload.json "$SHEETS_WEBAPP_URL"
  ```
  A wrong/missing secret returns `{"ok":false,"error":"invalid secret"}`.
- **After editing `Code.gs`:** changes only take effect once redeployed in the Apps Script
  editor (Deploy → Manage deployments → edit → new version). Editing the file here does
  not update the live web app.
