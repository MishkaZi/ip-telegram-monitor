# CLAUDE.md

This file provides guidance to Claude Code (claude.ai/code) when working with code in this repository.

## Project Overview

IP Monitor is a TypeScript Node.js application that monitors external IP address changes and sends Telegram notifications. It runs as a systemd service with periodic IP checks (every 5 minutes by default) and provides an interactive Telegram bot for querying IP status.

## Development Commands

**Development (with hot reload):**
```bash
npm run dev
```

**Build:**
```bash
npm run build
```

**Production:**
```bash
npm start  # Runs compiled dist/index.js
```

**Utilities:**
```bash
npm run get-chat-id     # Helper to retrieve Telegram chat ID
npm run test:ip         # Test IP checker service independently
npm run test:weather    # Fetch live weather + preview the Telegram briefing
npm run test:imgen      # ImGen status; add a prompt to generate one image into data/
npm clean               # Remove dist and node_modules
```

## Architecture

### Service Layer Pattern

The application uses a clean service-based architecture with four main services that are orchestrated by the main `IPMonitor` class:

1. **TelegramService** (`src/services/telegram.ts`) - Handles all Telegram bot interactions
   - Message sending with retry logic (exponential backoff)
   - Command handling (/start, /ip, /status, /history)
   - **Security**: Only responds to authorized chat ID (configured in .env)
   - Custom keyboard for user interaction

2. **IP Checker Service** (`src/services/ip-checker.ts`) - Fetches external IP
   - Fallback strategy: tries multiple IP services (ipify.org, icanhazip.com, my-ip.io)
   - Timeout handling (10 seconds default)
   - Basic IP validation (IPv4/IPv6 patterns)

3. **Storage Service** (`src/services/storage.ts`) - File-based persistence
   - `data/current-ip.txt` - stores last known IP
   - `data/ip-history.json` - array of IPHistoryEntry objects
   - History operations: append-only, newest-first retrieval

4. **Weather Services** - Daily morning weather briefing with extreme-weather alerts
   - `src/services/weather-checker.ts` - Fetches forecast + airborne dust from Open-Meteo (free, no API key). Dust data (µg/m³) enables hamsin/sharav/dust-storm detection.
   - `src/services/weather-monitor.ts` - Schedules a daily briefing at `WEATHER_NOTIFY_HOUR` (default 7am `Asia/Jerusalem`) via a self-rescheduling `setTimeout` (DST-safe), evaluates threshold-based alerts (heat, sharav, dust, wind/hurricane, storms, cold), and sends via Telegram. Also serves the on-demand "🌤 Weather" button.
   - All thresholds and the location are configurable via `WEATHER_*` env vars (see `.env.example`); all have defaults, so no config is required to run.

5. **Image Generation (ImGen)** - Generate images on the gaming PC
   - `src/services/imgen-client.ts` - axios client for the ImGen web app (`/srv/apps/imgen`, `IMGEN_BASE_URL`, Bearer `IMGEN_API_KEY`). ImGen owns all ComfyUI/Wake-on-LAN logic; the bot never talks to the PC directly.
   - `src/services/imgen-monitor.ts` - polls status every `IMGEN_STATUS_INTERVAL_MS`, announces online/offline transitions (2 identical readings, first reading is a silent baseline; after "Wake PC" the online message is sent even if `IMGEN_NOTIFY_STATUS=false`), per-chat settings (model/aspect/count/style) in `data/imgen-settings.json`, `buildRequest`, `waitForJob` (2 s polling, cancels after `IMGEN_TIMEOUT_MS`; terminal statuses come from `IMGEN_SETTLED`, which
     includes ImGen's `expired` = held for a game past its limit, reported to the chat as "send it again").
   - Telegram UI in `telegram.ts`: "🎨 Image" submenu (✏️ New Image, ⚙️ Image Settings, 📡 Image Server, ⚡ Wake PC), commands `/img <prompt>`, `/image`, `/imgset`, `/imgstatus`, `/wake`, `/cancel`. Progress is one message edited at most every 3 s; results are JPG photos with inline "🔁 Again" and "📄 PNG" (sent as document).
   - **Prompt routing:** "✏️ New Image" puts the chat in `pendingImagePrompt` and sends a force-reply starting with `IMAGE_PROMPT_HEADER`. The pending check runs before the command chain; replies quoting that header are routed to images *before* the generic `msg.reply_to_message` → torrent-search catch-all. Keep that order when adding reply-based flows.
   - **Gaming mode:** ImGen holds new jobs while the PC is gaming (`status.gaming.active`, job status `held`). The status line shows "🎮 PC busy (gaming)", the progress message says the image starts when the game closes, and `waitForJob` doesn't count held time toward `IMGEN_TIMEOUT_MS`.
   - Inline buttons use short tokens into `imageRequests` (64-byte `callback_data` limit). `handleCallbackQuery` rejects queries from chats other than `TELEGRAM_CHAT_ID`.

6. **Logger** (`src/utils/logger.ts`) - Centralized logging
   - Console output in development
   - File output (`logs/ip-monitor.log`) in production
   - Used by `getLogger()` throughout the codebase

### Main Application Flow

The `IPMonitor` class in `src/index.ts` coordinates the lifecycle:

1. **Startup** - Load config → initialize services → perform initial IP check
2. **Monitoring Loop** - `setInterval()` calls `checkAndNotify()` every CHECK_INTERVAL_MS
3. **Change Detection** - Compare fetched IP with stored IP, notify if different
4. **Bot Commands** - Telegram service listens for commands in parallel
5. **Graceful Shutdown** - Handle SIGTERM/SIGINT signals

### Configuration and Validation

Environment configuration (`src/config/env.ts`) uses Zod for runtime validation:
- **Fail-fast principle**: Invalid config stops app at startup with clear error messages
- Type-safe exports via `z.infer<typeof envSchema>`
- Automatic `.env` loading via dotenv

Required variables: `TELEGRAM_BOT_TOKEN`, `TELEGRAM_CHAT_ID`

### Critical Implementation Details

**Telegram Bot Security (src/services/telegram.ts:89-101)**
- All incoming messages are checked against authorized `TELEGRAM_CHAT_ID`
- Unauthorized users receive "🚫 Unauthorized" message
- This prevents bot abuse when token is exposed

**Error Handling Philosophy**
- IP check failures are logged but don't crash the app (next interval will retry)
- Telegram send failures use retry logic with exponential backoff
- History save failures are logged but not thrown (nice-to-have vs critical)

**TypeScript Configuration**
- Strict mode enabled with `noUnusedLocals`, `noUnusedParameters`, `noUncheckedIndexedAccess`
- CommonJS modules (Node.js standard)
- Scripts excluded from compilation (use tsx for direct execution)

## Production Deployment

Application runs as systemd service at `/etc/systemd/system/ip-monitor.service`:
- User: `claude-user`
- WorkingDirectory: `/srv/apps/ip-monitor`
- Requires writable: `data/` and `logs/` directories
- Environment loaded from `/srv/apps/ip-monitor/.env`

**Service management:**
```bash
sudo systemctl status ip-monitor
sudo systemctl restart ip-monitor
journalctl -u ip-monitor -f  # View logs
```

## Data Storage Structure

**`data/current-ip.txt`** - Plain text file with single IP address

**`data/ip-history.json`** - Array of objects:
```json
[
  {
    "ip": "123.45.67.89",
    "previousIp": "123.45.67.88",
    "timestamp": "2024-01-15T10:30:00.000Z"
  }
]
```

## Common Modification Scenarios

**Adding a new Telegram command:**
1. Add command handler to `TelegramService.handleMessage()` (src/services/telegram.ts:89)
2. Add method to handle the command logic
3. Optionally add keyboard button in `getKeyboard()` (src/services/telegram.ts:61)

**Changing IP check interval:**
- Modify `CHECK_INTERVAL_MS` in `.env` (value in milliseconds)
- 300000 = 5 minutes (default)

**Adding new IP service provider:**
- Add URL to `IP_SERVICES` array in `src/services/ip-checker.ts:22`
- Service must return plain text IP address
