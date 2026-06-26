# Insights Dashboard Automation — One-time Setup

Three browser steps (~15 min total). After these, the weekly routine takes care of everything.

## 1. Slack bot token (~5 min)

The claude.ai Slack connector can't see *who* reacted ✅, so the routine needs a minimal read-only Slack app:

1. Go to https://api.slack.com/apps → **Create New App** → *From scratch* → name it `Insights Dashboard Reader`, pick the SqlDBM workspace.
2. **OAuth & Permissions** → *Bot Token Scopes* → add:
   - `channels:history` and `channels:read`
   - (if #insights_calls is a **private** channel, also add `groups:history` and `groups:read`)
   - `reactions:read`
   - `chat:write` (lets the routine post the weekly "dashboard updated" notification to the channel)
3. **Install to Workspace** → copy the **Bot User OAuth Token** (`xoxb-…`).
4. In Slack, go to #insights_calls and run `/invite @Insights Dashboard Reader`.

## 2. Apps Script on the spreadsheet (~7 min)

1. Open the dashboard spreadsheet → **Extensions → Apps Script**.
2. Replace the editor contents with `apps-script/Code.gs` from this folder.
3. Generate a random secret, e.g. in Terminal: `openssl rand -hex 24` — keep it for step 3.
4. In the script editor: edit `setSecret()` → paste your secret → run `setSecret` once (approve the permission prompt) → restore the placeholder text.
5. Run `setup()` once. This creates the `Data` and `Dashboard` tabs and removes any legacy
   `👤 ` per-person tabs. Re-running `setup()` is safe — it never wipes existing `Data` rows.
   Per-role tabs (`Sales`, `Product`, …) are created automatically on the first data push.
6. **Deploy → New deployment → Web app**:
   - Execute as: **Me**
   - Who has access: **Anyone**
   - Copy the **Web app URL** (`https://script.google.com/macros/s/…/exec`).

   ("Anyone" only means the URL doesn't require Google login — every request is rejected without the secret.)

## 3. Environment variables for the routine (~3 min)

The routine runs in your claude.ai/code cloud environment and reads credentials from env vars:

1. Go to https://claude.ai/code → **Environments** → open the **Default** environment settings.
2. Add three environment variables:
   - `SLACK_BOT_TOKEN` = the `xoxb-…` token from step 1
   - `SHEETS_WEBAPP_URL` = the web app URL from step 2
   - `SHEETS_WEBAPP_SECRET` = your secret from step 2

> If the environment settings don't offer environment variables, tell Claude — there's a fallback (embedding them in the routine's private prompt), but confirm before using it.

## 4. Verify (with Claude, ~5 min)

Come back to Claude Code and say "setup done" — it will:
1. Test the web app with a 2-row sample payload (and a wrong-secret rejection test).
2. Trigger the routine manually for the first backfill (all insights from **May 8, 2026** onward — the fixed history start boundary).
3. Check the sheet numbers against the channel.

## Ongoing

- **Schedule:** every Friday 13:00 (America/Los_Angeles). Manage at https://claude.ai/code/routines
- **Weekly notification:** on a successful run the routine posts to #insights_calls with `@here`, the headline numbers, and a link to the sheet.
- **Status rule:** an insight shows **Complete** only when the tagged owner reacted ✅ on the Slack message. Reactions from others don't count.
- **Your columns are safe.** The sheet is append-only (keyed by Message TS) and never deletes
  rows, so the **Manual Notes** column on `Data` *and any column you add to the right* of `Data`
  or a per-role tab stay attached to the same insight every week. The automation only overwrites
  its own columns (and the `Dashboard`).
- **Tabs by role, not person.** Insights are organized into per-role tabs (`Sales`,
  `Customer Success`, `Account Management`, `Customer Support`, `Product`,
  `Product Integration`, `Product AI`). Each has an Owner column (a call can have several owners)
  and a clickable Slack link, and shows all insights with their current status.
- **After editing `Code.gs`:** redeploy for changes to take effect — Apps Script editor →
  **Deploy → Manage deployments → edit → New version**. Editing the file alone does nothing.
- **Failures:** the routine DMs Ivan on Slack with the exact error and what to fix.
