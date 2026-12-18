# Free Computer

A free, self-hosted AI operator. Connect an AI model and your Gmail account, then let the AI use a **live virtual browser**, a **coding workspace with files and its own terminal**, and **Gmail** — all from one chat.

Ask it things like:

- "Search YouTube for a Roblox gameplay video, open it, and tell me what is in it."
- "Open Cineby, look up a Mario movie, and give me a short review." (Live browser + `youtube_transcript` can help read pages and videos.)
- "Search for recent news about AI and summarize the top 5 stories."
- "Build me a small one-page website with HTML, CSS and JavaScript, then preview it."
- "Write a Python script that sorts a list, run it in the terminal, and fix any errors."
- "Find a free AI image generator on the web and make me an image of a robot reading a book."
- "Check my unread email, summarize it, and draft a reply to the most urgent one."
- "Generate an image of a cozy cabin in the snow."

Everything here runs on your own computer. There are no subscriptions and no paid APIs. AI is done through free providers or a local model; Gmail connects with **Sign in with Google** (your own free Google Cloud OAuth app, one-time setup) or a free Google **app password**; code runs in a built-in workspace and terminal; images use Pollinations' free keyless API. An MCP server lets other AI apps use the whole virtual computer.

---

## What is included

- **Chat workspace** — a mission-control view with the AI chat on the left and two right-panel tabs: **Virtual browser** and **Code studio**.
- **Virtual browser (Chromium via Playwright)** — its own tabs, address bar, search bar (DuckDuckGo, Google, Bing, YouTube, News), cookies and login sessions. It uses the lightweight Chromium headless shell (with full Chromium as a fallback), warms up at start, closes cookie pop-ups when it can, and uses a phone-style user agent by default so heavy sites such as YouTube and Google serve their light mobile pages and open much faster. Simple commands like "open YouTube" go straight to the browser without waiting for the AI. The AI can click, type, scroll, hover, select, upload, download, read pages, and take screenshots. You can take over at any time.
- **Coding workspace and Code studio** — files live in `.data/workspace/`. The **Code studio** tab has a file tree, a text editor (Ctrl/Cmd+S saves), a live HTML preview button, and a terminal with folder changes and history. HTML pages open through signed 7-day preview links that also load their relative CSS, JS and images. On phones, use the **Code** tab in the header.
- **Built-in AI agent** — an OpenAI-compatible tool-calling loop with parallel tool calls, streaming UI updates, and optional vision (screenshots are sent to the model).
- **Built-in free AI (no key, no signup)** — new installs start with the **Free · No key** provider: a rotating pool of public free AI relays (free.ai, Kilo Gateway, OVHcloud AI Endpoints) with tool calling and screenshot reading. No account, API key, or card is needed. You can still switch to Google Gemini (your own key, faster answers), OpenRouter Free, local Ollama, or any custom OpenAI-compatible endpoint.
- **AI that shows its work** — replies stream in as they are written, short plans appear before tool calls, and the **Activity** tab shows every action with its result, time, and duration. With vision on, the AI also gets an automatic screenshot after each browser action step. The browser pill shows what the AI is doing right now.
- **Gmail integration** — search, read, send, reply, draft, label, archive, trash, and download attachments. **Sign in with Google** is the primary option (OAuth; one-time free Google Cloud setup, or set `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET` on the server). A Google **app password** works with no Cloud project, and Gmail also works when you sign in inside the virtual browser.
- **More browser senses** — snapshots include console errors and failed network requests, plus tools to read the console, inspect network requests, and find text on the page.
- **52 tools** in total: 21 browser tools, 13 Gmail tools, 10 code tools, 2 creative tools, 2 utility tools, and 4 memory tools. Connected mcp.gd memory tools are added on top (`mcp_*`), for example 14 more.
- **MCP server** — use the same browser, Gmail, coding workspace, terminal, and creative tools from any MCP client, either as a remote **Streamable HTTP** server at `/mcp` or as a **stdio** server (`npm run mcp`). One command writes the config for Claude Desktop, Cursor, VS Code, or Claude Code: `npm run mcp:connect -- --client all`.
- **Cloud backup across sessions** — when `SYNC_URL` points to the Freebuff Sites Worker (set in `render.yaml`), settings, Gmail tokens, memory notes, coding workspace files, uploads, and outputs are saved to the site's R2 bucket every few seconds and on shutdown, then restored on the next start. When a standby backend takes over, it loads the newest cloud copy (so a saved AI key is not lost) and the mcp.gd sign-in registration is saved right away. Daily backups are kept (last 5). Chat history is also kept in the browser.
- **Long-term memory** — built-in memory notes (`memory_save`, `memory_search`, `memory_list`, `memory_delete`) that are added to every new chat and saved with the cloud backup. Connect your own free **mcp.gd** cloud memory account with **Sign in with mcp.gd** (browser sign-in, no key to copy; an API token also works for servers) to add its MCP memory tools to the agent as `mcp_*` tools. Manage both in **Settings → Memory**. Use the **full-screen** button in the browser toolbar to watch the live virtual computer full screen and type prompts to the AI in the floating bar at the bottom (Esc leaves full screen).

---

## Quick start

Requirements: **Node.js 20 or newer** (tested on Node 24), npm, and an internet connection. Windows, macOS and Linux work.

```bash
npm install
npm run setup     # downloads Playwright Chromium (about 150 MB)
npm run build
npm start
```

Open **http://localhost:3000**. The first start prints an **access key** in the terminal and saves it to `.data/access-key.txt`. Paste that key into the login screen.

> **Linux note:** if Chromium cannot start because system libraries are missing, run `sudo npx playwright install-deps chromium`, or `npx playwright install --with-deps chromium` on Debian/Ubuntu, then restart the app.
>
> To watch the browser window on your own desktop, start with `HEADLESS=false npm start`. By default it runs headless and you watch the live view in the app.
>
> For a stable key, copy `.env.example` to `.env` and set `APP_ACCESS_KEY`.

Then open **Settings (the sliders icon in the top-right)** and connect an AI (required) and Gmail (optional: Sign in with Google, an app password, or browser sign-in).

---

## Host it online with Docker

Free Computer is not a static site: it needs a Node server, a headless Chromium browser, WebSockets, and disk space for `.data` (workspace files, settings, Gmail login, browser profile). Static-only hosts such as Cloudflare Pages, Netlify static, GitHub Pages, or Vercel static functions cannot run it.

A `Dockerfile` is included. Build and run it on any Docker host:

```bash
docker build -t free-computer .
docker run -d --name free-computer -p 3000:3000 \
  -e APP_ACCESS_KEY=change-me-to-a-long-random-key \
  -e PUBLIC_URL=https://computer.example.com \
  -v free-computer-data:/app/.data \
  free-computer
```

The app listens on `0.0.0.0` at the port in `PORT` (default `3000`). Mount a volume at `/app/.data` so workspace files, saved settings, and browser or Gmail logins survive restarts. Set `PUBLIC_URL` to the public HTTPS address so preview links, the MCP URL, and the Google OAuth redirect URI use that address.

### Render Free (no card)

`render.yaml` defines a free Docker web service for Render:

1. Push this project to a GitHub repository.
2. In Render, click **New → Blueprint**, pick the repository, and click **Apply**.
3. When asked, set `APP_ACCESS_KEY` to a long random value. This is the app login key.

`render.yaml` also sets `SYNC_URL` to the published Freebuff Sites preview address, which turns on cloud backup for the Render server (see Configuration). Change `SYNC_URL` if you use a different address.

Render sets `PORT` for the container (default `10000`), and the app uses it. Render builds the `Dockerfile` and checks `/health`.

### Several free Render accounts working together

One free Render instance sleeps after 15 idle minutes and restarts on every deploy. Free Computer can spread one app over four free Render workspaces so there is always a warm backend:

- **App backends** — for example `free-computer-2` (`BACKEND_ID=fc2`) and `free-computer-3` (`BACKEND_ID=fc3`) on two workspaces, plus the original `free-computer` (`fc1`) as a last fallback. Each runs the same Docker image, shares the access key, and restores the latest cloud snapshot on start.
- **Keep-alive pinger** — `free-computer-watch` on the fourth workspace runs `npm run pinger`: a tiny service that calls `/health` on `PING_URLS` every 4 minutes. The app backends ping the pinger back every 5 minutes (`PEER_URLS`). The warm backends and the pinger stay awake, so the app does not pay the ~50 second cold start.
- **Worker gateway** — `sites/worker.js` keeps the pool (`BACKENDS`, default `fc2`, `fc3`, `fc1`) and the active backend id in R2 (`/sync/leader`). It sends API, MCP, Socket.IO and preview traffic to the active backend, caches `/health` results for 15 seconds, and switches to a warm standby on a network error or a 502/503/504. Every proxied response carries an `x-fc-backend` header for checking which backend answered.
- **One writer** — only the active backend saves the cloud snapshot. With `BACKEND_ID` set, the other backends stay in stand-by (shown as `role` in `/api/sync/status`) and skip the push. When a standby takes over, it first merges the newest snapshot from R2, then saves.
- **Limits** — each workspace runs one always-on service, which fits Render's 750 free instance hours per month. The original workspace may also run other services, so `fc1` is not kept awake on purpose; it stays a cold fallback.

Render Free limits (checked December 2026): 512 MB memory, 0.1 CPU, sleep after 15 idle minutes, and no persistent disk, so `.data` resets on every restart or deploy. The app runs a low-memory headless browser (single process, small JS heap) so it fits in 512 MB; simple pages open, but heavy sites such as video pages can still be slow, and shared cloud IPs may hit bot checks. Use it for a demo only. For always-on use with saved data, use a small VM with a mounted volume (for example Oracle Cloud Always Free, which asks for a card).

Render Free also blocks outbound SMTP ports (`25`, `465`, `587`), so the Gmail app-password option cannot send mail there. Use **Sign in with Google** or sign in to Gmail in the virtual browser instead.

---

## 1. Connect a free AI

Click the AI provider chip, choose a provider, paste a key if needed, and click **Save AI settings** (for Gemini the button says **Connect Gemini**). All providers use an OpenAI-compatible `/chat/completions` API.

**Use Gemini with your own key (faster):** open Settings → AI → **Google Gemini**, click **Get a free Gemini API key** (Google AI Studio), paste the key, click **Load models** (fast Flash models are listed first and the first one is picked for you), then click **Connect Gemini**. The app tests the key with Google before saving: a wrong key shows a clear error and is not saved. After it connects, answers stream directly from Gemini. You can also set `GEMINI_API_KEY` on the server instead of saving a key in Settings.

**Free · No key** is selected by default and works right away — no signup, no key, no setup. It rotates through public free relays (free.ai first, then Kilo Gateway models, then OVHcloud AI Endpoints models) that support tool calling. Free relays have per-IP rate limits, so the app skips a busy relay and tries the next one. If every vision relay is busy, it continues with text-only relays and notes that screenshots were skipped. For heavier use, add a free key from one of the other providers.

| Preset | Base URL | Default model | Key | Notes |
| --- | --- | --- | --- | --- |
| **Free · No key** (default) | built in | `auto` | none | Built-in pool of public free relays with tool calling and screenshot reading. No account or key. Per-IP limits apply; busy relays are skipped automatically. |
| **OpenRouter Free** | `https://openrouter.ai/api/v1` | `openrouter/free` | [openrouter.ai/settings/keys](https://openrouter.ai/settings/keys) | Free models with daily request limits. `openrouter/free` automatically picks an available free tool-capable model. **Load models** lists free models that support tool calling. No card needed. |
| **Google Gemini** | `https://generativelanguage.googleapis.com/v1beta/openai` | `gemini-3.8-flash` | [aistudio.google.com/apikey](https://aistudio.google.com/apikey) | Fast direct connection with streaming, tool calling, and screenshots. The key is tested with Google when you click **Connect Gemini**. **Load models** lists models fastest first (newest Flash, then Flash-Lite, then Pro). Free-tier limits vary by model. |
| **Ollama (local)** | `http://127.0.0.1:11434/v1` | `qwen3:8b` | none | 100% local and free. Install from [ollama.com/download](https://ollama.com/download), run `ollama pull qwen3:8b`, keep `ollama serve` running, then click **Load models**. The model must support tool calling. |
| **Custom API** | any `http(s)` endpoint | your choice | optional | LM Studio, vLLM, Groq, Together, a self-hosted server, or a mock server for testing. The base URL usually ends in `/v1`. |

Important details:

- **The AI model must support tool calling.** The agent works by calling tools; a chat-only model will not be able to use the browser or Gmail.
- **Vision is optional.** "Send screenshots to the AI" lets the model see pages, video frames and generated images. Turn it off for text-only models or to save tokens. Many free models do not accept images.
- **Load models** asks the endpoint for its model list and shows a picker. You can always type a model ID by hand.
- **Max steps** (default 40) limits how many tool rounds one request may use. **Temperature** defaults to 0.2.
- Free plans change. If a model stops working with a 404 or 429 error, click **Load models** and choose another, or switch provider. Keys are stored only on this computer in `.data/config.json`.

---

## 2. Connect Gmail

### Option A: Sign in with Google (recommended)

This uses Google's official Gmail API with the `gmail.modify` permission. Google Cloud does not charge for this, and no billing account is needed. You create one free OAuth app per computer (about 2 minutes), then sign in with one click.

1. Open **Settings → Gmail**. The **Sign in with Google** card shows the exact redirect URI for your computer — click **Copy**.
2. Open the [Google Cloud Console](https://console.cloud.google.com/projectcreate) and create a project (any name).
3. Enable the **Gmail API**: [APIs & Services → Library → Gmail API → Enable](https://console.cloud.google.com/apis/library/gmail.googleapis.com).
4. Open the **OAuth consent screen** ([link](https://console.cloud.google.com/apis/credentials/consent)), choose **External**, fill in the app name and your email, and add your own Gmail address under **Test users**. You can leave the app in Testing, or click **Publish app** later.
5. Open **Credentials** ([link](https://console.cloud.google.com/apis/credentials)) → **Create credentials → OAuth client ID → Web application**, and paste the copied redirect URI (default `http://localhost:3000/auth/google/callback`) under **Authorized redirect URIs**.
6. Paste the **Client ID** and **Client Secret** into Free Computer and click **Sign in with Google**. Choose your account and approve the Gmail permission. The Settings panel updates by itself.

Server operators can preconfigure this once with `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env` (aliases: `GMAIL_CLIENT_ID`, `GMAIL_CLIENT_SECRET`). Then every user of that server only needs to click **Sign in with Google**.

Notes:

- Tokens are stored in `.data/gmail-token.json` with owner-only permissions. Nothing goes to any server except Google.
- If the OAuth app stays in **Testing**, Google may expire the refresh token after 7 days. Reconnect in Settings, or publish the app (free for personal use; Google may show an "unverified app" warning).
- Google may block OAuth for some new accounts or Workspace setups, or a school/work admin may need to allow it. In that case use an app password below or sign in to Gmail in the virtual browser.
- `redirect_uri_mismatch`: the Authorized redirect URI in Google Cloud must match the one shown in Settings → Gmail character for character (scheme, host, port, `/auth/google/callback`).
- **No setup at all?** Click **Open Gmail in the virtual browser** in Settings → Gmail, sign in there once, and ask the AI to use the page directly.

### Option B: App password (no Google Cloud project, about 2 minutes)

The app connects to Gmail over IMAP/SMTP with a 16-character app password from Google. Open **Settings → Gmail → Or connect with an app password**.

1. Turn on **2-Step Verification** for your Google account: [myaccount.google.com/security](https://myaccount.google.com/security).
2. Open **App passwords**: [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords) and create one named **Free Computer**.
3. Copy the 16-letter password Google shows.
4. In Free Computer, open **Settings → Gmail**, enter your Gmail address and the app password, and click **Connect Gmail**. Spaces are fine.

Notes:

- An app password works only for this app. It is stored in `.data/gmail-app-password.json` with owner-only permissions and is sent only to `imap.gmail.com` (port 993, SSL) and `smtp.gmail.com` (port 465, SSL). You can revoke it at any time from your Google Account.
- School, work, or Advanced Protection accounts may not offer app passwords. Use Google sign-in above, or open Gmail in the virtual browser.
- "Could not reach imap.gmail.com:993" means your network blocks outbound port 993 (some cloud VMs and strict firewalls do). Try a normal home connection or a network that allows IMAP/SMTP.
- The app sends from the connected Gmail address. Replies use the original Message-ID so they stay in the same conversation.

What the AI can do with Gmail: list/search messages, read full messages and attachments, send email, reply, create and send drafts, mark read/unread, archive, trash (no permanent delete), list labels, and download attachments to `.data/downloads`.

---

## 3. Use it

Type in the chat box and press Enter (Shift+Enter for a new line). The AI plans, calls tools, looks at the results, and answers. Replies stream in as they are written; short plans appear before tool calls; tool cards show what ran; screenshots and generated images appear inside them.

Open the **Activity** tab at the top of the right panel to see everything the computer is doing: every tool call from the chat or from MCP clients (running, done, or failed, with time and duration), browser events and downloads, a summary of open tabs, Gmail and AI status, workspace size, and the MCP address. The **AI is driving** pill in the browser shows the current action. On phones, tap **Activity** in the header.

Examples that show the range:

- **YouTube:** "Search YouTube for Roblox gameplay, open the first video, and describe it." The AI uses `browser_search` + `browser_observe` + `browser_click` + `browser_screenshot` and can use `youtube_transcript` to read captions when they exist.
- **Cineby / streaming sites:** "Open Cineby, search for a Mario movie, and review it." The AI can browse and read what is publicly visible. It cannot bypass sign-in, age gates, DRM, geo-blocks or paywalls.
- **Image making:** "Generate an image of …" uses the free Pollinations API. Or tell it to use a free web image generator in the browser (`browser_navigate`, `browser_click`, `browser_type`).
- **News:** "What happened in the news today?" uses `browser_search` with the **News** engine (Google News) and reads the articles.
- **Gmail:** "Summarize my unread email." / "Reply to the email from Alex and say I'll be there at 6." / "Draft a message to …"

### Code studio, files and terminal

Open the **Code studio** tab at the top of the right panel. On a narrow window or phone, tap **Code** in the header.

- **Files** live in `.data/workspace/` on the server. The file tree shows folders and sizes. Click **+** to make a new file (folders are created from the path, for example `site/index.html`). Click a file to open it.
- **Editor** — change the text and click **Save** or press **Ctrl+S** / **Cmd+S**. **Reload** reloads the file from disk. The trash button deletes the file or folder after a confirmation.
- **Preview** — for `.html` files, click **Preview** to open a signed preview link in a new browser tab. Relative CSS, JavaScript and image files load from the same folder in the workspace. Links last 7 days. The AI can create the same link with `sandbox_preview`.
- **Terminal** — type a command and press Enter. It starts in `.data/workspace`. `cd folder` changes the folder for later commands; `cd ..` returns toward the workspace root. Output and exit codes show in the panel. Follow-up commands run inside the same folder until you clear it or change it back.
- **AI tools** — the AI can call `file_list`, `file_read`, `file_write`, `file_edit`, `file_delete`, `file_move`, `file_make_dir`, `file_search`, `terminal_run`, and `sandbox_preview`. For example: "Make a landing page in `site/index.html` with `style.css`, preview it, then change the headline colour." or "Write a Python script, run it, and fix the error."

How the coding sandbox is limited:

- File tools accept only relative paths inside `.data/workspace`. Paths with `..`, absolute paths, and symbolic links that point outside the workspace are rejected. Reads are capped at 512 KB, writes at 400,000 characters, and large files should be split or handled with the terminal.
- The terminal starts a non-interactive shell per command with a cleaned environment (no API keys or app secrets) and a timeout: default 15 seconds, maximum 55 seconds. Output is capped so huge logs cannot flood the chat. Long-running servers will not stay alive between commands.
- The terminal guard blocks parent paths (`..`), absolute, drive and home paths, system/process commands, raw network tools, local-network URLs, and commands that mention app data or secret files. `cd` inside the workspace is supported.
- **This guard is not an operating-system sandbox.** It reduces accidents; it is not a security boundary against a hostile AI or a cleverly crafted command. Run the app under a normal user account and do not put secrets in `.data/workspace`.
- Content inside workspace files is treated as untrusted data by the AI prompt. Ask the AI to show you a diff or read a file before running code you did not write.

Examples:

- "Create a responsive portfolio page in `portfolio/index.html`, add CSS in `portfolio/style.css`, then give me a preview link."
- "Write a Node script in `scripts/todo.js` that reads `todos.json` and prints the open items. Run it."
- "Search my workspace for 'TODO', change the heading in `site/index.html`, and delete the old draft."

The **browser panel** on the right is a real browser:

- Type a URL or search text in the address bar and press Enter. Use the engine dropdown to search with DuckDuckGo, Google, Bing, YouTube or Google News.
- **Click** inside the live view to click at that spot (sent right away). Double-click to double-click. The view captures your scroll wheel and keyboard. Click the address bar to type again.
- The live view is drawn on a canvas from smaller 1152×720 frames, so it stays smooth and does not flash between frames. On a phone or tablet: tap to click, double-tap to double-click, drag to scroll, and use the **Keys** button in the status bar to type. On a computer, clicking the page turns the keyboard on; **Hide keys** turns it off.
- While the AI is acting, an **"AI is driving"** pill is shown. You can still take over; the AI will see the page as it is when it next observes.
- The **+** button opens a new tab; the tab strip shows open tabs and close buttons. Back, forward and reload are in the toolbar.
- Use the **paperclip** in the chat to attach an image or file. Images are sent to the AI when vision is on. Uploaded files are saved in `.data/uploads` and can be attached to emails or uploaded to websites with `browser_upload`.

### Honest limits of any browser agent

- **Real websites decide what works.** Logins, CAPTCHA, bot checks, region locks, DRM, cookie walls and paywalls are outside the app's control. The system prompt tells the AI not to bypass them and to hand control back to you or report the blocker.
- **YouTube on cloud or VPN IPs** often shows *"Sign in to confirm you're not a bot"*. This is a YouTube check on the network address, not an app bug. On a normal home connection videos usually play without sign-in. If YouTube asks for sign-in, click the page and sign in yourself in the live view (or tell the AI to wait while you do).
- **"Watch" means inspect the page.** The AI is not a human watching a full video in real time. It combines page text, captions (`youtube_transcript`) and screenshots. It will say so instead of pretending it saw everything.
- **YouTube transcripts** need captions on the video. When captions are missing or blocked, the tool explains that instead of inventing a transcript.
- **Free image generation is rate-limited** (about 1 image per 45 seconds per network IP, shared IPs are often busy). Output is scaled to fit 768×768 and carries a small Pollinations wordmark. If the service is busy, the app retries for up to about 46 seconds, then returns a clear message so the AI can wait or try another route.
- **Free AI models** have daily limits, can be retired, and sometimes ignore tools or make mistakes. Check important results, especially email actions.

---

## 4. MCP server

The app exposes the same 48 tools over [Model Context Protocol](https://modelcontextprotocol.io). This lets other MCP clients (Claude Desktop, Cursor, VS Code, Claude Code, custom agents, scripts) drive the virtual computer, the coding workspace and terminal, and Gmail. The server sends client instructions, so an MCP client knows to start with `computer_status` or `browser_observe`.

The MCP server runs whenever the app runs (`npm start`).

### One-command setup

Run this in the project folder on the same computer:

```bash
npm run mcp:connect -- --client cursor
```

Replace `cursor` with `claude` (Claude Desktop), `vscode`, `claude-code`, or `all`. The command writes the right config file, backs up an existing file, and keeps your other MCP servers. Restart your client afterwards and look for the **free-computer** server. Use `npm run mcp:connect -- --print` to see the configs and paths without writing anything.

- **Claude Desktop** uses the local **stdio** server (own browser profile, `.data/browser-profile-mcp`).
- **Cursor**, **VS Code**, and **Claude Code** use the **HTTP** server, which shares this app's live browser, workspace, terminal, and Gmail login. Keep `npm start` running.
- The Settings → MCP & setup tab also shows ready-to-copy configs with your real URL and key.

### Remote: Streamable HTTP

- URL: `http://localhost:3000/mcp` (or `https://your-host/mcp`)
- Header: `Authorization: Bearer YOUR_ACCESS_KEY` (an `x-api-key` header is also accepted)
- Unauthorized requests get HTTP 401.

Paste this into a client that supports remote MCP servers:

```json
{
  "mcpServers": {
    "free-computer": {
      "type": "http",
      "url": "http://localhost:3000/mcp",
      "headers": {
        "Authorization": "Bearer YOUR_ACCESS_KEY"
      }
    }
  }
}
```

### Local: stdio

```json
{
  "mcpServers": {
    "free-computer": {
      "command": "npm",
      "args": ["run", "--silent", "mcp"],
      "cwd": "/absolute/path/to/free-computer"
    }
  }
}
```

On Windows, use `command: "cmd"` and `args: ["/c", "npm", "run", "--silent", "mcp"]` if `npm` is a `.cmd` shim on your machine.

The stdio server uses its own browser profile (`.data/browser-profile-mcp`), so it does not disturb the web app's tabs. Its browser starts when the first browser tool runs. The Settings → MCP & setup tab shows ready-to-copy configs with your real URL and key.

MCP SDK checks against the running server cover both transports: listing all 48 tools, auth rejection, file write/read/edit/search/delete, terminal commands and blocked commands, HTML previews with relative CSS/JS, browser navigation, console and network inspection, and `computer_status`. Clients that only speak stdio can use the stdio entry above; to reach the HTTP endpoint from such a client, use a free stdio-to-HTTP bridge such as `mcp-remote`.

MCP tools return text and, for screenshots/generated images, MCP image content. Long image generation respects the default 60-second MCP timeout by giving up with a clear error before that.

---

## Tools (52)

**Browser (21)**

`browser_search` · `browser_navigate` · `browser_observe` · `browser_read_page` · `browser_click` · `browser_type` · `browser_press` · `browser_scroll` · `browser_hover` · `browser_select` · `browser_wait` · `browser_back` · `browser_forward` · `browser_reload` · `browser_tabs` · `browser_screenshot` · `browser_upload` · `browser_list_downloads` · `browser_console` · `browser_network` · `browser_find`

Highlights: `browser_search` searches with a chosen engine and returns the loaded results snapshot. `browser_observe` returns a compact text snapshot (URL, title, scroll position, visible text, interactive elements with refs like `e12`, recent console errors, and failed network requests) and optionally a screenshot. `browser_click`, `browser_type`, `browser_hover` and `browser_select` accept element refs from the latest snapshot. `browser_tabs` opens, switches, lists and closes tabs. `browser_upload` accepts files only from `.data/uploads`, `.data/outputs`, `.data/downloads`, and `.data/workspace`. `browser_list_downloads` lists files from `.data/downloads`. `browser_console` reads JavaScript console messages and page errors, `browser_network` lists HTTP requests with status codes and failures, and `browser_find` finds text on the page and scrolls to it. Console logs and the network view are scoped to the current page load (the document request is kept; the buffer rolls over after 120 requests per tab). When vision is on, the agent automatically gets one fresh screenshot after each step that changes the browser.

**Gmail (13)**

`gmail_status` · `gmail_list_messages` · `gmail_read_message` · `gmail_send_message` · `gmail_reply` · `gmail_create_draft` · `gmail_list_drafts` · `gmail_send_draft` · `gmail_mark_read` · `gmail_archive` · `gmail_trash` · `gmail_list_labels` · `gmail_download_attachment`

All 13 work the same whether Gmail is connected with Google sign-in (OAuth) or an app password.

**Code (10)**

`file_list` · `file_read` · `file_write` · `file_edit` · `file_delete` · `file_move` · `file_make_dir` · `file_search` · `terminal_run` · `sandbox_preview`

Highlights: `file_write` creates or overwrites a file and can append; `file_edit` replaces an exact text match (or all matches); `file_delete` removes a file or folder; `file_search` searches file names and text inside `.data/workspace`; `terminal_run` runs a shell command inside the workspace with optional `cwd` and timeout; `sandbox_preview` returns a signed 7-day preview link for an HTML file.

**Creative (2)**

`generate_image` — free Pollinations image generation (prompt, width, height; default 768×768, max 1024). Saves to `.data/outputs` and returns the image.
`youtube_transcript` — fetches title, channel, views, description and timestamped captions for a YouTube video or Shorts URL.

**Utility (2)**

`get_current_time` — current time in any IANA timezone.
`computer_status` — one overview of the virtual computer: open browser tabs and active page, Gmail connection, AI model, workspace size, host details, memory, uptime, and available tools. Handy for MCP clients and for asking "what is the computer doing?".

**Memory (4)**

`memory_save` · `memory_search` · `memory_list` · `memory_delete`

Built-in long-term memory stored in `.data/memory/memories.json` (cloud-backed). Saved notes are added to the system prompt at the start of every chat, so the AI remembers the user, their preferences, projects, and earlier results in new sessions. The agent saves notes itself when the user asks it to remember something, or through `memory_save`. Duplicate notes are merged, and notes can be updated by id.

When **mcp.gd** is connected (Settings → Memory → **Sign in with mcp.gd**, an API token saved there, or `MCP_GD_TOKEN`), the account's MCP memory tools are listed live and exposed to the agent as `mcp_<tool>` (for example `mcp_store_text`, `mcp_get_file`). Tool count grows with the number of tools mcp.gd reports (the site lists 14).

---

## Configuration

Copy `.env.example` to `.env` and edit as needed. All variables are optional.

| Variable | Default | Purpose |
| --- | --- | --- |
| `PORT` | `3000` | Web app and MCP port. |
| `HOST` | `0.0.0.0` | Listen address. Use `127.0.0.1` to allow only this computer. |
| `APP_ACCESS_KEY` | auto-generated | Access key for the UI, API and MCP endpoint. If unset, a random key is created in `.data/access-key.txt`. |
| `PUBLIC_URL` | request host / browser origin | Public base URL used for preview links, the Gmail OAuth redirect URI, and the MCP URL behind a proxy. The web UI normally reports its own public origin automatically. |
| `HEADLESS` | headless (`true`) | Set to `false` to show the Chromium window on your desktop. |
| `BROWSER_CHANNEL` | `chromium-headless-shell` | Browser channel to launch: `chromium-headless-shell` (lightweight, default), `chromium`, `chrome`, or `msedge`. If the headless shell is not installed, the app falls back to full `chromium`. |
| `DATA_DIR` | `.data` | Folder for config, tokens, browser profiles, uploads, outputs, downloads, and the coding workspace. |
| `SYNC_URL` | none | Base URL of the Freebuff Sites Worker that stores cloud backups (`/sync`). When set, settings, Gmail tokens, memory, workspace files, uploads, and outputs are saved to the site's R2 bucket and restored on start. The Worker checks the app access key (Worker secret `SYNC_KEY`). |
| `GEMINI_API_KEY` | none | Optional Google Gemini API key for headless deployments (alias: `GOOGLE_API_KEY`). A key saved in Settings → AI wins. `OPENROUTER_API_KEY` and `AI_API_KEY` work the same way for those providers. |
| `MCP_GD_TOKEN` | none | Optional mcp.gd API token (mcp.gd → Dashboard → API Tokens) for the cloud memory tools. A token saved in Settings → Memory overrides it. Browser sign-in tokens are stored in `config.json` and refreshed automatically. |
| `MCP_GD_URL` | `https://mcp.gd/mcp/sse` | Optional override for the mcp.gd MCP-over-SSE address used when no URL is saved in Settings. |
| `BACKEND_ID` | none | Instance id on multi-backend deployments (for example `fc2`). Only the backend the Worker names as leader saves the cloud snapshot; others stay warm stand-bys. Leave unset for local or single-instance use. |
| `PEER_URLS` | none | Comma-separated URLs pinged every 5 minutes (`/health`, `PEER_INTERVAL_MS` to change) so the keep-alive pinger stays awake. |
| `PING_URLS` | none | Used by `npm run pinger`: comma-separated backend base URLs to ping every 4 minutes (`PING_INTERVAL_MS` to change). |
| `BROWSER_UA` | phone Chrome UA | Optional user-agent override for the virtual browser. The default is a phone user agent so heavy sites load their lighter mobile pages; set a desktop Chrome UA if you prefer desktop pages. |
| `POLLINATIONS_IMAGE_BASE_URL` | `https://image.pollinations.ai` | Override for the image API base URL (used by tests/mocks). |
| `GOOGLE_CLIENT_ID` | none | Optional preconfigured OAuth Client ID for **Sign in with Google**. Aliases: `GMAIL_CLIENT_ID`. Saved credentials in Settings override it. |
| `GOOGLE_CLIENT_SECRET` | none | Optional preconfigured OAuth Client Secret for **Sign in with Google**. Aliases: `GMAIL_CLIENT_SECRET`. |

Files in `.data/`:

- `config.json` — AI settings and Gmail OAuth client ID/secret (owner-only permissions).
- `gmail-token.json` — Gmail OAuth tokens, written after you connect Gmail with OAuth.
- `gmail-app-password.json` — Gmail address and app password, written after you connect with an app password (owner-only permissions).
- `workspace/` — coding sandbox files, with `workspace/.tmp` for temporary terminal files. HTML preview links serve files from this folder.
- `memory/memories.json` — built-in long-term memory notes.
- `access-key.txt` — generated access key.
- `browser-profile/` and `browser-profile-mcp/` — Chromium cookies, logins and cache.
- `uploads/`, `outputs/`, `downloads/` — user files and results.

---

## Security and privacy

- **Single-user app.** One access key protects the API, Socket.IO, uploads, settings, the coding studio API and the MCP endpoint. `/health` is public. Preview links are public to anyone who has the signed link and expire after 7 days. The Gmail OAuth callback is protected by a random one-time state value that expires after 15 minutes.
- **Do not expose it to the open internet casually.** If you put it behind a tunnel or reverse proxy, use HTTPS and a long random `APP_ACCESS_KEY`, and set `PUBLIC_URL`.
- **The AI can take real actions**: sending or trashing email, clicking buttons, filling forms, downloading files. There is no extra confirmation dialog. Watch important tasks and check results.
- **Local network protection.** The virtual browser only opens `http`/`https` and refuses localhost, private network addresses, link-local/metadata addresses and `.local`/`.internal` hosts. This reduces risk from a prompt that asks the AI to visit `http://127.0.0.1:...`. It is not a full security boundary.
- **File allow-list.** Email attachments and browser uploads are only accepted from `.data/uploads`, `.data/outputs`, `.data/downloads` and `.data/workspace`; path traversal is rejected.
- **Coding sandbox guard.** File tools and preview links stay inside `.data/workspace` (path traversal and escaping symlinks are rejected). The terminal blocks parent/absolute/home paths, system commands, raw network tools, local-network URLs and secret file names, clears app secrets from its environment, and times out commands. This is an accident guard, not a true OS sandbox.
- **Gmail app password.** Stored only in `.data/gmail-app-password.json` with owner-only permissions. It is sent only to Gmail's IMAP and SMTP servers.
- **Activity log.** Kept in memory for the current server run (last 250 actions) and sent only to logged-in web UI connections. It is not written to disk.
- **No credential exfiltration built in.** API keys, OAuth secrets and tokens stay in `.data/` and are sent only to the provider you configured. The browser profile stores whatever cookies sites set; anyone with access to your computer account can read it.
- **No bypassing protections.** The agent prompt forbids bypassing logins, CAPTCHA, DRM, paywalls or region locks. If a site blocks automation, take over manually or stop.

---

## Scripts

| Command | What it does |
| --- | --- |
| `npm run setup` | Installs Playwright Chromium. |
| `npm start` | Starts the app and MCP HTTP server (needs `npm run build` first for the web UI). |
| `npm run dev` | Starts the server with auto-reload for development (run `npm run build` for the UI or use the existing `dist/`). |
| `npm run build` | Builds the React UI into `dist/`. |
| `npm run pinger` | Starts the tiny keep-alive service used on a fourth free Render workspace (pings `PING_URLS` every 4 minutes). |
| `npm run mcp` | Starts the MCP server over stdio. |
| `npm run mcp:connect -- --client <claude\|cursor\|vscode\|claude-code\|all>` | Writes the MCP client config for you (use `--print` to preview without writing). |
| `npm run typecheck` | Type-checks the UI and server. |
| `npm test` | Runs the 23-test offline suite: browser helpers, tool validation, agent loop ordering and step limits, model listing, image retry/notice handling, MCP client configs, coding sandbox file/preview/terminal checks, and Gmail app-password helpers. |

Project layout:

```
src/
  server/
    index.ts       Express + Socket.IO app, REST API, Gmail OAuth callback
    browser.ts     Playwright browser manager, snapshots, console/network capture, actions, safety checks
    ai.ts          OpenAI-compatible streaming agent loop, auto screenshots, presets helpers, model listing, memory prompt
    tools.ts       52 tool definitions and execution (plus live mcp.gd memory tools)
    memory.ts      Built-in long-term memory notes (save, search, list, delete, prompt block)
    mcp-gd.ts      mcp.gd cloud memory client (MCP over SSE, OAuth sign-in with PKCE + refresh, or API token; remote tools as mcp_*)
    cloud-sync.ts  Cloud backup save/restore, active-backend leader gate, stand-by handling
    keepalive.ts   Peer keep-alive pings (PEER_URLS)
    pinger.ts      Keep-alive service for the extra Render workspace (npm run pinger)
    gmail.ts       Gmail service facade, Google OAuth backend, and MIME/email helpers
    gmail-imap.ts  Gmail app-password backend over IMAP/SMTP
    sandbox.ts     Coding workspace file tools, terminal guard, HTML preview links
    image.ts       Pollinations image generation with bounded retries
    mcp.ts         MCP server (tools exposed over HTTP and stdio)
    mcp-clients.ts MCP client config builders (Claude Desktop, Cursor, VS Code, Claude Code)
    mcp-connect.ts One-command MCP client setup CLI
    stdio.ts       stdio MCP entry point
    config.ts      Config, paths, access key, Google OAuth env defaults
    browser-env.ts Local browser environment helpers
  client/          React UI (App, ChatPanel, BrowserPanel, CodePanel, ActivityPanel, SettingsPanel, styles)
  shared/          Shared TypeScript types
tests/             Node test files (run with npm test)
```

---

## Troubleshooting

- **"Chromium is not installed yet"** — run `npm run setup`. On Linux, missing shared libraries need `npx playwright install --with-deps chromium` (or `sudo npx playwright install-deps chromium`).
- **Port 3000 already in use** — set `PORT=3100` in `.env` and restart. Then use the new port in the URL and in the Gmail redirect URI.
- **Login says the access key is wrong** — read `.data/access-key.txt`, or set `APP_ACCESS_KEY` in `.env` and restart.
- **Gmail app password rejected** — check that 2-Step Verification is on, copy a fresh 16-character app password from [myaccount.google.com/apppasswords](https://myaccount.google.com/apppasswords), and make sure you paste it into the app-password field, not your normal Google password. Spaces and dashes are fine.
- **No "App passwords" option** — school, work, and Advanced Protection accounts can block them. Use **Sign in with Google** above, or sign in to Gmail by hand in the virtual browser.
- **"Sign in with Google" asks for a Client ID** — paste your Client ID and Client Secret into the Sign in with Google card (or set `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` in `.env` and restart), then click **Sign in with Google**.
- **Google sign-in was not completed** — check that you added the Test user (Testing mode) and that the redirect URI matches exactly. If the popup was blocked, allow popups for this site or use the sign-in link shown in the panel.
- **"Could not reach imap.gmail.com:993"** — your network blocks outbound IMAP/SMTP ports. Try another network or allow ports 993 and 465; this is common on cloud VMs.
- **Gmail `redirect_uri_mismatch`** — the Authorized redirect URI in Google Cloud must match the one shown in Settings → Gmail character for character (scheme, host, port, `/auth/google/callback`). If you use a proxy or `PUBLIC_URL`, set `PUBLIC_URL` and register that URI.
- **Gmail "Access blocked" / app not verified** — add your Gmail address as a **Test user** on the OAuth consent screen while the app is in Testing, or use the advanced "continue" link for your own app.
- **AI error 401/403** — wrong or missing API key for the selected provider.
- **AI error 404** — model name is wrong or retired. Click **Load models** and pick again.
- **AI never uses tools or answers oddly** — the model is weak at tool calling or vision. Try `openrouter/free`, a Gemini Flash model, or a larger local model; turn off vision for text-only models.
- **AI says image generation is busy** — Pollinations' free tier allows about one image every 45 seconds per network IP. Wait and retry, or ask the AI to use a free browser-based image generator.
- **YouTube shows "Sign in to confirm you're not a bot"** — YouTube is checking the IP address (common on cloud/VPN networks). Use a home connection, or click the page and sign in manually in the live view.
- **YouTube transcript unavailable** — the video has no captions, or YouTube did not serve them to this network. The tool reports this honestly.
- **Terminal says a path or command is blocked** — commands must stay inside `.data/workspace` with relative paths. Use `cd folder` to change folders, pass `cwd` to the tool, and avoid `..`, leading `/`, `~`, drive letters, system commands and app data names.
- **Preview link expired or shows Not Found** — create a new link with the **Preview** button or `sandbox_preview`. Links expire after 7 days, and files deleted from the workspace cannot be previewed.
- **Preview link opens an internal address behind a proxy** — set `PUBLIC_URL` to the public address (for example `https://computer.example.com`), or open the app through its public URL so the web UI can report its origin.
- **MCP client cannot connect** — run `npm run mcp:connect -- --client <claude|cursor|vscode|claude-code|all>`, then fully quit and reopen the client. Use the exact URL and `Authorization: Bearer <access key>` header for manual setup. For remote clients behind a proxy, set `PUBLIC_URL`. For stdio, run from the project folder so `npm run --silent mcp` resolves. Inspect a config without writing with `npm run mcp:connect -- --print`.
- **MCP client shows the server but no tools** — check the JSON syntax of the config file, restart the client, and make sure `npm start` is running for the HTTP clients (Cursor, VS Code, Claude Code). Claude Desktop uses stdio and does not need the app running, but it does need the project dependencies installed (`npm install`).
- **UI shows old version after an update** — run `npm run build` again and restart.

---

## What was verified, and what needs your accounts

- Verified on this build (v1.2.0): typecheck, production build, all 23 offline tests (browser helpers, tool validation, agent loop, model listing, image retry/notice handling, MCP client configs, coding sandbox file/preview/terminal tests, and Gmail app-password helper tests).
- MCP checks against the running app: SDK clients over HTTP and stdio list all 48 tools; HTTP rejects requests without a key (401); `computer_status`, `browser_navigate`, `browser_observe`, `browser_find`, `browser_console`, `browser_network`, and file write/read/delete work over both transports. `npm run mcp:connect` was tested with `--print`, `claude`, `cursor` (including merging an existing config with a backup), and `all` (`claude`, `cursor`, `vscode`, `claude-code`), and the written config files were parsed and checked. The `GOOGLE_CLIENT_ID` / `GOOGLE_CLIENT_SECRET` environment fallback was checked directly.
- Browser log checks on a local test page: console log/warn/error, uncaught page errors, 200 and 404 requests, failed requests, text search, console errors and failed requests in observations, and per-page scoping after navigation.
- Browser UI check with Playwright against a mock streaming AI server: login, Activity tab listing MCP actions and the 48-tool status, Gmail panel with the open Google sign-in card above the app-password card (steps, OAuth fields, redirect URI, primary button, and "Open Gmail in the virtual browser"), MCP tab with 48 tools and one-command setup, live streamed text with caret, persisted narration note, tool card, final markdown answer, new Activity entries for the chat and browser actions, and no console or page errors. The mock AI request log confirmed `stream: true`, 48 tools sent, and a fresh screenshot attached on the second step.
- Earlier checks also covered browser automation (search, click, tabs, uploads, screenshots, history), YouTube search/click and transcript flows, Gmail OAuth start/callback validation with dummy credentials, Code studio editing/terminal/preview, and a full UI chat run against a mock OpenAI-compatible AI server with vision and parallel tool calls.
- Needs your accounts or network to test live: **real Google OAuth sign-in and Gmail OAuth mailbox actions**, **real Gmail app-password connection and mailbox actions**, **live OpenRouter/Gemini calls** (your API key), **local Ollama** (your machine), and **real Pollinations image success**. The development VM could not reach `imap.gmail.com:993`, so app-password connections showed the network error clearly; the shared cloud IP was rate-limited by Pollinations in earlier checks, so image success is covered by mock tests. Real MCP client apps (Claude Desktop, Cursor, VS Code, Claude Code) were not launched here; their written config files and the MCP server itself were tested.
- Real websites can change or block automation at any time (YouTube bot checks on cloud IPs, Cineby availability, Google sign-in, etc.).
- Built-in free AI and cloud backup: with no AI key set, the default **Free · No key** provider completed a real task ("open example.com and tell me the page title") with all 48 tools and the screenshot step, on the local server and on the live preview. Cloud backup saved settings and workspace files through the Worker to the site's R2 bucket, rejected requests without the access key (401), and restored both into a fresh data folder. Busy or rate-limited relays fall through to the next public gateway automatically (for example when free.ai hits its daily limit, Kilo or OVHcloud answers).
- Long-term memory (local test): a local mock of an mcp.gd SSE server checked the connection with a bearer token, rejected a bad token with a clear message, and listed and called remote tools as `mcp_store_text` and `mcp_get_file` (54 tools total with the 2 mock tools; 52 built in). Built-in `memory_save`, `memory_search`, `memory_list`, and `memory_delete` worked over the MCP endpoint. A real free-AI chat run saved a note with `memory_save` ("My favorite color is emerald.") and a second chat answered "Your favorite color is emerald." with no tools, from the memory added to its prompt. The **Settings → Memory** tab listed the note, rejected a bad token, reconnected with the good one, and deleted the note, with no console errors. The real mcp.gd service was not called here because it needs your mcp.gd API token.
- Multi-backend failover (local test with two app instances and local Wrangler): the Worker sent traffic to the active backend (`x-fc-backend: fc2`), the standby stayed in stand-by without saving, and after the active backend was stopped the next request was answered by the standby (`x-fc-backend: fc3`), which merged the newest snapshot (including a file written just before the failover) and took over the save loop. A fresh instance of the stopped backend restored the snapshot and came back as a standby without taking leadership back. The keep-alive pinger reported 200 from the live backend.
- Gemini connection and smoother UI (local test with a mock Gemini server): a wrong Gemini key was rejected with a clear error and was not saved; a good key was checked, saved, and shown as connected (`configured: true`, `hasApiKey: true`); **Load models** returned the fastest Flash models first and picked `gemini-3.8-flash`; two streamed chats worked (a plain answer in 63 ms and a `computer_status` tool round trip in 158 ms against the local mock). In the browser UI, the live view painted a 1152×720 frame on a canvas with no stuck overlay, a click turned keyboard mode on at once, the Settings → AI Gemini flow rejected a bad key and connected a good key, and the chat reply streamed from the mock Gemini endpoint. The real Google endpoint answered (HTTP 403 without a key, as expected); real Gemini answers with your key were not tested here. Typecheck, production build, and all 23 offline tests passed.
- Live check on the deployed preview (code commit `0ffc6cc`): the preview served the new bundle (`index-C6Bkz6aP.js`); the live browser view painted a 1152×720 canvas frame through the Worker and a Render backend about 9 seconds after login (virtual browser cold start), a canvas click turned keyboard mode on, and Settings → AI showed **Google Gemini** with the **Connect Gemini** button and the new help text. No console errors. `/api/status` showed 52 tools. Real Gemini answers with a user's own key are still to be checked after a key is added in Settings → AI.
- mcp.gd browser sign-in, instant key backup, and full-screen live view (local test): against local mock OAuth + MCP + cloud-sync servers, the app registered one OAuth client, built a PKCE S256 authorize URL with read/write scope, completed the authorization-code exchange, auto-refreshed an expiring access token, listed 2 remote tools (54 tools total), saved tokens to `config.json` and pushed them to the cloud snapshot before the callback returned, rejected bad state and denied consent with a clear error page, cleared OAuth + API token on Disconnect, and still connected with an API token. 27/27 flow checks passed. Saving AI settings pushed the new key into the cloud snapshot before the HTTP response finished (the snapshot save was logged 3 ms before the response was received), so an immediate redeploy keeps the key. In the Playwright UI (25/25 checks): full-screen covered the 1440×900 and 390×844 viewports with the toolbar visible, the prompt bar floated at the bottom, a prompt sent from it streamed the answer into the focus HUD while the page stayed full screen, Esc inside the prompt box did not exit and Esc outside did, the API token field stayed tucked in "Use an API token instead", and "Sign in with mcp.gd" went authorize → callback → `/?mcpGd=connected`, opened Settings → Memory, and showed connected with 2 tools and no console errors. Real mcp.gd approval by the user and real Gemini answers with the user's key were not tested here.
- Live multi-account mesh (four free Render workspaces): `free-computer-2` (`fc2`) and `free-computer-3` (`fc3`) run as warm app backends, `free-computer-watch` runs the keep-alive pinger, and the original `free-computer` (`fc1`) is the cold last fallback. Checked through the live preview Worker: traffic went to the leader (`x-fc-backend: fc2`), `/sync/leader` returned `{"ok":true,"leader":"fc2","backends":["fc2","fc3","fc1"]}`, `/api/status` listed 52 tools (4 memory tools) plus the memory status, fc2 was leader and saved the snapshot, and fc3 stayed in stand-by without saving. A text file written through the Worker was saved to R2. When fc2 was suspended, the next request was answered by fc3 (`x-fc-backend: fc3`), the leader record moved to fc3, and fc3 restored the snapshot and served the file. fc2 came back as a stand-by after a new deploy, and the leader stayed fc3. A plain restart of fc2 restored the snapshot with no failed requests. The pinger reported 200 for both warm backends. The real mcp.gd server was not called here because it needs your mcp.gd API token.
- Render Free deploy: the included `Dockerfile` builds on Render's build service and the app runs on a free 512 MB instance. Checked on the live service: `/health` returns 200; login returns 200 with the access key and 401 without it; MCP over HTTPS lists all 48 tools, and `computer_status`, `browser_navigate`, `browser_observe`, and `browser_screenshot` work with Chromium (on example.com); the web UI logs in, shows the Activity tab and the live browser card, and has no console errors. The Docker image was not built in the development VM because Docker is not installed there; the build and server start steps were run directly on the VM.
