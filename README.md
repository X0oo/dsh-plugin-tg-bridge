# dsh-plugin-tg-bridge

DeepSeek Harness (DSH) ↔ Telegram remote bridge plugin for **DSH 0.4.x** (`^0.4.0-rc.2`).

Control your DSH agent from Telegram in both **DSH Desktop** (`desktop` profile) and **DSH Web** (`web` profile): send prompts, receive streaming replies and live tool progress, answer approval and question prompts via inline buttons (or free-text replies), switch/create/rename sessions, switch models and reasoning effort, change permission presets, inspect token/context stats, and manage authorized users and groups. Includes a native **Plugins** page settings panel (English / 中文 / 한국어).

## What changed in v0.2.0 (DSH 0.4.x compatibility)

- **Native in-process Host integration**: Replaced the removed 0.1.x HTTP/WebSocket `/api/*` and `/api/events.mux` endpoints with direct DSH 0.4.x Host services (`sessionController`, `sessions`, `agents`, `modelController`, `agentPresets`, `permissionPresets`, `settings`) and Cordis event/waterfall hooks (`session/event`, `approval/request`, `user-questions/request`). Works in both **Desktop** and **Web** profiles without loopback port/auth issues.
- **Volatile Config + Plugins UI**: Uses `@deepseek-ai/schemastery` `.volatile()` schema with `loader/volatile-update`, and mounts its settings form directly into the Plugins page (`plugins.bundle.config` + `ctx.configForms`) with automatic secret redaction.
- **Zero runtime dependencies**: Host-provided `@deepseek-ai/schemastery` resolves via DSH's profile module router; no `dist/` bundle or `npm install` needed.
- **Display metadata & i18n**: Ships `locale/{en,zh,ko}.json`, `icon.svg`, `engines.dsh`, and trilingual Telegram commands/replies/UI (`en`, `zh`, `ko`).

## Requirements

- DeepSeek Harness `>= 0.4.0-rc.2`
- Node.js `>= 24.22.3` (bundled in DeepSeek Harness Desktop)

## Installation

### Option 1: From the DSH Plugins page (recommended for Desktop & Web)

1. Open **Plugins** in DeepSeek Harness.
2. Click **Add plugin** and enter either:
   - the release tarball URL (recommended, avoids Windows `pnpm`/`git ls-remote` issues):
     `https://github.com/X0oo/dsh-plugin-tg-bridge/releases/latest/download/dsh-plugin-tg-bridge.tgz`
   - or the absolute path to your local clone directory.
3. Enable **Telegram remote** and configure your Bot Token and allowed Chat IDs directly on the plugin's page.

### Option 2: CLI (`dsh plugin`)

Install into the `web` or `desktop` profile using the release tarball:

```bash
# For DSH Desktop
dsh plugin --profile desktop add https://github.com/X0oo/dsh-plugin-tg-bridge/releases/latest/download/dsh-plugin-tg-bridge.tgz

# For DSH Web
dsh plugin --profile web add https://github.com/X0oo/dsh-plugin-tg-bridge/releases/latest/download/dsh-plugin-tg-bridge.tgz
```

Or install from a local directory:

```bash
dsh plugin --profile desktop add /path/to/dsh-plugin-tg-bridge
```

## Configuration

**Priority (highest wins):** Environment variables (`TG_*`) > Plugins UI / `cordis.patch.yml` > Defaults.

### Option A: Plugins settings page (recommended)

Open **Plugins → Installed → Telegram remote** and fill in:

- **Bot token** (from `@BotFather`; stored redacted and never sent back to the browser)
- **Allowed users/groups** (one `chatId` per line, optional label; e.g. `123456789` or `-1001234567890 Team`)
- **Admin chat IDs** (one `chatId` per line)
- **Asker-only buttons** (`askerRequired`, default `true`)
- **Telegram API base URL** (default `https://api.telegram.org`)
- **Poll timeout (seconds)** (default `25`; use `2` if behind a proxy)

Saving hot-reloads the bridge immediately without restarting DSH.

### Option B: Profile `cordis.patch.yml`

In `$DSH_HOME/profiles/<web|desktop>/cordis.patch.yml`:

```yaml
- id: tg-bridge
  name: dsh-plugin-tg-bridge
  config:
    botToken: '<YOUR_BOT_TOKEN>'
    allowedUsers:
      - chatId: '123456789'
        label: Me
    adminChatIds:
      - '123456789'
    tgApiBase: 'https://api.telegram.org'
    pollTimeoutSeconds: 25
```

### Option C: Environment variables

```bash
export TG_BOT_TOKEN='<YOUR_BOT_TOKEN>'
export TG_ALLOWED_CHAT='<YOUR_CHAT_ID>'
export TG_API_BASE='https://api.telegram.org'
export TG_POLL_TIMEOUT_SECONDS=25
dsh web
```

### Configuration reference

| Field | Env var | Default | Description |
| --- | --- | --- | --- |
| `botToken` | `TG_BOT_TOKEN` | — | Telegram bot token from `@BotFather` (required) |
| `allowedChat` | `TG_ALLOWED_CHAT` | `""` | Legacy single-chat allowlist entry |
| `allowedUsers` | — | `[]` | Authorized chats: `[{ chatId, label? }]` |
| `adminChatIds` | — | `[]` | Admin chat IDs (see all sessions, manage access, `/restart`) |
| `askerRequired` | — | `true` | Restrict approval/question buttons to the turn initiator |
| `tgApiBase` | `TG_API_BASE` | `https://api.telegram.org` | Telegram Bot API base URL (configurable for proxies) |
| `pollTimeoutSeconds` | `TG_POLL_TIMEOUT_SECONDS` | `25` | `getUpdates` long-poll timeout (use `2` behind proxies) |
| `stateFile` | `TG_STATE_FILE` | `$DSH_HOME/tg-bridge-state.json` | Persisted bridge state file |
| `turnTimeoutMs` | `TG_TURN_TIMEOUT_MS` | `600000` | Turn timeout notification threshold (ms) |
| `tgTimeoutMs` | `TG_TG_TIMEOUT_MS` | `30000` | Telegram API request timeout (ms) |
| `dshTimeoutMs` | `TG_DSH_TIMEOUT_MS` | `15000` | DSH Host service call timeout (ms) |

## Telegram commands

| Command | Description |
| --- | --- |
| `/start` | Check online status (unauthorized private chats receive their Chat ID) |
| `/sessions` | List sessions (admins see all DSH sessions including UI-created ones) |
| `/use <num\|ID\|title\|new>` | Switch to a session or create a new one with preset picker |
| `/models` | List available models and current session selection |
| `/model <num>` | Switch the current session's model (with reasoning effort picker) |
| `/rename <title>` | Rename the current session |
| `/effort` | Adjust reasoning effort via inline buttons |
| `/permission` | View/switch the current session's permission preset |
| `/permission default <name>` | Change the default permission preset for new sessions |
| `/status` | Online status, model, agent mode, tokens, context pressure, turns, permissions |
| `/users` | List authorized users/groups (admin only) |
| `/grant <chatId>` | Authorize a user or group (admin only; `/grant` in a group authorizes it) |
| `/revoke <chatId>` | Remove authorization (admin only) |
| `/admin [off] <chatId>` | Grant or revoke admin privileges (admin only) |
| `/restart` | Restart `dsh web` via detached Node watchdog (admin only; Web CLI profile) |
| `/help` | Role- and chat-aware command list |

## Module layout

```text
package.json       DSH 0.4.x bundle & client manifest
cordis.patch.yml   Bundle patch inserting the tg-bridge entry
icon.svg           Plugin icon (36x36 SVG)
locale/            Plugin display metadata (en, zh, ko)
lib/index.js       Host plugin entry (volatile Config + Cordis event/waterfall hooks)
lib/bridge.js      Bridge core (Telegram poller, commands, approval/question prompts)
lib/client.js      Plugins page settings panel (plugins.bundle.config + ctx.configForms)
lib/markdown.js    GFM -> Telegram MarkdownV2 converter
lib/telegram.js    Minimal Telegram Bot API client
lib/home-local.js  $DSH_HOME path resolver
```

## Troubleshooting

1. **409 Conflict (`terminated by other getUpdates request`)**: Only one poller may run per bot token. Stop any other running bridge instance using the same token.
2. **Proxy long-polling conflicts**: Set `pollTimeoutSeconds` to `2` when routing through an HTTP proxy.
3. **Settings page not visible**: Confirm the plugin is enabled on the **Plugins** page and reload the page if needed.
4. **`/restart` in Desktop**: Desktop manages its own Host process lifecycle; restart directly from the DeepSeek Harness Desktop app.

## License

MIT
