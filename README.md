# UWaterloo MCP (Hardened Fork)

Connect your **UWaterloo Learn**, **Piazza**, and **Crowdmark** accounts to **Claude**, **ChatGPT**, and **Claude Code**.

Reads course materials, announcements, grades, assignments, quizzes, calendar events, content progress, checklists, surveys, the locker, Brightspace alerts, Crowdmark results, and Piazza discussions. Piazza stays read-only. Learn writes (`submit_dropbox`, `post_discussion`, `post_discussion_reply`, `mark_content_read`) act as the signed-in user and do nothing unless `confirm` is exactly `true`. The published Brightspace API has no student email inbox or classic pager, so those are not implemented; `list_alerts` reads the alerts feed instead.

Originally created by [Zayd Syed (`syed-zayd/uwaterloo-mcp`)](https://github.com/syed-zayd/uwaterloo-mcp) under the MIT License.

---

## Security & Safe Self-Hosting

This hardened fork is designed for private single-tenant self-hosting:

- **Loopback bind by default**: `docker-compose.yml` publishes `127.0.0.1:8787:8787` (never `0.0.0.0:8787` on the host) and the server defaults `HOST=127.0.0.1`. Expose externally only through TLS-terminating tunnels/reverse proxies (`cloudflared`, Tailscale Serve, Caddy, nginx) with `MCP_PUBLIC_URL` configured.
- **No localhost auth bypass**: Every management and keep-alive route (`/setup`, `/setup/duo-passcode`, `/api/keep-alive`, `/calendar.ics`, `/mcp`) requires your `MCP_AUTH_TOKEN` (or its signed `uwmcp_setup` device cookie, or `CRON_SECRET` for `/api/keep-alive`) unless you explicitly opt out with `MCP_ALLOW_UNAUTHENTICATED=true`.
- **Encrypted local session storage by default**: `.session.enc` is encrypted with AES-256-GCM and `0600` file permissions using `SESSION_ENCRYPTION_KEY` (when set, recommended) or `MCP_AUTH_TOKEN`. A self-hosted laptop keeps that file. Optional Upstash Redis or Vercel Blob, when their env vars are set, store the same ciphertext. Blob stays fail-closed `private` access only.
- **Minimal credential retention**: "Remember credentials" on `/setup` is unchecked by default. WatIAM credentials are dropped immediately if rejected (`invalid_credentials`).
- **Strict host allowlists & SSRF guards**: D2L requests, redirects, QuickLinks, page links, Brightspace Rubric Siren bearer tokens, Crowdmark requests, and OAuth CIMD metadata fetches validate origins and block internal/private/metadata IPs.

### Setup Steps

1. Copy `.env.example` to `.env` and set a strong `MCP_AUTH_TOKEN` and separate `SESSION_ENCRYPTION_KEY`:
   ```bash
   node -e "console.log(require('crypto').randomBytes(32).toString('base64url'))"
   ```
   *(If you run Node directly without `MCP_AUTH_TOKEN`, a random token is generated once and written to `.env` with `0600` permissions — never printed to logs.)*
2. Start locally or with Docker:
   ```bash
   docker compose up -d
   # or without Docker (Node 22+ and Chrome/Chromium):
   npm ci && npm run build && npm start
   ```
3. Open **[http://127.0.0.1:8787/setup](http://127.0.0.1:8787/setup)** in your browser, paste your `MCP_AUTH_TOKEN`, and sign in to Learn (and optionally Piazza / Crowdmark).

---

## Duo MFA (SMS / Passcode First, Never Auto-Push)

- Interactive sign-in (`/setup`) prefers **Text message / SMS** and **Duo Mobile Passcode** options and **never automatically triggers Duo Push** notifications.
- You can enter a Duo passcode directly in `/setup`, OR configure a pluggable provider:
  - `UWATERLOO_DUO_PASSCODE` — one-shot passcode consumed on first read.
  - `UWATERLOO_DUO_PASSCODE_FILE` — path to a file whose first line is a passcode.
  - `UWATERLOO_DUO_PASSCODE_HOOK` (plus optional JSON `UWATERLOO_DUO_PASSCODE_HOOK_ARGS`) — executable invoked via `execFile` with `shell: false` (passcode read from stdout; `UWATERLOO_DUO_USERNAME` and `UWATERLOO_DUO_ATTEMPT` passed via environment and argv). Example JSON array:
    ```env
    UWATERLOO_DUO_PASSCODE_HOOK=["/usr/local/bin/read-duo-sms.sh","--recent"]
    ```
- **Automatic Speko SMS provider (`DUO_CODE_PROVIDER=speko`)**:
  - When `DUO_CODE_PROVIDER=speko` (or `UWATERLOO_DUO_CODE_PROVIDER=speko`) and `SPEKO_API_KEY` are set, both `/setup` and unattended keep-alive can complete Duo MFA automatically without human code entry:
    1. On the Duo prompt, the browser chooses **Other options** → **Text me / Text message passcode** matching `DUO_PHONE_LAST4` (default `9915`; never clicks Duo Push).
    2. It polls Speko's REST API (`GET /v1/sms/messages?direction=inbound&created_after=...`) using `Authorization: Bearer <SPEKO_API_KEY>` until a new 6–7 digit Duo passcode arrives (up to `SPEKO_SMS_TIMEOUT_MS`).
    3. It submits the passcode, selects **"Yes, this is my device"** to trust the browser, and waits for a valid LEARN session cookie.
  - **Getting a Speko API key**: create one in the Speko dashboard under **API keys** at [platform.speko.ai](https://platform.speko.ai). Keys are shown once (typically `sk_live_...` or `sk_speko_...`); never commit them to git. `SPEKO_API_KEY`, raw SMS bodies, and Duo passcodes are **never logged** (not even truncated).
  - **Environment variables**:
    - `DUO_CODE_PROVIDER=speko` (also accepts `UWATERLOO_DUO_CODE_PROVIDER`)
    - `SPEKO_API_KEY` — required Bearer token for `api.speko.dev`
    - `SPEKO_API_BASE_URL` — optional API host override (default `https://api.speko.dev`)
    - `SPEKO_PHONE_NUMBER` / `SPEKO_PHONE_NUMBER_ID` — optional E.164 (`+1...`) or UUID filter for your Speko inbox number
    - `SPEKO_DUO_SENDER` / `DUO_SMS_SENDER` — optional sender filter (substring or last 4 digits, case-insensitive)
    - `DUO_PHONE_LAST4` — last 4 digits of the target phone on Duo's SMS picker (default `9915`)
    - `SPEKO_SMS_TIMEOUT_MS` — SMS polling timeout in ms (default `120000`)
    - `DUO_SMS_MAX_ATTEMPTS_PER_DAY` — max Duo SMS requests per `America/Toronto` calendar day (default `3`)
  - **Loop & SMS-spam protection**:
    - SMS requests are capped at `DUO_SMS_MAX_ATTEMPTS_PER_DAY` (default `3`) per `America/Toronto` calendar day in the encrypted session store. If the cap is reached, no SMS is requested (`duo_sms_capped`) and keep-alive disables itself until a successful `/setup` login or the next `America/Toronto` day.
    - Consumed Speko message IDs are tracked so the same SMS passcode is never reused.
- Without `DUO_CODE_PROVIDER=speko`, background keep-alive runs strictly in `mode: "silent"` (trusted-browser only) and **never triggers a Duo Push or requests an SMS**. In all modes, keep-alive applies exponential backoff and disables itself on `invalid_credentials`, `duo_required`, `duo_denied`, `duo_sms_capped`, or 3 consecutive failures rather than looping.

---

## Keep-Alive Timer (`systemd` / `cron`, No LLM)

Keep Brightspace's 180-minute sliding session alive every 45 minutes using the standalone silent script:

```bash
npm run build
node dist/scripts/keep-alive.js
# or in dev:
npx tsx scripts/keep-alive.ts
```

- **systemd**: copy `deploy/uwaterloo-mcp-keepalive.service` and `deploy/uwaterloo-mcp-keepalive.timer` to `/etc/systemd/system/`, update paths, and run `systemctl enable --now uwaterloo-mcp-keepalive.timer`.
- **cron**: see `deploy/crontab.example` for both local script invocation and `/api/keep-alive` with `CRON_SECRET`.

---

## Calendar Export (ICS / Google Calendar)

Export upcoming LEARN deadlines in standard RFC 5545 iCalendar format (no Google API key required):

- **MCP tool**: ask your assistant to call `export_due_dates_ics` and save the `.ics` output, then import it in Google Calendar (**Settings → Import & export → Import**).
- **Live subscription URL**: `GET /calendar.ics?token=<derived-token>` (visible when logged in to `/setup` or returned by `export_due_dates_ics` when `MCP_PUBLIC_URL` is configured). In Google Calendar, choose **Other calendars (+) → From URL** and paste the subscription URL. You can also fetch `/calendar.ics` directly with `Authorization: Bearer <MCP_AUTH_TOKEN>`.

---

## Crowdmark Setup (GET only)

Crowdmark requests are GET-only (`crowdmark_list_courses`, `crowdmark_list_assessments`, `crowdmark_get_grades`, `crowdmark_get_question_scores`, `crowdmark_get_annotated_pdf`, `crowdmark_list_groups`) and restricted to `app.crowdmark.com` / `crowdmark.com`:

1. Sign in to `https://app.crowdmark.com` in your browser.
2. Copy the `Cookie` request header from DevTools and paste it into the **Crowdmark (Read-Only)** card on `/setup` (or set `CROWDMARK_COOKIE` in `.env`).

---

## Connect Your AI Assistant

### Claude Desktop
Add to `claude_desktop_config.json`:
```json
{
  "mcpServers": {
    "uwaterloo": {
      "url": "http://127.0.0.1:8787/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_MCP_AUTH_TOKEN"
      }
    }
  }
}
```

### Claude Code CLI
```bash
claude mcp add uwaterloo http://127.0.0.1:8787/mcp --header "Authorization: Bearer YOUR_MCP_AUTH_TOKEN"
```

---

## Available Tools

### Learn (read)
- **Courses & Upcoming**: `list_courses`, `get_upcoming`, `get_due_date_changes`, `export_due_dates_ics`, `list_calendar_events`, `get_announcements`, `list_alerts`, `get_classlist`, `list_groups`
- **Grades & Rubrics**: `get_grades`, `get_rubric`, `get_rubric_definition`, `get_feedback_file`
- **Assignments & Receipts**: `list_assignments`, `get_submissions`, `get_dropbox_receipts`, `get_submission_file`, `get_submission_file_url`
- **Course Content & Files**: `get_course_content`, `get_content_progress`, `get_file`, `get_file_url`, `list_page_links`, `get_page`, `resolve_link`, `list_locker`, `get_locker_file`
- **Discussions, Quizzes, Checklists, Surveys**: `list_discussions`, `list_discussion_posts`, `get_discussion_thread`, `list_quizzes`, `get_quiz_attempts`, `list_checklists`, `list_surveys`

### Learn (writes — act as the signed-in user, require `confirm=true`)
- `submit_dropbox` — upload files to an assignment folder
- `post_discussion` — new discussion post
- `post_discussion_reply` — reply to a discussion post
- `mark_content_read` — mark a content topic complete

### Piazza (unchanged, read-only)
- `piazza_list_courses`, `piazza_list_folders`, `piazza_search_posts`, `piazza_get_posts`

### Crowdmark (GET only)
- `crowdmark_list_courses`, `crowdmark_list_assessments`, `crowdmark_get_grades`, `crowdmark_get_question_scores`, `crowdmark_get_annotated_pdf`, `crowdmark_list_groups`

---

## Development & Tests

```bash
npm ci
npx tsc --noEmit
npm test
```

---

## License

MIT — see [LICENSE](LICENSE). Original work copyright (c) 2026 Zayd Syed (`syed-zayd/uwaterloo-mcp`).
