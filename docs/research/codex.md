# Embedding OpenAI Codex in a multi-tenant server

Checked 24 Dec 2026 against `codex-cli 0.179.0` (macOS arm64 and the official `linux-arm64` npm build in Docker) and `@openai/codex-sdk 0.180.0`.

## How to read this

| Tag | Meaning |
|---|---|
| **[types]** | From `codex app-server generate-ts` / `generate-json-schema` run on 0.179.0. Names are generated type names. |
| **[live]** | Observed against OpenAI's servers. |
| **[mock]** | Observed from the real app-server binary, with a local mock Responses API as the model. The app-server side (methods, order, shapes) is real. Model text, reasoning and token numbers are made up. |
| **[docs]** | OpenAI documentation or the `openai/codex` README, linked. |
| **[unverified]** | Not tested. |

**Main limitation: no successful turn against a real OpenAI model was captured.** The ChatGPT plan we tested with had no quota left, so every real turn failed with `usageLimitExceeded`. Real captures are that failure, a bad API key, `initialize`, and `model/list`. Re-run the text, reasoning, command and MCP probes with an API key before freezing the event mapping. Raw reasoning deltas, `turn/plan/updated`, `webSearch`, sub-agents and compaction were not exercised at all.

---

## 1. Which surface

**Build on `codex app-server` over stdio, pinned to an exact version, with types generated from that version.**

| | app-server | `codex exec --json` | `@openai/codex-sdk` |
|---|---|---|---|
| Text and reasoning deltas | Yes | No, whole items only [mock] | No, wraps `exec` [mock] |
| Command output deltas | Yes | No | No |
| Approvals, elicitation, user input | Yes, server-to-client requests | No channel for them | No callback in the types |
| Interrupt | `turn/interrupt`, thread stays usable | Kill the process | `AbortSignal` kills the process |
| Steer a running turn | `turn/steer` | No | No |
| Process model | One process, many threads | One process per turn | One process per turn |
| Per-thread secrets | In the JSON-RPC body | In argv or env | `config` goes to argv; **visible in `ps`** [mock]. `apiKey` goes to env as `CODEX_API_KEY` |
| Status | "experimental" | Documented for CI | Documented for automation and CI |

The SDK spawns `codex exec --experimental-json` and passes each config value as `--config key=value` (`dist/index.js`, class that builds `commandArgs`).

**Support risk to accept knowingly.** OpenAI's docs conflict. The app-server page says to use it for "a deep integration inside your own product" (https://learn.chatgpt.com/docs/app-server). Another page says the command "is experimental and isn't supported for production workloads" (https://learn.chatgpt.com/docs/mcp-server). `codex --help` also marks it `[experimental]`. `codex mcp-server` has been removed, so it is not an option.

---

## 2. Protocol

### Transport and handshake

- Newline-delimited JSON on stdin/stdout. JSON-RPC 2.0 **without** the `jsonrpc` field [docs][live].
- Logs go to stderr. Keep the two apart.
- WebSocket (`--listen ws://`) is "experimental and unsupported" [docs]. A Unix socket is also available.
- Client and server each number their own requests. Server request ids start at `0`, so test `id !== undefined`, not truthiness [mock].

```jsonc
> {"id":1,"method":"initialize","params":{"clientInfo":{"name":"harness_probe","title":"Harness Probe","version":"0.0.1"},"capabilities":{"experimentalApi":true,"requestAttestation":false}}}
< {"id":1,"result":{"userAgent":"harness_probe/0.179.0 (...)","codexHome":"/home/user/.codex","platformFamily":"unix","platformOs":"macos"}}
> {"method":"initialized"}
```

- Any request before this returns `-32600 "Not initialized"` [mock].
- `clientInfo.name` becomes the originator sent upstream. OpenAI asks enterprise integrations to register it [docs].
- `capabilities.optOutNotificationMethods` suppresses exact method names.

### Stability markers

- `generate-ts` emits the stable surface. `generate-ts --experimental` adds the rest. **Diff the two on every upgrade.**
- Without `experimentalApi: true`, an experimental field is refused: `"thread/start.environments requires experimentalApi capability"` [mock].
- Experimental things we want: `environments`, `dynamicTools`, `permissions`, `thread/settings/update`, `thread/backgroundTerminals/*`, `availableDecisions`, `account/bedrock/setup`.

### Client methods we need

| Method | Key params | Notes |
|---|---|---|
| `thread/start` | `ThreadStartParams`: `model, modelProvider, cwd, approvalPolicy, approvalsReviewer, sandbox, config, baseInstructions, developerInstructions, ephemeral, serviceName`; exp: `environments, dynamicTools` | Returns `ThreadStartResponse`. Read `thread.id` and `thread.path`. |
| `thread/resume` | `ThreadResumeParams`: `threadId, excludeTurns`, same overrides | See section 5; several overrides are not honoured. |
| `thread/fork` | `threadId, lastTurnId, ephemeral` | |
| `turn/start` | `TurnStartParams`: `threadId, input, model, effort, summary, cwd, approvalPolicy, sandboxPolicy, outputSchema` | Overrides stick for later turns, except `outputSchema`. |
| `turn/steer` | `threadId, expectedTurnId, input` | Returns `{turnId}`. |
| `turn/interrupt` | `threadId, turnId` | Returns `{}`. After the turn ends: `-32600 "no active turn to interrupt"`. |
| `thread/unsubscribe` | `threadId` | Unloads after `thread_unload_delay_secs` (default 60). |
| `thread/turns/list`, `thread/items/list` | `threadId`, cursor | Read history. |
| `thread/inject_items` | `threadId, items` (Responses items) | Add context without a turn. |
| `model/list` | `includeHidden, modelProvider` | |
| `account/login/start`, `account/read` | `LoginAccountParams` | One account per process. |

`sandbox` on `thread/start` is a string (`SandboxMode`: `read-only`). `sandboxPolicy` on `turn/start` is an object (`SandboxPolicy`: `{"type":"readOnly","networkAccess":false}`).

`UserInput` is `text | image | localImage | audio | localAudio | skill | mention`. `text` carries `text_elements: []`.

### Order of a normal turn [mock]

```
> thread/start            < response            < thread/started
                          < mcpServer/startupStatus/updated  (starting, then ready | failed)
> turn/start              < thread/settings/updated
                          < response {turn: inProgress}
                          < thread/status/changed active
                          < turn/started
                          < item/started, item/completed      userMessage
                          < item/started                      reasoning
                          < item/reasoning/summaryPartAdded, summaryTextDelta ...
                          < item/completed                    reasoning
                          < item/started                      agentMessage (phase commentary)
                          < item/agentMessage/delta ...
                          < item/completed                    agentMessage
                          < item/started ... item/completed   commandExecution | fileChange | mcpToolCall
                          < thread/tokenUsage/updated         after each model call
                          < item/started ... item/completed   agentMessage (phase final_answer)
                          < thread/tokenUsage/updated
                          < thread/status/changed idle
                          < turn/completed                    terminal
```

- `thread/started` and `thread/settings/updated` arrive close to responses in no guaranteed order. Correlate by id, never by position.
- MCP startup is asynchronous. A turn can start before a server is ready.
- `turn/completed.turn.items` held only the final message (`itemsView: "summary"`) or nothing (`"notLoaded"`). **Build the transcript from `item/completed`.**

### Samples (sanitized; ids shortened)

```jsonc
{"method":"item/reasoning/summaryTextDelta","params":{"threadId":"T","turnId":"U","itemId":"rs_1_0","delta":"**Computing** ","summaryIndex":0}}
{"method":"item/agentMessage/delta","params":{"threadId":"T","turnId":"U","itemId":"msg_1_1","delta":"17 "}}
{"method":"item/completed","params":{"item":{"type":"agentMessage","id":"msg_1_1","text":"17 times 23 is 391.","phase":"final_answer", ...},"threadId":"T","turnId":"U"}}

{"method":"item/started","params":{"item":{"type":"commandExecution","id":"exec-648f","command":"/bin/zsh -lc 'ls missing'","cwd":"/work/cwd","processId":"53197","status":"inProgress","aggregatedOutput":null,"exitCode":null}, ...}}
{"method":"item/commandExecution/outputDelta","params":{"threadId":"T","turnId":"U","itemId":"exec-648f","delta":"line1\n"}}
{"method":"item/completed","params":{"item":{"type":"commandExecution","id":"exec-648f","status":"failed","aggregatedOutput":"...","exitCode":1,"durationMs":2188}, ...}}

{"method":"item/completed","params":{"item":{"type":"fileChange","id":"exec-776f","changes":[{"path":"/work/cwd/a.txt","kind":{"type":"update","move_path":null},"diff":"@@ -1 +1 @@\n-one\n+two\n"},{"path":"/work/cwd/b.txt","kind":{"type":"add"},"diff":"hello\n"}],"status":"completed"}, ...}}
{"method":"turn/diff/updated","params":{"threadId":"T","turnId":"U","diff":"diff --git a/a.txt b/a.txt\n..."}}

{"method":"item/completed","params":{"item":{"type":"mcpToolCall","id":"exec-12b5","server":"probe","tool":"whoami","status":"completed","arguments":{},"readOnlyHint":true,"result":{"content":[{"type":"text","text":"tenant=tenant-a"}],"structuredContent":{"tenant":"tenant-a"},"_meta":null},"error":null,"durationMs":2}, ...}}

{"method":"thread/tokenUsage/updated","params":{"threadId":"T","turnId":"U","tokenUsage":{"total":{"totalTokens":2480,"inputTokens":2400,"cachedInputTokens":2000,"cacheWriteInputTokens":0,"outputTokens":80,"reasoningOutputTokens":24},"last":{"totalTokens":1240, ...},"modelContextWindow":258400}}}

{"method":"turn/completed","params":{"threadId":"T","turn":{"id":"U","status":"completed","error":null,"items":[...],"itemsView":"summary","durationMs":254, ...}}}
```

A `diff` for an added file is the raw content, not a unified diff.

### Mapping to normalized events

| Codex notification | Normalized event |
|---|---|
| `turn/started` | `turn.started` |
| `item/agentMessage/delta` | `text.delta` (take `phase` from `item/started`) |
| `item/completed` `agentMessage` | `text.done` (authoritative text) |
| `item/reasoning/summaryTextDelta` | `reasoning.delta`; `summaryPartAdded` starts a new section |
| `item/reasoning/textDelta` | `reasoning.delta` with `raw: true` [types] |
| `item/completed` `reasoning` | `reasoning.done` |
| `item/started` `commandExecution` / `fileChange` / `mcpToolCall` / `dynamicToolCall` / `webSearch` | `tool.started`, kind = item type |
| `item/commandExecution/outputDelta` | `tool.output_delta` |
| `item/mcpToolCall/progress` | `tool.progress` [types] |
| `item/completed` of those items | `tool.completed`, status `completed`, `failed` or `declined` |
| `turn/diff/updated` | `files.diff` (latest snapshot; may repeat) |
| `turn/plan/updated` | `plan.updated` [types] |
| server requests `*/requestApproval` | `approval.requested` |
| `mcpServer/elicitation/request` with `_meta.codex_approval_kind` | `approval.requested` |
| `mcpServer/elicitation/request` otherwise, `item/tool/requestUserInput` | `input.requested` |
| `serverRequest/resolved` | `request.resolved` |
| `thread/tokenUsage/updated` | hold; emit `usage` once at the end |
| `error` with `willRetry: true` | `retrying` (not terminal) |
| `error` with `willRetry: false` | hold; the same error follows in `turn/completed` |
| `mcpServer/startupStatus/updated` `failed` | `warning` naming the server |
| `warning`, `configWarning`, `model/rerouted` | `warning` |
| `turn/completed` | `turn.completed`, `turn.failed` or `turn.interrupted`, from `turn.status` |
| anything else | drop, but log unknown methods |

**Usage.** `total` is cumulative for the thread. `last` is one model call. Per-turn usage is the sum of `last` over updates with this `turnId`, or the change in `total`. A resume replays an old update before the new turn starts; ignore it [mock].

---

## 3. Approvals, input, sandbox

### Server-to-client requests (`ServerRequest`)

| Method | Reply |
|---|---|
| `item/commandExecution/requestApproval` | `{"decision": "accept" \| "acceptForSession" \| "decline" \| "cancel" \| {"acceptWithExecpolicyAmendment":...} \| {"applyNetworkPolicyAmendment":...}}` |
| `item/fileChange/requestApproval` | `{"decision": "accept" \| "acceptForSession" \| "decline" \| "cancel"}` |
| `item/permissions/requestApproval` | `{"permissions": <granted subset>, "scope": "turn" \| "session"}` |
| `mcpServer/elicitation/request` | `{"action": "accept" \| "decline" \| "cancel", "content": ..., "_meta": null}` |
| `item/tool/requestUserInput` (exp) | `{"answers": {"<questionId>": {"answers": ["Blue"]}}}` |
| `item/tool/call` (exp, `dynamicTools`) | `{"contentItems": [...], "success": true}` |
| `account/chatgptAuthTokens/refresh`, `attestation/generate`, `applyPatchApproval`, `execCommandApproval` | Not needed. Reply with a JSON-RPC error. |

Order [mock]: `item/started` (inProgress), request, reply, `serverRequest/resolved`, `item/completed`. A declined command ends with `status: "declined"`.

```jsonc
< {"id":0,"method":"item/commandExecution/requestApproval","params":{"kind":"command","threadId":"T","turnId":"U","itemId":"exec-cce4","reason":"Write c.txt?","command":"/bin/zsh -lc 'echo hi > c.txt && cat c.txt'","cwd":"/work/cwd","availableDecisions":["accept",{"acceptWithExecpolicyAmendment":{...}},"cancel"], ...}}
> {"id":0,"result":{"decision":"accept"}}
< {"method":"serverRequest/resolved","params":{"threadId":"T","requestId":0}}
```

`decline` was accepted even though `availableDecisions` did not list it [mock].

**MCP tool approvals arrive as elicitations**, not as an approval method. Tell them apart by `_meta`:

```jsonc
< {"id":0,"method":"mcpServer/elicitation/request","params":{"serverName":"probe","mode":"form","_meta":{"codex_approval_kind":"mcp_tool_call","tool_name":"create_ticket","tool_params":{"title":"x"},"persist":["session","always"], ...},"message":"Allow the probe MCP server to run tool \"create_ticket\"?","requestedSchema":{"type":"object","properties":{}}}}
> {"id":0,"result":{"action":"accept","content":{},"_meta":null}}
```

Real elicitations from the MCP server use the same method with `_meta: null` and a real `requestedSchema`.

### `approvalPolicy` (`AskForApproval`) [mock]

| Policy | Result |
|---|---|
| `on-request` | Prompts reach the client. |
| `never` | No prompts. **A destructive MCP tool fails**: "MCP tool call requires approval, but approval policy is never". MCP elicitations are auto-declined. |
| `never` plus `mcp_servers.X.default_tools_approval_mode = "approve"` | MCP tools run without prompts. Use this if our SDK owns the approval step. |
| `{granular: {...}}` | Per category [types]. |
| `untrusted` | Still in the types; docs say it is retired. |

**Always set `approvalsReviewer: "user"`.** Otherwise eligible OpenAI sessions default to `auto_review`, where a model subagent decides [types: `ApprovalsReviewer`].

`request_user_input` works only in Plan mode by default. The flag `features.default_mode_request_user_input = true` (under development) enables it in normal turns, and it then prompted even with `never` [mock].

### Sandbox inside a container [mock, Docker Desktop, linux-arm64]

| Container settings | `read-only`, `workspace-write` | `danger-full-access`, `externalSandbox` |
|---|---|---|
| Docker defaults, root | Commands fail: `bwrap: No permissions to create a new namespace` | Work; root could write `/etc` |
| Non-root, `--cap-drop ALL`, `no-new-privileges` | Same failure | Work; `/etc` denied |
| Non-root, `seccomp=unconfined` | Work as intended | Work |

- The failure appears as **command output**. The turn still ends `completed`.
- OpenAI's advice is to let the container isolate and use `danger-full-access` inside it (https://learn.chatgpt.com/docs/agent-approvals-security). `externalSandbox` says the same thing more explicitly, via `turn/start.sandboxPolicy`.
- The sandbox does not hide files. A `read-only` command **read another thread's transcript** under the shared `CODEX_HOME` [mock].

---

## 4. Per-thread configuration

`thread/start.config` takes `config.toml` keys, with dotted paths allowed. It stays in memory. After the runs, a search of the whole `CODEX_HOME` (rollouts, SQLite, logs) found neither the model key nor the MCP token [mock]. `developerInstructions` and all tool output **are** written to the rollout.

```jsonc
{"method":"thread/start","id":2,"params":{
  "model":"gpt-6.1-sol", "cwd":"/work/t1",
  "approvalPolicy":"on-request", "approvalsReviewer":"user", "sandbox":"read-only",
  "baseInstructions":"...", "developerInstructions":"...",
  "environments":[],
  "config":{
    "model_provider":"tenant",
    "model_providers.tenant":{
      "name":"Tenant provider", "base_url":"https://api.openai.com/v1", "wire_api":"responses",
      "experimental_bearer_token":"<tenant key>",
      "supports_standalone_web_search":true,
      "request_max_retries":2, "stream_max_retries":2},
    "mcp_servers.crm":{
      "url":"https://mcp.example.com/mcp",
      "http_headers":{"Authorization":"Bearer <token>","X-Tenant":"t1"},
      "default_tools_approval_mode":"approve"},
    "web_search":"disabled"}}}
```

- **MCP.** Headers arrived on every request: `initialize`, `tools/list`, `tools/call` and `DELETE` [mock]. The client advertises MCP protocol `2025-06-18`. Default timeouts are 10 s startup and 60 s per tool [docs]. `required: true` makes `thread/start` fail when the server is down; the default is to continue without it.
- **MCP 401.** Codex reports "not logged in. Run `codex mcp login`". Translate this for users.
- **Do not use `bearer_token_env_var` or `env_http_headers`** in a shared process; env is process-wide.
- **Instructions.** `baseInstructions` replaces Codex's own prompt. `developerInstructions` adds a developer message.
- **Reasoning.** `turn/start.effort` and `summary` (`auto | concise | detailed | none`).
- **Web search.** `web_search`: `disabled | cached | indexed | live`. **With a custom provider the tool silently disappears** unless `supports_standalone_web_search: true` is set (or the provider's `name` is exactly `OpenAI`) [mock]. That it works end to end against OpenAI is [unverified].
- **No shell or files.** `environments: []` makes shell, patch and image tools fail with "No execution environment is selected for this turn", even under `danger-full-access` [mock]. Their descriptions still reach the model, so also turn off `features.shell_tool` and `features.unified_exec`.

### Lean process config

Accepted by `--strict-config`. The request for a trivial turn fell from about 26 KB to 13 KB [mock].

```toml
web_search = "disabled"
project_doc_max_bytes = 0
include_environment_context = false
include_permissions_instructions = false
include_apps_instructions = false
cli_auth_credentials_store = "ephemeral"
check_for_update_on_startup = false
allow_login_shell = false
[analytics]
enabled = false
[history]
persistence = "none"
[agents]
enabled = false
[skills]
include_instructions = false
[skills.bundled]
enabled = false
[shell_environment_policy]
inherit = "core"
[features]
plugins = false
apps = false
hooks = false
memories = false
goals = false
sleep_tool = false
image_generation = false
shell_snapshot = false
unbounded_connection_retries = false
shell_tool = false      # chat and MCP only
unified_exec = false    # chat and MCP only
```

---

## 5. Threads on disk and moving them

```
$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<timestamp>-<threadId>.jsonl   the thread
$CODEX_HOME/{state_5,thread_history_1,queue_1,goals_1,memories_1,logs_2,...}.sqlite   indexes and state
```

`CODEX_SQLITE_HOME` moves the databases. `ephemeral: true` writes no rollout.

**Moving works** [mock]: copying only `sessions/` to an empty `CODEX_HOME` and calling `thread/resume` restored the history. Stop the first process before copying. OpenAI documents one writer per rollout, and warns that SQLite in WAL mode breaks across hosts on NFS (https://learn.chatgpt.com/docs/environments/network-file-systems). Store the rollout in object storage and keep SQLite on local disk.

What resume does with overrides [mock]:

| Passed on `thread/resume` | Result |
|---|---|
| No provider config for a thread that used one | Error, `data.type: "modelProviderNotConfigured"` |
| `config.model_provider`, no `model` | **Falls back to the default model** (`gpt-6.3-astra`) and loses the saved effort |
| `model` | Used. Effort is still lost, so send `effort` on `turn/start`. |
| `developerInstructions` | **Ignored**; the original stays. Also ignored on `thread/fork`. |
| `baseInstructions` | Applied after a process restart; ignored while the thread is loaded |
| New key or MCP token while loaded | **Ignored; the old credentials stay in use** |
| Unknown thread | `-32600 "no rollout found for thread id ..."` |

- **To rotate credentials:** set `thread_unload_delay_secs = 0`, call `thread/unsubscribe`, wait for `thread/closed`, then `thread/resume` with new config. This worked for both the model key and the MCP token [mock, `mock-22`].
- **To change instructions mid-thread:** `thread/inject_items` with a `developer` message reached the model [mock].

---

## 6. Auth and isolation

### What authenticates app-server

| Source | Result |
|---|---|
| `OPENAI_API_KEY` or `CODEX_API_KEY` in env | **Not used by app-server.** `account/read` returned null and requests went out with no `Authorization` header [mock]. `CODEX_API_KEY` is for exec, review and the SDK [docs]. |
| `account/login/start {type:"apiKey"}` | Works. One account per process. With `cli_auth_credentials_store = "ephemeral"` no `auth.json` was written [live]. |
| Custom provider, `experimental_bearer_token` in `thread/start.config` | Works **per thread**. Reached api.openai.com (401 for a fake key) [live]. The config reference calls it discouraged in favour of `env_key`. |
| Custom provider, `env_key` | Works. Process-wide, so one tenant per process. |

Provider ids `openai, ollama, lmstudio, amazon-bedrock, amazon-bedrock-runtime, gcp` are reserved. To change the built-in URL use `openai_base_url`.

### Bedrock and Azure [docs, unverified]

- **Bedrock** (https://learn.chatgpt.com/docs/amazon-bedrock): `amazon-bedrock-runtime` for cross-region (`global.openai.gpt-6-sol`, `us.openai.gpt-6-luna`, ...) and `amazon-bedrock` (Mantle) for in-region (`openai.gpt-6-sol`, ...). Credentials are `AWS_BEARER_TOKEN_BEDROCK` plus `AWS_REGION`, or the AWS chain. Both are process-wide: **one process per AWS identity**. Hosted web search works only on Mantle.
- **Azure** (https://learn.chatgpt.com/docs/config-file/config-advanced): custom provider with `base_url = "https://<name>.openai.azure.com/openai"`, `query_params = { api-version = "..." }`, `wire_api = "responses"`.

### What leaks

- **Env to tools.** The default passes the **whole environment** to commands, including `OPENAI_API_KEY`, `AWS_SECRET_ACCESS_KEY` and `DATABASE_URL` [mock]. `ignore_default_excludes = false` removes names containing KEY, SECRET or TOKEN but still leaked `DATABASE_URL`. `inherit = "core"` leaked none of the test values. Also spawn app-server with a minimal env.
- **HOME.** With an isolated `CODEX_HOME`, skills in `~/.agents` still reached the model. **Set `HOME` as well.**
- **cwd.** `AGENTS.md` files are loaded unless `project_doc_max_bytes = 0`.
- **Between threads.** 50 concurrent threads in one process, each with its own model key and MCP token, showed no mixing [mock]. MCP sessions were not shared, even for identical config.
- **Network at startup.** The default config clones `github.com/openai/plugins` into `CODEX_HOME`. `features.plugins = false` stops it.

### ChatGPT subscription login

Do not offer it. OpenAI's app-server page: **"App-server authentication has never been permitted for commercial or hosted services."** (https://learn.chatgpt.com/docs/app-server, "Auth endpoints")

The replacement, Sign in with ChatGPT, covers open-source and locally hosted apps. Paid or remotely hosted apps must apply through an interest form (https://developers.openai.com/siwc/token-sharing-open-source). Use API keys, Bedrock or Azure. This is a reading of the docs, not legal advice.

---

## 7. Processes, cost, packaging

| Measure (macOS arm64) | Result [mock] |
|---|---|
| `initialize` | about 0.5 to 1.3 s |
| `thread/start` | about 40 to 150 ms |
| Memory, idle | about 65 to 77 MB |
| 50 threads, 50 concurrent MCP turns, lean config | 184 MB, 1.3 s |

In Docker Desktop, init took 1 to 18 s with the binary on a bind mount. That is probably file-sharing overhead; measure on real infrastructure.

**Recommended layout**

- **Shell or files enabled:** one container per tenant (or session), each with its own app-server, `CODEX_HOME` and `HOME`. The sandbox does not separate tenants.
- **Chat and MCP only** (`environments: []`, shell features off): one process can serve many threads with per-thread keys. Tenants still share a crash domain, SQLite files and rollouts, so prefer one process per tenant when memory allows.

**Packaging.** `@openai/codex` is a small launcher. The binary comes from per-platform optional dependencies, so `--omit=optional` breaks it. Installed size was 386 MB on macOS arm64. The linux-arm64 package is a 157 MB download: `codex` 295 MB, `codex-code-mode-host` 59 MB, plus `rg`, `bwrap` and voice files. Spawn the native binary directly.

**Linux.** Statically linked musl; ran on Debian slim and Alpine. **CA certificates are required**: `node:22-slim` has none, and every OpenAI call failed until `SSL_CERT_FILE` was set. Install `bubblewrap` if using the sandbox. Keep `CODEX_HOME` out of `/tmp`; Codex warns and skips its helper binaries there.

**Licence.** Apache-2.0 for the SDK and CLI packages. Model use falls under OpenAI's service terms.

**Releases** are frequent (0.179.0 installed 21 Dec, 0.180.0 on npm by 23 Dec). Pin exactly.

---

## 8. Models

`model/list` with `includeHidden: true`, on a ChatGPT login [live]. Lists depend on account and provider, so call it at runtime. It is a catalogue, not proof of access.

| Model id | Efforts | Default | Hidden |
|---|---|---|---|
| `gpt-6.3-astra` (default) | low, medium, high, xhigh, max, ultra, persistent | medium | |
| `gpt-6.2-astra` | low to ultra | low | |
| `gpt-6.2-sol` | low to ultra | low | |
| `gpt-6.1-sol` | low to ultra | low | |
| `gpt-6.1-terra` | low to ultra | low | |
| `gpt-6-astra` | low to ultra | medium | |
| `gpt-6-sol` | low to ultra | medium | |
| `gpt-6-luna` | low to max | medium | |
| `gpt-5.6-luna` | low to max | medium | |
| `gpt-5.6-sol` | low to ultra | low | yes |
| `gpt-5.6-terra` | low to ultra | medium | yes |
| `gpt-reserve`, `codex-auto-review` | low to max | medium | yes |

All accept text and images; `gpt-6.3-astra` also accepts audio. `ReasoningEffort` is typed as plain `string`. `ultra` enables proactive sub-agents [types].

---

## 9. Gotchas for servers

1. **A dead connection never ends the turn.** By default Codex retries network failures without limit ("Reconnecting... waiting for network"); the turn was still running after 40 s, and hung for the full 120 s wait when CA certificates were missing. Set `features.unbounded_connection_retries = false` and keep our own turn timeout.
2. **Interrupt does not kill commands.** After `turn/interrupt` the shell process kept running. Call `thread/backgroundTerminals/clean` (experimental) or stop the process. Closing stdin or SIGTERM cleaned up. **SIGKILL left orphans**, so kill the container or process group.
3. **Interrupt leaves items open.** No `item/completed` arrived for the running message or command. Close them ourselves on `turn/completed`. After a terminal clean, `item/completed` arrives **after** `turn/completed`.
4. **A bad key takes about 24 s to fail** with the built-in provider: it retries 401s over WebSocket and then HTTP. On a custom provider with retries at 0 it took 1.6 s. Or interrupt on the first `error` whose `codexErrorInfo` holds `httpStatusCode: 401`.
5. **A second `turn/start` during a turn does not queue or fail.** It joined the running turn and returned the same turn id. Serialize turns per thread.
6. **`turn/completed` does not mean success.** Check `turn.status`.
7. **Error text can leak.** Messages include upstream URLs, request ids and a partly masked key. Map `codexErrorInfo` to our own messages.
8. **`codexErrorInfo` is mixed**: a string (`"usageLimitExceeded"`, `"modelNotFound"`) or an object (`{"httpConnectionFailed":{"httpStatusCode":401}}`). A plain 400 came back as `"other"` with raw JSON as the message.
9. **Resume quietly changes things**: model, effort, instructions and credentials. See section 5.
10. **Commands use a login shell** (`zsh -lc`) and load the user's profile. Set `allow_login_shell = false`. The default `shell_snapshot` also starts shells for each new thread.
11. **`thread/start` can write project trust to `config.toml`** when `cwd` is inside a Git checkout or has a project marker [docs, 0.179.0 README].
12. **Models call tools through JavaScript.** Current models get an `exec` tool and call `tools.mcp__server__tool()` inside it. App-server still reports normal items, but one model call can produce many items, and MCP tools are listed only as a namespace. Write clear MCP server `instructions`.
13. **Unknown methods return `-32600`**, not `-32601`, with every valid method name in the message.
14. **`thread/shellCommand`, `process/*` and `fs/*` bypass the sandbox or touch the host.** Never proxy raw JSON-RPC from a web client.

### Error mapping [observed]

| Cause | `codexErrorInfo` | Retried |
|---|---|---|
| ChatGPT plan exhausted [live], API `insufficient_quota` [mock] | `usageLimitExceeded` | No |
| Bad key [live] | `{httpConnectionFailed:{httpStatusCode:401}}` | Yes |
| Unknown model, 404 [mock] | `modelNotFound` | No |
| Other 400 [mock] | `other` | No |
| 429 [mock] | `{responseTooManyFailedAttempts:{httpStatusCode:429}}` | Yes |
| 500 [mock] | `internalServerError` | Yes |
| No network [mock] | `{httpConnectionFailed:{httpStatusCode:null}}` | Forever by default |

---

## Still to verify

- A full successful turn on a real model: delta sizes, reasoning summaries, `phase`, usage. Needs an API key.
- Web search, `turn/plan/updated`, sub-agents, compaction, `dynamicTools`, `outputSchema`, image input.
- Bedrock and Azure end to end.
- Memory and start-up on Linux x64, and behaviour over long sessions.
- Moving a thread between different Codex versions, or between model providers.

## Sources

- App-server: https://learn.chatgpt.com/docs/app-server and https://github.com/openai/codex/blob/rust-v0.179.0/codex-rs/app-server/README.md
- SDK: https://learn.chatgpt.com/docs/codex-sdk
- Config: https://learn.chatgpt.com/docs/config-file/config-reference, https://learn.chatgpt.com/docs/config-file/config-advanced, https://learn.chatgpt.com/docs/config-file/environment-variables
- Auth: https://learn.chatgpt.com/docs/auth
- Sandbox: https://learn.chatgpt.com/docs/sandboxing, https://learn.chatgpt.com/docs/agent-approvals-security
- ChatGPT plan use in other apps: https://developers.openai.com/siwc/token-sharing-open-source
