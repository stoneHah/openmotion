# Local Agents

Settings → Local Agents lists CLI clients independently of model providers. Choose an Agent, open its official download guide when missing, complete sign-in in its own terminal, refresh its models, and select the Agent/model to use. Settings → Default Agent & models also shows the saved Agent and model. Media model defaults remain independent of the Agent that edits the project.

The registry contains Codex, Claude Code, Kimi Code, OpenCode, Gemini CLI, Cursor Agent, GitHub Copilot CLI, DeepSeek Harness, Qwen Code, Pi, Hermes, Antigravity, Kiro CLI, Kilo Code, Mistral Vibe, Amp, Devin, Grok Build, CodeBuddy Code, Qoder CLI, Trae CLI, MiMo Code, Aider, AtomCode, DeepSeek TUI, DeepSeek Reasonix, OpenClaude, Cline and IBM Bob. Availability depends on the installed CLI version and platform. Desktop model servers are not Agent clients.

## Detection and model selection

Listing Agents checks executable locations without launching every client. Inspecting an installed Agent runs bounded version/help and supported discovery commands. Only Codex, Claude-compatible authentication status and Cursor expose the authentication probes used here; other clients display “Sign-in managed by Agent” unless ACP explicitly reports missing authentication. Installation is not proof of login or model entitlement.

| Agent | Model discovery |
| --- | --- |
| Codex | `app-server` paginated `model/list`, falling back to `debug models`, excluding hidden models; supported reasoning levels |
| Claude Code, OpenClaude | Non-prompt stdio `control_request` `initialize` (live models and effort levels with hooks/MCP disabled), falling back to Agent-managed `sonnet`, `opus`, `haiku` aliases |
| Antigravity | ACP (`agy acp`, preferring `configOptions` model families and per-model `thought_level` reasoning), falling back to `agy models` |
| OpenCode, Cursor Agent, MiMo Code, AtomCode | `models` catalogue output (preserving display labels and filtering status/spinner text), falling back to ACP `acp` when supported |
| Aider | `--list-models ""` output, preserving canonical `provider/model` IDs |
| Pi | RPC (`--mode rpc --no-session` `get_available_models`, including per-model thinking levels), falling back to `--list-models` |
| Qwen Code | ACP (`--acp`), merged with local `~/.qwen/settings.json` model-provider entries; credentials are not returned |
| Mistral Vibe | Companion `vibe-acp` (ACP, including `thinking` / `thought_level` options), merged with local `config.toml` models |
| Amp | Companion `amp-acp` (ACP) when installed, falling back to `plugins show-agent-options --json` or CLI help |
| Gemini CLI, GitHub Copilot CLI, Kimi Code, Kiro CLI, Kilo Code, DeepSeek Harness, Hermes Agent, Devin, Grok Build, CodeBuddy Code, Qoder CLI, Trae CLI, DeepSeek Reasonix, Cline, IBM Bob | ACP initialize + `session/new` in a temporary directory (with bounded `config_option_update` wait, `session/delete` cleanup when supported, isolated temporary history for DeepSeek Harness, and per-model reasoning extraction); falls back to `models` or CLI `--help` choices when advertised |
| DeepSeek TUI and unsupported CLI versions | Supported model choices advertised by CLI `--help` (or ACP if advertised), otherwise follow the Agent default or manually enter an exact model ID |

Model discovery failures retain an actionable refresh message. An exact manually entered model ID does not assert that the account can use it. The Agent remains the authority for authentication and entitlement. Probe processes are bounded and their raw output is not returned to the browser or stored. An npm Windows `.cmd` shim is resolved to its JavaScript entry point for shell-free probes; unsupported shims fall back to manual guidance.

## Launch and connection

“Use in this project” prepares a quoted command scoped to the current project directory. If the installed CLI advertises `--model`, the selected model is passed directly. Otherwise the connection instruction includes the model selection for the user to apply in the Agent. Codex reasoning effort is passed through its supported configuration argument, and Agents advertising `--effort` (such as Claude Code and Antigravity) receive `--effort <level>`. The normal Agent approval controls remain enabled.

The dialog offers Open terminal, Copy command and Copy connection instruction. Opening the terminal is an explicit action; no Agent package is installed automatically. Sign-in uses the official CLI command or its interactive login flow. The connection instruction opens the existing local MCP guide for the chosen host. A launched terminal does not establish successful sign-in, MCP registration, active-chat connectivity or completion of a project edit. These are verified in the Agent. This external terminal launch path is separate from the embedded conversational runner below.

Preferences are stored privately in `agents/preferences.json` under the installation data directory, outside the checkout and project exports. They contain only Agent/model IDs, reasoning selection and manual model IDs. They never contain copied Agent credentials. macOS/Linux terminal launch scripts are private and remove themselves when started. The application does not terminate the interactive Agent when the dialog closes.

## Verification and sources

Deterministic tests exercise discovery parsers, auth distinctions, default persistence, validation, terminal quoting, npm shim resolution, ACP negotiation and refusal of client operations. UI tests exercise the download/login/model/default/launch flow without starting real external sessions. Real provider calls, native Windows/Linux terminal acceptance and a complete external Agent editing session require separate verification.

The registry and discovery contracts were checked against [OpenDesign runtime definitions](https://github.com/nexu-io/open-design/tree/main/apps/daemon/src/runtimes/defs), [Paradev](https://github.com/paradevai/paradev), [Orca](https://github.com/stablyai/orca), [Hyperframes](https://github.com/heygen-com/hyperframes) and the official URLs in [the registry](../shared/local-agents.ts). Kimi's current upstream is [Kimi Code](https://github.com/MoonshotAI/kimi-code). Provider/Agent artwork attribution remains in the [design-system notices](../packages/design-system/providers/NOTICE.md); clients without sourced artwork use neutral shared icons.

## In-app asset conversations

The [Assets workspace](assets.md) can execute conversations through an installed Codex app-server using its existing login. Replies, asset tool calls, approvals and generation progress appear in Studio; thread identity is retained for follow-up turns. Other registered clients continue to use external MCP. Detection, model discovery, a successful protocol handshake and a paid Agent/media turn are separate checks. Closing the creator does not automatically cancel a running turn; use Stop, or reopen the saved conversation.

## Embedded project conversations

### Desktop App local Agent bridge (all environments & OIDC users)

In the standard **Desktop App + Self-Hosted Backend** topology, the Electron Desktop App hosts Claude Code, Codex, and WorkBuddy directly on the user's computer through the `UniversalHostBridge` `localAgent` capability (`packages/local-agent-runner/`). Every authenticated user (all OIDC and dev accounts across development, staging, and production) can use embedded Agents without configuring `LOCAL_AGENT_OPERATOR_OIDC_SUB` or enabling server-side CLI execution:

- **Turn coordination (`/motion-api/agent-bridge/*`)**: The self-hosted backend persists project messages and per-Agent thread IDs, assembles the context prompt, and issues a short-lived user/workspace-scoped non-admin ephemeral MCP PAT on `turns/prepare`, revoking it immediately on `turns/complete` (with auth-cache TTL expiry as backup).
- **Origin pinning**: The Desktop main process verifies that `mcp.mcpUrl` matches the active authorized Studio origin's `/mcp` path before launching a local CLI process, never logs bearer tokens, and aborts active runs on quit.

On Windows the runner looks for native `codex.exe` and `claude.exe` executables, including the native Codex binary in a global npm installation. Each Codex turn receives its MCP token through the child environment variable `OPENMOTION_TURN_TOKEN`. Codex keeps its configured model provider. If that provider uses a local gateway, start the gateway before sending a message.

### OIDC local operator access (browser dev-server fallback)

When running Studio in a regular browser (outside the Desktop App), a native local API can keep `NODE_ENV=development` and `LOCAL_AGENT_BRIDGE_ENABLED=true` while using `AUTH_MODE=oidc`. Set `LOCAL_AGENT_OPERATOR_OIDC_SUB` to the designated operator's immutable provider subject. Owning another workspace does not authorize host access. Without an exact subject match, status returns disabled with no provider metadata and execution, history, thread controls and WorkBuddy authorization return 403. Production continues to prohibit the server-side host CLI bridge.

OIDC turns receive a temporary user/workspace-scoped MCP PAT with no `workspace:admin` scope, a lifetime bounded by the turn timeout plus 60 seconds, and cleanup on completion, cancellation, timeout or failure. Auth-cache expiration covers an interrupted process. These credentials do not create entries in Account Settings. External Agents continue to use normal OAuth 2.1 or user-managed PATs; browser session cookies are never MCP credentials.

For existing development content, use the documented [Casdoor identity-adoption procedure](../deploy/README.md#self-hosted-casdoor-oidc-on-a-local-workstation) before changing the active launch profile.


On a local development server with `LOCAL_AGENT_BRIDGE_ENABLED=true`, Settings → General and the project Agent panel offer Claude Code, Codex and WorkBuddy. Select the default Agent and a model (or follow the Agent default); the selection persists in this browser. Conversations retain a separate session for each Agent on the same project. Replies and MCP tool activity stream into Studio. Stop terminates the active turn; resetting the selected Agent's thread preserves other Agents' threads. The bridge is disabled in production and executes on the local API computer.

WorkBuddy uses the `cli/bin/codebuddy` launcher and lite engine bundled with its desktop application. This integration depends on the installed version. On Windows the runner checks the registered WorkBuddy installation, `%LOCALAPPDATA%\Programs\WorkBuddy` and `%ProgramFiles%\WorkBuddy`. On macOS it checks `/Applications` and `~/Applications`. Other installation paths require the absolute `WORKBUDDY_CLI_PATH` pointing to that bundled launcher and a compatible `dist/codebuddy-lite-wb.mjs` beside it. `WORKBUDDY_CONFIG_DIR` defaults to `~/.workbuddy`. Launch WorkBuddy once to create its cached product configuration. Model discovery exposes enabled CLI model IDs and names from that cache, without asserting current account entitlement.

To connect for the first time, choose **WorkBuddy** in **Settings → General → Default Agent**, then select **Connect WorkBuddy** and **Continue in browser**. Complete the authorization on WorkBuddy's website and return to Studio. The page checks automatically, refreshes the model list and enables conversations when connected. The project Agent panel offers the same connection guide when authorization is missing or expired. An uninstalled WorkBuddy remains selectable in Settings so the page can show its installation link; install and open it once, then refresh its status.

Pending sign-in survives page navigation or reload while the local API remains running and expires after five minutes. **Cancel** stops that pending sign-in without replacing an existing account. A failed or expired sign-in can be started again. Authorization routes are limited to the local development workspace owner, and only the initiating user can inspect or cancel their pending sign-in. Studio receives the sign-in URL and connection state, never access or refresh tokens.

For terminal setup, authorize OpenMotion independently on the local API computer:

```sh
npm run agent:workbuddy:login
```

Open the printed WorkBuddy sign-in URL and complete authorization. The command waits for that sign-in state, saves the selected account, and never prints tokens. Both setup paths use the same authorization implementation. OpenMotion stores access and refresh tokens in `~/.config/openmotion/workbuddy-auth.json` with mode `0600` (override with `WORKBUDDY_AUTH_FILE`) and renews them when needed. Keep this file outside the checkout and project exports. Refresh failure preserves the saved account and reports an error; reconnect from Settings or run the command again if authorization expires. This browser flow follows the community [Magpie WorkBuddy plugin](https://github.com/magpie-community/plugins/tree/main/packages/workbuddy) desktop sign-in protocol and does not require registering an Open API application. OpenMotion neither copies Magpie credentials nor decrypts WorkBuddy desktop storage. Compatibility can change independently of WorkBuddy's [official Open API](https://open.workbuddy.cn/docs/openapi), which is a separate approved-application integration and is not used here.

The adapter supplies only its own authorized account token and identity to the bundled engine. Per-turn OpenMotion MCP credentials use a private temporary file removed after completion, failure, cancellation or timeout. MCP tools load eagerly because the embedded runner does not enable WorkBuddy's deferred tool search. Only the `ViewImage` built-in is enabled for staged image attachments; project text reads and edits use OpenMotion MCP. User/project settings and installed plugins are excluded, plugin management is disabled, and only the configured user model is carried from `settings.json`. The prompt is passed as a single positional argument with `shell: false`, as required by the verified engine version. A clean process exit without a completion result or any reply/tool activity is reported as an error.

Deterministic tests cover private authorization storage, token rotation and concurrent refresh, login-origin validation, model filtering, isolated MCP configuration, image-tool authorization, streamed tool results, per-Agent continuation/reset, cancellation, timeout and incomplete process output. Live verification with macOS WorkBuddy 5.11.3 (bundled engine 2.176.0) confirmed a Studio conversation, remembered context across turns, PNG interpretation, an uploaded text read through MCP, a revision-protected title edit visible in the canvas, native Undo/Redo, Stop and a successful follow-up after stopping. On Windows, verification with the same WorkBuddy version covered discovery on a custom drive, model listing, and opening and cancelling an authorization request. Windows WorkBuddy conversations, Linux discovery, team accounts, other runtime versions and PDF/audio/video attachments require separate acceptance. The [external MCP setup guide](install.md) remains available for conversations inside WorkBuddy itself.
