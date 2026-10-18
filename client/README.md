# Running the SuDuo client

[中文](README.zh-CN.md) · [Back to the main README](../README.md)

The SuDuo client runs on each person's computer: a local service on `127.0.0.1` and the web interface it serves, plus the Codex CLI. You can install the [desktop app](#desktop-app-trial) (a trial, from 0.9.0) or [run it from source](#requirements). This guide covers both, plus updating, where your data is kept, and troubleshooting.

Your team also needs a SuDuo server; see the [deployment guide](../cloud/DEPLOYMENT.md).

## Desktop app (trial)

The desktop app includes everything the client needs, so you don't need Node.js or pnpm (git is only used for checkpoints and branch status). It's a trial: it isn't signed yet.

1. Download the installer for your computer from the [latest release](https://github.com/Im-Sue/suduo-workbench/releases/latest). `SHA256SUMS.txt` in the same release lists the checksums.

   | Computer | File |
   |---|---|
   | macOS 13.5+, Apple silicon | `SuDuo-<version>-mac-arm64.dmg` |
   | macOS 13.5+, Intel | `SuDuo-<version>-mac-x64.dmg` |
   | Windows 10 / 11 (x64) | `SuDuo-Setup-<version>-x64.exe` |

2. Install it.
   - **macOS**: open the `.dmg` and drag SuDuo to Applications. The first time you open it, macOS says it can't verify the developer. Click **Done**, open **System Settings → Privacy & Security**, click **Open Anyway** next to SuDuo, enter your password and click **Open**. You do this once for each new version.
   - **Windows**: run the installer. If SmartScreen says "Windows protected your PC", click **More info**, then **Run anyway**. It installs for you only, without administrator rights, and adds Start menu and desktop shortcuts.
3. SuDuo opens its own window and walks you through connecting to your team's server, Codex and your project folders.

Good to know:

- **Closing the window doesn't quit SuDuo.** It keeps running in the menu bar (macOS) or the notification area (Windows), so sessions keep going and Agents you share in rooms keep responding. Quit from that icon, or with ⌘Q on macOS. If sessions are in progress, SuDuo asks first.
- **AI agents.** The app includes the Codex CLI version SuDuo is tested with and uses your `~/.codex`, so an existing Codex sign-in or setup works as it is; SuDuo doesn't change that folder. The first-run setup lets you pick the agents you use and connect each one: with its own sign-in (for Codex, click **Sign in with ChatGPT** there: you authorize in your browser, and Codex keeps the sign-in itself), or with your own API key that SuDuo keeps on this computer. You can change this later under **Settings → AI Agents**.
- **Open at login** and the data and log folders are under **Settings → Desktop app**. Open at login is off by default; when it's on, SuDuo starts in the background without a window. On macOS you may also need to allow SuDuo under **System Settings → General → Login Items**.
- **Your data** is kept in `~/Library/Application Support/SuDuo Desktop` (macOS) or `%LOCALAPPDATA%\SuDuo Desktop` (Windows). It is separate from a source run, and the app listens on port 8790 instead of 8787, so you can use both. Requirements and rooms are on your team's server either way; sessions you had in a source run stay there.
- **Updating**: SuDuo checks for a new version when it starts and once a day (you can turn this off or check now under **Settings → Desktop app**), and shows a bar at the top of the window. It never updates on its own. On Windows, click **Update**: SuDuo downloads the new version, asks first if sessions are in progress, then quits, installs and reopens. On macOS (the unsigned trial can't replace itself), **Download** opens the release page: quit SuDuo from the menu bar, then replace it in Applications. Your data is kept.
- **Uninstalling**: on macOS, quit SuDuo and move it from Applications to the Trash; the data folder above stays until you delete it. On Windows, use **Settings → Apps → SuDuo → Uninstall**; it asks whether to delete your local data too (kept by default).
- If SuDuo can't start, its window says why and shows where the log is (`logs` in the data folder), with a button to run diagnostics.

## Requirements

- **macOS 13.5 or later** (Apple silicon or Intel), or **Windows 10 / 11** (x64)
- **Node.js 24 LTS** (24.10 or later in the 24.x line): from <https://nodejs.org/>, or with a version manager such as mise, nvm or fnm. Newer major versions are not tested, and from Node 25 on `corepack` is no longer included
- **pnpm 10.25**: `corepack enable pnpm` (run it as administrator on Windows, or with `sudo` on macOS when Node is installed system-wide), or `npm install -g pnpm@10.25.0`
- **git**

## Install and start

macOS (Terminal) or Windows (PowerShell):

```bash
git clone https://github.com/Im-Sue/suduo-workbench.git
cd suduo-workbench
git checkout "$(git describe --tags --abbrev=0)"   # the latest release
cd client
pnpm install
pnpm start
```

Use the same release as your team's server. SuDuo shows a hint in **Settings → About** when the versions differ.

`pnpm start` checks your environment, builds SuDuo the first time (about 1–2 minutes), starts the local service on `http://127.0.0.1:8787` and opens your browser. If SuDuo is already running, it just opens the browser. Press `Ctrl+C` to stop it.

| Option | |
|---|---|
| `pnpm start --port 18787` | Use another port |
| `pnpm start --no-open` | Do not open the browser |
| `pnpm start --rebuild` | Rebuild before starting |

## Connect your AI agents

SuDuo runs the Codex CLI version pinned in `client/` with your own Codex configuration in `~/.codex`, the same directory your own Codex CLI uses. SuDuo doesn't write to it. Under **Settings → AI Agents → Codex → Access**, choose one:

- **Codex's own sign-in or configuration**: click **Sign in with ChatGPT** there, or sign in from the `client/` directory with `pnpm exec codex login`. A model provider you set up in `~/.codex` works as it is.
- **A key kept by SuDuo**: enter your own API key and, if you use an LLM gateway, its API address. SuDuo keeps the key on this computer (`secrets/access.json` in its data folder, readable only by you), shows only its last 4 characters, and passes it only to sessions SuDuo starts. Your own Codex CLI is not affected. **Check** fetches the model list once to test it, without sending a chat request.

Claude Code works the same way: its own sign-in (`claude auth login`, or its own settings), or a key kept by SuDuo. Other agents use their own sign-in. Each agent's page shows which source is in effect. SuDuo never reads agents' credential files and sends nothing to SuDuo's authors; keys never go to the team server.

If you set a model service under **Settings → Model service** in SuDuo 0.11.0 (which wrote to `~/.codex`), Codex's **Access** section shows what was written and lets you keep it, or remove only the entries SuDuo wrote.

## Your MCP servers and Skills

Under **Settings → Capabilities → My capabilities**, give SuDuo your MCP servers and Skills once. Every agent gets them in each session, and SuDuo doesn't write them into any agent's own configuration.

- **MCP servers**: a command (stdio) or an HTTP address, with environment variables, headers and secret variables (referenced as `${NAME}` in arguments or the address). Secrets are kept on this computer in `secrets/access.json` in the data folder, are never uploaded or logged, and show only as a mask. **Test** connects once and lists each tool and whether it's read-only or writes.
- **Skills**: from a local folder, a zip file or a git repository. SuDuo keeps a copy in `capabilities/skills/` in its data folder. Codex and Claude Code load them natively; other agents get a list at the start of the session and read a Skill in full when they need it.
- **Projects**: turn each one on or off per project. Discussion room sessions don't get them.
- **Confirm before writing**: tools that declare themselves read-only run without asking. Before any other tool runs, SuDuo shows a card: **Approve**, **Approve all** (no more questions for the rest of that session) or **Decline**. In read-only mode writes never run.

**Settings → Capabilities → Skills (Codex only)** and **MCP (Codex only)** still edit Codex's own configuration and apply only to Codex. The session info button in a session's header shows what that session has mounted.

## Connect to your team

1. **Settings → Requirements service**: enter your team's server address, then register or sign in.
2. For each project, choose the folder on your computer where its code lives.
3. Open a requirement and start a session.

## Lark board

A project can connect a table in Lark Base. The Requirements page then gets a **SuDuo board | Lark board** switch: the Lark board shows that table, read live with your own Lark account. Its content stays in Lark and is separate from the SuDuo board. Your team's server needs to be on this release too; otherwise the Lark board doesn't appear.

**What you need from your Lark admin**

- A custom app in the Lark (or Feishu) developer console, and its **App ID** and **App Secret**.
- These **user-identity** permissions turned on for the app, and then a **published version** (an admin may need to approve it):

  | Permission | What it's for |
  |---|---|
  | `offline_access` | Staying signed in (without it you sign in again after about 2 hours) |
  | `bitable:app` | Reading the table, and writing to it when you confirm |
  | `docx:document:readonly` | Reading the Lark docs a row links to |
  | `wiki:wiki:readonly` | Reading docs in the wiki |

  **Settings → Capabilities → Lark** lists them with a **Copy list** button you can send to your admin.
- No redirect URL is needed, and the app doesn't need to be added to the table as a collaborator: SuDuo works as each person, with their own Lark access.

**Sign in.** Under **Settings → Capabilities → Lark**, choose the region (Lark international or Feishu; it must match the app), enter the App ID and App Secret, and save. Sign-in starts right away: click **Open Lark authorization page**, check that the page shows the same code, authorize, and come back to SuDuo. Only authorize a sign-in you just started yourself. The App Secret and your sign-in are kept in `secrets/` in SuDuo's data folder on this computer and never go to the team server. The sign-in renews automatically while you use SuDuo; **Sign out** also revokes the authorization in Lark.

**Connect a board** (once per project; anyone on the team can do it). Open the project switcher → **Manage project** → **Lark board** → **Connect a Lark board**. Paste a link to the table or a view (a Base inside a wiki works too), click **Recognize**, check the field mapping SuDuo guessed (title and board column are required) and the preview, then click **Connect**. The table address and field mapping are stored on the team server. You can later edit the field mapping, change tables or disconnect; discussions and sessions on Lark rows are kept.

**What SuDuo does with it**

- Shows the table as a board or a list, with search, filters, a row preview and a detail page. It refreshes every 60 seconds while the page is open, and you can refresh by hand.
- **Start** a session from a row. The session is labeled **LK-n** (a short code SuDuo gives the row; it doesn't use a `REQ-n` number), and the agent gets the row's fields, text and links. Sessions started after the board is connected have seven (sessions opened earlier don't; parallel trial and review sessions don't get the write tools) Lark tools: read a row, search rows, list fields, read a Lark doc, and update, create or delete a row. They work only on the connected table. Every write shows a card with the current and new values before it runs, and deleting a row always asks.
- Discussions on a row. An agent mentioned there reads the row and its linked docs as its owner, and proposes changes instead of writing them. Anyone in the discussion can **Write it**, as themselves in Lark.
- Every write is recorded in the row's **SuDuo activity**.

**What it doesn't do**

- Edit Lark from SuDuo's interface: edit, drag and add rows in Lark (**Open in Lark**).
- Get Lark events: changes made in Lark appear with the next refresh.
- Connect more than one table per project, or use an app identity: everything uses each person's own sign-in.

**Troubleshooting**

| What you see | What to do |
|---|---|
| **Not set up** | Enter the app under **Settings → Capabilities → Lark** |
| **Signed out**, or "Sign in with Lark to show this table" | Sign in under **Settings → Capabilities → Lark**, or with the button where you are |
| "Your Lark sign-in has expired" | **Sign in again**. The reason is shown: it wasn't used for more than 7 days, or the authorization is a year old; it was revoked in Lark, or the app's permissions changed; or the renewal was already used elsewhere |
| **App problem** | Wrong App ID or App Secret, or Lark can't find the app: click **Change** and check them, and the region. The app is disabled, you're not in its availability scope, or refreshing sign-ins isn't turned on: ask your admin to fix it in the developer console, then sign in again |
| Permissions marked **Missing** | Ask your admin to turn them on and publish a version, then sign in again to get them. Everything else keeps working meanwhile |
| "You don't have access to this table in Lark" (or this row) | SuDuo reads as you: request access in Lark (**Open in Lark**). If the table uses advanced permissions, rows you can't see don't show up |
| "Your Lark app can't open this table" | The table is in the other region (Lark international or Feishu). Switch to an app for that region in **Settings → Capabilities → Lark** |
| Lark can't be reached behind a proxy | Lark requests use the HTTP or HTTPS proxy in **Settings → Network proxy** (or the proxy environment variables when that's empty). SOCKS proxies aren't supported for Lark; with only a SOCKS proxy, SuDuo connects directly |

## Language

**Interface.** SuDuo follows your system language by default (as your browser reports it). To pick English or Simplified Chinese yourself, go to **Settings → Appearance → Language**. The choice is saved in this browser.

**Terminal output.** `pnpm start`, `pnpm run doctor` and the local service's startup errors follow the system locale: Chinese when it is Chinese, English otherwise. SuDuo reads `LC_ALL`, `LC_MESSAGES` and `LANG`, and the first one that is set decides; on Windows, where these are usually not set, it uses the Windows region settings. To choose a language, set `SUDUO_LOCALE` to `zh-CN` or `en`:

```bash
SUDUO_LOCALE=en pnpm start                # macOS
```

```powershell
$env:SUDUO_LOCALE = "en"; pnpm start      # Windows PowerShell (applies to this window)
```

`SUDUO_LOCALE` only changes terminal output; the interface keeps its own setting. The diagnostics page at `http://127.0.0.1:8787/doctor` uses the language you last used in the interface; add `?lang=en` or `?lang=zh-CN` to choose.

## Updating

Stop SuDuo first (`Ctrl+C` in the window running `pnpm start`; on Windows `pnpm install` fails while SuDuo still has its files open), then in the `client/` directory:

```bash
git fetch --tags
git checkout v0.13.0    # the release your team uses
pnpm install
pnpm start              # rebuilds automatically
```

Your local data is migrated on start. Going back to an older version is not supported for the local database: back up the data directory first if you might need to.

## Where things are

| | macOS | Windows |
|---|---|---|
| Local data (sessions, settings) | `~/Library/Application Support/SuDuo` (before 0.7: `~/.local/share/suduo`) | `%LOCALAPPDATA%\SuDuo` |
| Logs | `<data directory>/logs/suduo.log` | `<data directory>\logs\suduo.log` |
| Codex configuration | `~/.codex` | `%USERPROFILE%\.codex` |

Set `SUDUO_DATA_DIR` to use another data directory, and `SUDUO_CODEX_HOME` (or `CODEX_HOME`) to use another Codex directory. [`server/.env.example`](server/.env.example) lists all settings.

## Troubleshooting

| Problem | What to do |
|---|---|
| Something is wrong and you don't know what | `pnpm run doctor` in `client/`, or **Settings → Diagnostics**, or open `http://127.0.0.1:8787/doctor` |
| `pnpm install` fails on `better-sqlite3` | It downloads a prebuilt binary; behind a firewall it falls back to compiling. Install build tools: `xcode-select --install` on macOS, or Visual Studio Build Tools with "Desktop development with C++" on Windows. Then run `pnpm install` again |
| Downloads from npm are slow or fail (for example in mainland China) | `pnpm config set registry https://registry.npmmirror.com`, then `pnpm install` |
| You are behind a company proxy | Set `HTTPS_PROXY` for `pnpm install`. For Codex, set the proxy in **Settings → Network proxy** |
| Port 8787 is in use | `pnpm start --port 18787` |
| Codex keeps warning about `preferred_auth_method` | Delete that line from `~/.codex/config.toml`; current Codex versions do not use it |

## What is in this directory

```text
web/             the interface (React)
server/          the local service (Fastify + SQLite); runs Codex sessions
contracts/       types shared by web and server
codex-protocol/  the pinned Codex protocol schema and drift checks
scripts/         pnpm start, doctor and development scripts
```

Linux is not a supported client platform, but the client runs there for development and testing; see [CONTRIBUTING.md](../CONTRIBUTING.md).
