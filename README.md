# @ailirag/dsh-antigravity-acp

Native **Antigravity CLI (`agy`)** ACP model provider for **DeepSeek Harness (DSH)** with an authenticated loopback **MCP tool bridge** routed through DSH `AgentLoop`.

## Architecture & Security

- **Official CLI transport only**: spawns `agy acp --stdio --disable-telemetry --include-default-customizations=false`. No token interception, no OAuth scraping, no proxy hacks.
- **DSH remains the tool & permission authority**: native ACP `fs.readTextFile`, `fs.writeTextFile`, and `terminal` capabilities stay disabled (`false`). Only local development tools admitted to the current DSH `AgentLoop` step are projected to an ephemeral authenticated `127.0.0.1` MCP broker.
- **Warm ACP sessions & incremental context**: reuses the ACP session/process across turns, deduplicates DSH `system` and `runtime-context` (`<system-reminder>`) snapshots, and sends only changed sections on subsequent turns.
- **Parallel tool batching & recovery**: batches concurrent MCP tool calls (with overflow staging), supports `reasoning-delta` and `usage` reporting, and recovers cleanly from cancellation, compaction, or model switching.
- **Native image input & base64 guard**: supports `image` input modality (forwarding resized images via `session/prompt`) and strips oversized base64 / data-URI payloads from tool results so history stays compact.
- **Graceful permission refusal**: replies to denied `session/request_permission` prompts with `reject_once` / `reject*` when offered by `agy` so turns continue cleanly instead of aborting.
- **Local ACP status dock & `antigravity_status` tool**: exposes subscription tier, CLI version, live context window fill, and session token counters in the composer dock (`conversation.composer.dock`) and via `antigravity_status`.

> **Note:** `agy` runs as a host child process under your OS user account; project `cwd` provides context, not an OS sandbox.

## Prerequisites

1. Install the official Google Antigravity CLI (`agy`).
2. Authenticate `agy` using its own official login flow.
3. DeepSeek Harness (`>= 0.2.1`) with Node.js `>= 20`.

## Installation

### Via DSH CLI
```bash
dsh plugin --profile web add git+https://github.com/Ailirag/dsh-antigravity-acp.git
```

### Via DSH Custom Plugin Market (Discover)
1. In DSH Web/Desktop, enable **Custom plugin indexes** under Experimental plugins.
2. Add the index URL:
   ```text
   https://raw.githubusercontent.com/Ailirag/dsh-antigravity-acp/main/market-index.json
   ```
3. Install **Antigravity ACP** (`@ailirag/dsh-antigravity-acp`) from the **Discover** tab.

### Via npm (once published)
```bash
dsh plugin --profile web add @ailirag/dsh-antigravity-acp
```

## Configuration

In `cordis.patch.yml` (under `id: antigravity-acp`):

```yaml
- id: antigravity-acp
  name: '@ailirag/dsh-antigravity-acp'
  config:
    # Optional: explicit absolute path to agy executable (otherwise auto-detected)
    # exe: 'C:\Users\you\AppData\Local\agy\bin\agy.exe'
    # Optional: 64-hex SHA-256 pin for the agy binary
    # sha256: '...'
    # Optional: additional DSH tool names to expose via MCP
    # extraPermittedTools: ['custom_tool']
    # Optional: replace default tool allowlist completely
    # permittedTools: ['read', 'write', 'edit', 'glob', 'grep', 'pwsh']
```

Environment variable overrides for executable discovery: `AGY_ACP_EXE` or `DSH_ACP_EXE` (must be an absolute path).

### Auto-discovery order
1. `config.exe` (must be absolute)
2. `AGY_ACP_EXE` / `DSH_ACP_EXE`
3. Standard user locations (`%LOCALAPPDATA%\agy\bin\agy.exe` on Windows; `~/.local/bin/agy`, `/usr/local/bin/agy`, `/opt/homebrew/bin/agy` on macOS/Linux)
4. `PATH` lookup (`agy.exe` / `agy`)

## Supported Models

- `gemini-4-neon-{low,medium,high,xhigh}` (default `gemini-4-neon-high`)
- `gemini-4-hydrogen-{low,medium,high,xhigh}`
- `gemini-4-carbon-{low,medium,high}`
- `claude-opus-5-5-{low,medium,high}`
- `claude-sonnet-5-5-{low,medium,high}`
- `gemini-pro-orchestrator-neon`, `gemini-pro-orchestrator`, `gemini-pro-orchestrator-argon`

## Disclaimer

This plugin requires your own official installation of Google's `agy` CLI and is subject to Google's Terms of Service. Licensed under [MIT](LICENSE).
