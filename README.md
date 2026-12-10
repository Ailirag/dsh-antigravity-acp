# @ailirag/dsh-antigravity-acp

Native **Antigravity CLI (`agy`)** ACP model provider for **DeepSeek Harness (DSH)** with an authenticated loopback **MCP tool bridge** routed through DSH `AgentLoop`.

## Architecture & Security

- **Official CLI transport only**: spawns `agy acp --stdio --disable-telemetry --include-default-customizations=false`. No token interception, no OAuth scraping, no proxy hacks.
- **DSH remains the tool & permission authority**: native ACP `fs.readTextFile`, `fs.writeTextFile`, and `terminal` capabilities stay disabled (`false`). By default, all DSH tools admitted to the current `AgentLoop` step are projected through an ephemeral authenticated `127.0.0.1` loopback MCP broker; native non-MCP tool requests and spoofed permission titles are strictly rejected.
- **Hybrid MCP tool router (`maxDirectTools`, default `64`)**: prioritizes core DSH tools and direct plugin tools up to `maxDirectTools` (default `64`, keeping comfortable headroom below `agy`'s tool limit) and routes overflow tools via `dsh_search_tools` (pagination, compact listing, 64 KiB response cap, direct fallback) and `dsh_call_tool` (accepts bare names or `mcp_dsh_tools_<name>`).
- **Cross-platform POSIX/Windows & TLS environment handling**: forwards required Windows (`LOCALAPPDATA`, `APPDATA`, `USERPROFILE`, ...) and POSIX/XDG/TLS (`HOME`, `USER`, `LOGNAME`, `TMPDIR`, `XDG_*`, `LANG`, `LC_ALL`, `SSL_CERT_FILE`, `SSL_CERT_DIR`, `NODE_EXTRA_CA_CERTS`, proxy vars) while filtering unrelated secrets.
- **Warm ACP sessions & persistent `profileContext` bindings**: reuses warm ACP sessions across turns, persists `session/resume` bindings under `<profileContext.dir>/state/antigravity-acp-sessions.jsonl` (falling back to `DSH_PROFILE_DIR`), deduplicates DSH `system` and `runtime-context` snapshots incrementally, preserves `compact-checkpoint` history across compactions, and recovers cleanly from cancellation, mid-turn `agent.steer()`, `EMPTY_RESPONSE` retries after tool calls, compaction, or model switching.
- **Native image support & base64 guard**: supports `image` input modality for both user attachments (`session/prompt`) and tool results such as `read_image` (native MCP image blocks with byte/count budgets and graceful fallback), while stripping oversized data URIs, PEM blocks, and raw base64/base64url payloads from text results.
- **Graceful permission refusal**: replies to denied `session/request_permission` prompts with `reject_once` (never `reject_always`) or `cancelled` when aborted so turns continue cleanly without permanently banning MCP tools.
- **Fail-closed SHA-256 pinning & lazy `agy` resolution**: `config.sha256` is validated strictly at plugin load and verification time (invalid pins throw instead of silently disabling pinning), while `agy` binary discovery runs lazily on first stream or status probe so DSH still boots cleanly and reports an actionable error if `agy` is not yet installed.
- **Local ACP status dock & `antigravity_status` tool**: exposes subscription tier, CLI version, live per-session context window fill, and session token counters in the composer dock (`conversation.composer.dock`), over `/api/antigravity-acp/status` (`connection.fetch.register`), and via `antigravity_status`.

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
    # Optional: explicit absolute path to agy executable (otherwise auto-detected lazily)
    # exe: 'C:\Users\you\AppData\Local\agy\bin\agy.exe'
    # Optional: 64-hex SHA-256 pin for the agy binary (fail-closed if invalid)
    # sha256: '...'
    # Optional: max directly-exposed MCP tools before routing overflow through dsh_search_tools/dsh_call_tool (default: 64)
    # maxDirectTools: 64
    # Optional: exclude specific DSH tool names from MCP exposure (all DSH tools are forwarded by default)
    # blockedTools: ['some_tool']
    # Optional: switch from default-forward to an explicit allowlist of DSH tools
    # permittedTools: ['read', 'write', 'edit', 'glob', 'grep', 'pwsh']
    # Optional: additional DSH tool names to add on top of permittedTools (only applies when permittedTools is set)
    # extraPermittedTools: ['custom_tool']
    # Optional: override session binding JSONL path (defaults to <profileContext.dir>/state/antigravity-acp-sessions.jsonl; set null to disable persistence)
    # bindingStore: null
```

Environment variable overrides for executable discovery: `AGY_ACP_EXE` or `DSH_ACP_EXE` (must be an absolute path).

### Auto-discovery order
1. `config.exe` (must be an absolute path if set)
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
