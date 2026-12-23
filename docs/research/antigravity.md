# Google Antigravity harness: integration notes

Checked 2026-12-24 on macOS arm64 and in Linux arm64 containers. Versions: `google-antigravity` 0.1.24, `agy` 1.5.24 (1.6.3 is the newest in the changelog), Node 22.

How each claim was established:

- **[live]**: real model, using an existing `agy` login.
- **[stub]**: the real Google binary talking to a local fake Gemini endpoint. Harness behaviour is real; model output is scripted. No Gemini API key was available, so **the SDK and `localharness` have not been run against the real Gemini API**.
- **[source]** / **[docs]**: read in the package, the published proto, or Google's docs.
- **[unverified]**: not checked.

## 1. Which surface to build on

| Surface | Auth | Approvals and questions | Thinking text | Per-session config | Verdict |
| --- | --- | --- | --- | --- | --- |
| **`localharness`** binary from the PyPI wheel, driven from Node | API key, Vertex | Yes, both | Yes, per chunk | Full, one JSON message | **Recommended** |
| Python SDK `google-antigravity` | Same | Yes, as callbacks | Yes | Full | Safe fallback; needs a Python sidecar |
| `agy acp` (Agent Client Protocol, JSON-RPC on stdio) | Subscription login, API key, Vertex | Approvals yes | Yes, coarse | Partial | Best for a local, single-user product |
| `agy -p --output-format stream-json` | Same as `agy acp` | **No**; tools needing approval are soft-denied | No, token count only | Flags and files | Scripts only |
| Hosted agent, Gemini Interactions API | API key | Not found for built-in tools; custom functions pause the turn | Summaries (general API docs) | Inline | Different product: Google runs the sandbox |

**Recommendation: Node spawns `localharness` directly.** The Python SDK is itself a client for this Go binary (`connections/local/local_connection.py`), so Python is not needed at runtime. A Node client of about 45 lines ran text, tools, MCP, approvals, questions, cancel, resume and errors [stub].

Main risk: Google documents the Python API, not this wire protocol. The `.proto` is published in the [SDK repo](https://github.com/google-antigravity/antigravity-sdk-python) (Apache-2.0), but the package is marked Alpha and ships almost weekly. Pin the exact version and replay the fixtures on every upgrade. If that risk is not acceptable, run the Python SDK as a sidecar speaking JSONL; the event mapping below still applies because its `Step` objects mirror `stepUpdate`.

There is no official npm package. `@google/antigravity`, `@google/antigravity-sdk` and `google-antigravity` return 404, and `antigravity` is unrelated.

**Gemini CLI is a fallback only.** Google stopped serving it to consumer accounts (free, Pro, Ultra) on 2026-06-18. It still works with paid Gemini or Gemini Enterprise keys and Code Assist Standard/Enterprise licences ([announcement](https://developers.googleblog.com/an-important-update-transitioning-gemini-cli-to-antigravity-cli/)). `@google/gemini-cli-core` 0.74.1 is still published, Apache-2.0, and not marked deprecated.

## 2. `localharness` protocol

### Startup

1. Spawn the binary with no arguments.
2. Write to stdin: 4-byte little-endian length, then protobuf `InputConfig { storage_directory=1, port=2, bind_address=3, client_info=4, env=5 }`.
3. Read from stdout: 4-byte little-endian length, then `OutputConfig { port=1, api_key=2 }`.
4. Open `ws://127.0.0.1:<port>/` with header `x-goog-api-key: <api_key>`. This is a per-process secret, not the Gemini key.
5. Send `{"config": HarnessConfig}` and wait for `initializeConversationResponse`.

After the handshake, everything is proto3 JSON in camelCase text frames. **int64 values arrive as strings**, and default values are often omitted. One process serves one conversation.

### Messages

Client to harness: `userInput{parts}`, `haltRequest`, `policyDecisionResponse`, `questionResponse`, `toolResponse`, `callHookResponse`, `toolConfirmation`, `automatedTrigger`, `sessionEndRequest`.

Harness to client: `initializeConversationResponse`, `stepUpdate`, `trajectoryStateUpdate`, `usageUpdate`, `policyDecisionRequest`, `toolCall` (a tool your host must run), `callHookRequest`, `sessionEndResponse`.

`stepUpdate` fields that matter:

- `trajectoryId`, `stepIndex`: together, the step's identity. `parentTrajectoryId` is set for subagents.
- `state`: `STATE_ACTIVE`, `STATE_DONE`, `STATE_ERROR`, `STATE_WAITING_FOR_USER`.
- `source`: `SOURCE_USER`, `SOURCE_MODEL`, `SOURCE_SYSTEM`. `target`: `TARGET_USER`, `TARGET_MODEL`, `TARGET_ENVIRONMENT`.
- `textDelta`, `thinkingDelta` are increments; `text`, `thinking` are cumulative.
- At most one payload: `runCommand`, `mcpTool`, `customTool`, `viewFile`, `createFile`, `editFile`, `listDirectory`, `findFile`, `searchDirectory`, `searchWeb`, `readUrlContent`, `generateImage`, `invokeSubagent`, `skillLookup`, `runWorkflow`, `compaction`, `finish`, `error`.

### Order of one turn [stub]

```
-> userInput
<- trajectoryStateUpdate RUNNING
<- stepUpdate  source=USER  DONE                      (echo of the prompt)
<- stepUpdate  source=MODEL target=USER  ACTIVE       thinkingDelta ...
<- stepUpdate  source=MODEL target=USER  ACTIVE       textDelta ...
<- policyDecisionRequest {requestId, toolArgs}        (BEFORE the tool's step exists)
-> policyDecisionResponse {requestId, outcome}
<- stepUpdate  runCommand  ACTIVE (repeated)
<- stepUpdate  runCommand  DONE   {exitCode, combinedOutput}
<- usageUpdate                                        (cumulative)
<- stepUpdate  source=MODEL target=USER  DONE
<- trajectoryStateUpdate FULLY_IDLE                   (the only reliable end of turn)
```

Granularity: one `stepUpdate` per upstream SSE chunk, for both text and thinking. Command output arrived only at the end, with stdout and stderr merged and CRLF line endings.

### Samples

```json
{"stepUpdate":{"trajectoryId":"T","stepIndex":1,"state":"STATE_ACTIVE","source":"SOURCE_MODEL","target":"TARGET_USER","thinking":"**Considering** the request.","textDelta":"from ","thinkingDelta":"","text":"Hello from "}}
{"policyDecisionRequest":{"requestId":"2","ruleId":"rule_0","toolArgs":{"toolName":"get_price","argumentsJson":"{\"ticker\":\"ABC\"}","serverName":"probe","callId":"c2","trajectoryId":"T","stepIndex":4}}}
{"policyDecisionResponse":{"requestId":"2","outcome":"POLICY_EVALUATION_OUTCOME_ALLOW"}}
{"stepUpdate":{"trajectoryId":"T","stepIndex":3,"state":"STATE_DONE","source":"SOURCE_MODEL","target":"TARGET_ENVIRONMENT","text":"Price","mcpTool":{"serverName":"probe","toolName":"get_price","argumentsJson":"{\"ticker\":\"ABC\"}"}}}
{"callHookRequest":{"requestId":"hook_request_x_4","name":"PostTool","type":"LIFECYCLE_HOOK_POST_TOOL","postToolArgs":{"toolName":"get_price","result":"{\"ticker\":\"ABC\",\"price\":42.5}","error":"","serverName":"probe","callId":"c2","trajectoryId":"T","stepIndex":4}}}
{"stepUpdate":{"stepIndex":1,"state":"STATE_WAITING_FOR_USER","questionsRequest":{"questions":[{"multipleChoice":{"question":"Which color?","choices":["Red","Blue"],"isMultiSelect":false}}]}}}
{"questionResponse":{"trajectoryId":"T","stepIndex":1,"response":{"answers":[{"multipleChoiceAnswer":{"selectedChoiceIndices":[1]}}]}}}
{"trajectoryStateUpdate":{"trajectoryId":"T","state":"STATE_FULLY_IDLE","error":"Error 404, Message: models/no-such-model is not found, Status: NOT_FOUND, ...","errorCode":"NOT_FOUND"}}
```

### Tool events: use hooks, not steps

**`stepUpdate` is not enough for tool events.** Finished MCP and `viewFile` steps carry no result, built-in and MCP steps carry no call id, and a denied tool's step does not name the tool. The `stepIndex` in approvals and hooks can also be one or two higher than the step's own index.

Setting `enabledHooks` to `LIFECYCLE_HOOK_PRE_TOOL`, `LIFECYCLE_HOOK_POST_TOOL` and `LIFECYCLE_HOOK_ON_TOOL_ERROR` fixes this [stub]. Every hook has `callId`, `toolName` and `serverName`; `POST_TOOL` also has `result`. **The harness waits for an answer to each hook**, so always reply:

```json
{"callHookResponse":{"requestId":"...","preToolResult":{"decision":"ALLOW"}}}
{"callHookResponse":{"requestId":"...","emptyResult":{}}}
{"callHookResponse":{"requestId":"...","onToolErrorResult":{}}}
```

Order for one tool: `PRE_TOOL` hook, `policyDecisionRequest`, step updates, then `POST_TOOL` or `ON_TOOL_ERROR`. After a denial, neither of the last two fires, so emit the failure when you send the denial.

### Mapping to normalized events

| Antigravity | Normalized |
| --- | --- |
| `initializeConversationResponse` | `session.started` (`cascadeId` is the session id; `history` is present on resume) |
| `trajectoryStateUpdate` RUNNING, root trajectory | `turn.started` |
| step MODEL to USER, no payload, `thinkingDelta` | `reasoning.delta` |
| same, `textDelta` | `text.delta` |
| same, `STATE_DONE` | `message.completed` |
| `PRE_TOOL` hook | `tool.started` (`callId`, name, server, arguments) |
| `POST_TOOL` hook | `tool.completed` (`result`; for commands, check `exit_code`) |
| `ON_TOOL_ERROR` hook, or our own denial | `tool.failed` |
| `policyDecisionRequest` | `approval.requested` (key on `requestId`, link by `callId`) |
| `STATE_WAITING_FOR_USER` with `questionsRequest` | `question.requested` (key on `trajectoryId` + `stepIndex`) |
| `toolCall` | host tool call; answer with `toolResponse{id, responseJson}` |
| `usageUpdate` | `usage` (cumulative; subtract the turn's starting value) |
| `compaction` step | `context.compacted` |
| FULLY_IDLE, no `error` | `turn.completed`; with `stopReason`, limit reached |
| FULLY_IDLE with `error` | `turn.failed` (`errorCode`, e.g. `INVALID_ARGUMENT`, `NOT_FOUND`) |
| FULLY_IDLE after we sent `haltRequest` | `turn.cancelled` |
| WebSocket or process closes mid-turn | `turn.failed` |

Ignore for text output: `SOURCE_USER` steps (echo), `textDelta` on steps with a tool payload (a short label), and `textDelta` on `STATE_ERROR` steps (an error message). Steps with `parentTrajectoryId` belong to subagents [source, not exercised].

### ACP mapping (`agy acp`)

`agent_message_chunk` is `text.delta`; `agent_thought_chunk` is `reasoning.delta`; `tool_call` and `tool_call_update` are `tool.*` and include `rawOutput`; `session/request_permission` is `approval.requested`; the `session/prompt` response carries `stopReason` and per-turn usage.

- **Model errors look like success.** With a bad key, the error arrives as an `agent_message_chunk` starting with a warning sign, and the turn returns `stopReason: "end_turn"` with no `usage` [stub].
- Cancel works and returns `stopReason: "cancelled"` [stub].
- `session/resume` restores without replay; `session/load` replays the history as updates [stub].
- Unknown session: error `-32002`. Unknown model: `-32602` [stub].
- Live text arrives in few, large chunks. No thought text appeared at `low` effort; one summary chunk appeared at `high` [live].

## 3. Approvals, questions, workspace, sandbox

- **Approvals.** Policy rules match a tool, optionally a server, and decide allow, deny or ask. For a UI that approves everything, use one rule: `{tool:"*", decision:"POLICY_DECISION_ASK_USER", isDynamic:true, ruleId:"rule_0"}` [stub]. A denial reaches the model as an error and the turn continues.
- With rules present, unmatched calls fail closed. A specific deny beats ask, which beats allow; `*` is checked last [docs, `/docs/sdk/policies`].
- `ask_question` also triggers the `*` approval rule. Allow it automatically, or the user is prompted twice [stub].
- **`agentBehavior`.** Use `AGENT_BEHAVIOR_INTERACTIVE` for chat. In autonomous mode the system prompt tells the model that the user cannot answer [stub].
- **Workspace containment** blocks file tools outside the workspace before any approval is asked. **The allowed list also includes `appDataDir` and the shared `/tmp`** [stub]. It does not restrict `run_command`.
- In the Python SDK, `policies=[allow_all()]` turns containment off unless paired with `workspace_only` [docs].
- **OS sandbox** (`runCommand.enableSandbox`) covers `run_command` only:
  - macOS: reading and writing the home directory was blocked; writing `/tmp` was allowed [stub].
  - Default Docker container: `sandboxStatus.available` was **true**, but every command then failed with `operation not permitted` [stub]. The same happens on a stock Ubuntu 24.04 machine. With user namespaces allowed, commands run. Test it with a real command at startup.
  - It writes under `~/.gemini/sandbox` even when `appDataDir` is set. Give each tenant its own `HOME`.
- For several tenants, use one container per tenant or session. Do not rely on the harness for isolation.

## 4. Per-session configuration

```json
{"config":{
  "cascadeId":"tenant-42-session-2026-12-24-0000001",
  "sessionContinuationMode":"CREATE_OR_RESUME",
  "appDataDir":"/data/t42/app",
  "workspaces":[{"filesystemWorkspace":{"directory":"/data/t42/ws"}}],
  "agentBehavior":"AGENT_BEHAVIOR_INTERACTIVE",
  "systemInstructions":{"appended":{"appendedSections":[{"title":"tenant","content":"..."}]}},
  "models":[{"name":"gemini-4-hydrogen","types":["MODEL_TYPE_TEXT"],
    "geminiApiEndpoint":{"apiKey":"...","baseUrl":"...","options":{"thinkingLevel":"low"}}}],
  "harnessSideTools":{"viewFile":{"enabled":true},"runCommand":{"enabled":true},"userQuestions":{"enabled":true}},
  "mcpServers":[{"name":"crm","http":{"url":"https://...","headers":{"Authorization":"Bearer ..."}},
    "enabledTools":["get_price"],"timeoutSeconds":30,"forceAllToolsEager":true}],
  "enabledHooks":["LIFECYCLE_HOOK_PRE_TOOL","LIFECYCLE_HOOK_POST_TOOL","LIFECYCLE_HOOK_ON_TOOL_ERROR"],
  "policyConfig":{"rules":[{"tool":"*","decision":"POLICY_DECISION_ASK_USER","isDynamic":true,"ruleId":"rule_0"}]},
  "budgetConfig":{"maxModelCalls":50},
  "retryConfig":{"apiRetry":{"maxRetries":2,"initialSleepDurationMs":500}}
}}
```

- **MCP** is Streamable HTTP. Custom headers reached the server on its POST requests [stub]. The model sees the tool as `mcp_<server>_<tool>`; hooks and approvals give server and tool separately. Each server also adds `list_resources` and `read_resource`.
- MCP tools load lazily by default: schemas go to disk and the model opens them with `view_file`. Set `forceAllToolsEager` if file viewing is off. The default timeout is 300 s [docs].
- **System prompt.** `appended` adds sections. `custom` replaces the whole prompt: with it and `AGENT_BEHAVIOR_MINIMAL`, the model got only our text [stub].
- **Built-in tools** are off unless listed. `harnessSideTools: {}` left only MCP and host tools [stub]. The Python SDK turns on a wide default set, including subagents, web search and image generation.
- **Working directory** is the workspace directory. **Thinking level** is an option on the model endpoint.
- **ACP equivalents** [stub]: `session/new` takes `cwd` and `mcpServers` with headers. Append to the system prompt with `_meta.antigravity.systemPrompt.append`; top-level `_meta.systemPrompt` is silently ignored. Set `model`, `thought_level` and `mode` through `session/set_config_option`. I did not find a way to turn off individual built-in tools.

## 5. Sessions and moving hosts

- Each conversation is one SQLite file: `<storage_directory>/<cascadeId>.db`. `-wal` and `-shm` files exist while it is open.
- **Moving works.** Copying only the `.db` to a new storage directory, with a new `appDataDir`, resumed with full history and used the new MCP headers [stub, same machine]. Moving between machines or CPU types is [unverified]. Stop the process before copying.
- `<appDataDir>/brain/<id>/` holds artifacts, MCP schemas and a transcript. Copy it only if artifacts matter.
- You can choose the id: at least 32 characters from `[a-zA-Z0-9-]` [docs; 36-character custom id accepted, stub].
- Resuming a missing id kills the process: WebSocket code 1006, reason on stderr [stub].
- **MCP header values are stored in plaintext in the `.db`**, by both `localharness` and `agy` [stub, live]. The Gemini key was not found there. Use short-lived MCP tokens and encrypt stored sessions.
- Without a storage directory, the Python SDK uses a temp directory and never deletes it [docs].

## 6. Auth and tenant isolation

- **`localharness` and the SDK:** Gemini API key, Vertex AI, or a local OpenAI-compatible server. There is no subscription login. `baseUrl` can be overridden per model.
- **`agy`:** Google login, or `GEMINI_API_KEY` with `"modelProvider":"gemini"` in settings. `GOOGLE_GEMINI_BASE_URL` was honoured by both headless and ACP modes [stub].
- **Environment leak.** `run_command` inherits the harness's environment and `InputConfig.env`: a `GEMINI_API_KEY` set on the process was visible to the shell. A key passed only in `config.models` was not [stub]. Spawn with a minimal environment (`PATH`, a per-tenant `HOME`) and pass the key in the config.
- **MCP metadata.** `tools/call` from `agy` includes `_meta` with a local artifact path and conversation ids. Third-party MCP servers will see them [live].
- **Subscription policy.** The [terms](https://antigravity.google/terms/) prohibit "sharing, pooling, or reselling individual entitlements across multiple users". They also bar using Antigravity OAuth credentials directly in third-party software, and bypassing the official runtime. Running the unmodified harness through ACP or headless mode, including behind a third-party UI, is allowed. So a hosted service needs API keys or Vertex; a login may only serve its own user.
- Ask legal whether driving `localharness` without the Python wrapper counts as "bypassing the runtime". The code is Apache-2.0 and it uses an API key, which suggests not, but nothing I found settles it.

## 7. Process model, platforms, licence

| Measure | Result |
| --- | --- |
| Binary size | 126 MB on macOS, 131 MB on Linux arm64; wheels about 38 to 44 MB |
| Spawn to ready, macOS | 0.7 to 2.2 s, 2.5 s on first run |
| 5 started together, macOS | 5.2 to 6.8 s each |
| Spawn to ready, Linux arm64 container | 1.2 to 3.0 s |
| Memory per process | 55 to 61 MB idle, 108 MB after a turn (macOS); about 120 MB idle (Linux) |
| Python SDK on top | 83 MB; 13.5 s first import, cold |
| `agy acp` | About 106 MB with two sessions; 0.7 to 4 s to ready |
| `agy -p` | About 215 MB peak, 11.7 s for a one-tool turn [live] |

This laptop was running other work, so treat the times as rough.

- **Platforms:** macOS arm64 and x86_64, Linux x86_64 and aarch64 (glibc and musl), Windows amd64 and arm64.
- **Linux:** the binary is static, and the arm64 glibc and musl wheels contain the same build. It ran on `node:22-slim`, including as non-root with all capabilities dropped. On `node:24-alpine` it starts, but **`run_command` needs `bash`, which Alpine lacks**. x86_64 was not run.
- **Getting the binary:** it comes only in the PyPI wheel. Extract `google/antigravity/bin/localharness` at build time and check its hash.
- **Licence:** the wheel is Apache-2.0 and its licence file has no exception for the binary, so redistribution looks permitted; confirm with legal. I found no licence for `agy`; have users install it themselves.

## 8. Models and thinking levels

From `agy models` on a consumer paid plan [live]:

| Model | Levels |
| --- | --- |
| `gemini-4-hydrogen` (SDK and hosted default), `gemini-4-neon`, `gemini-helium` | low, medium, high, xhigh |
| `gemini-4-carbon` | low, medium, high |
| `gemini-pro-orchestrator`, `gemini-pro-orchestrator-neon` | none listed |
| `claude-opus-5-5`, `claude-sonnet-5-5` | low, medium, high |

- The CLI joins model and level (`gemini-4-hydrogen-low`). ACP and `localharness` take them separately. The SDK also accepts `minimal`.
- **Claude models are not available with a Gemini API key.** They need a subscription or Vertex Model Garden, through the app or CLI [docs]. Route Claude to the native Claude harness instead.
- No GPT models were listed. The docs mention OpenAI models only through the enterprise gateway.
- With an API key and no model set, `agy` called `gemini-3.1-pro-preview` [stub]. Always set the model.
- ACP listed models without checking that the key can use them [stub].

## 9. Gotchas for servers

1. **Cancel is reported as normal completion.** After `haltRequest` the turn ends `FULLY_IDLE`, not `CANCELLED`, and the partial text step is `DONE`. Track your own cancel flag. It took about 10 ms, killed the running command, and left the session usable.
2. **Killing the harness orphans its commands.** After SIGKILL, the child `sleep` kept running. Send `haltRequest` first, or kill the whole container or process group.
3. **Dropping the WebSocket did not stop the process** within 1.5 s. Closing stdin did. Always close stdin.
4. **A failed command is still `STATE_DONE`.** Check `exitCode`.
5. **An unreachable model looks like a hang.** Defaults are 8 retries with backoff up to 4 minutes [docs]; `agy acp` sent nothing for over 90 s with the endpoint down. Set `retryConfig` and your own turn timeout.
6. **A second `userInput` during a turn is merged into it**, with one `FULLY_IDLE` for both. Queue messages if each needs its own turn.
7. **Tool names can change in a shared `agy acp` process.** When two sessions both had a server named `probe`, the second session's tool became `mcp_probe_f844cbcb_get_price`. I saw no header mixing between them. Do not match on the full name.
8. **`agy --gemini_dir` needs an absolute path.** A relative path is resolved against the home directory, not the current one. The flag is undocumented for headless mode.
9. **Usage is cumulative** in `localharness` and in resumed CLI sessions.
10. **The prompt is not neutral.** The harness wraps user text in tags, adds the local time, and includes workspace paths and the conversation id.
11. **Budget stops are not errors.** They end `FULLY_IDLE` with a `stopReason` such as `STOP_REASON_MAX_MODEL_CALLS_EXCEEDED`.

## Hosted agent, for comparison

Source: [Antigravity agent docs](https://ai.google.dev/gemini-api/docs/antigravity-agent) and the related Interactions API pages. Not run; it needs an API key.

- `client.interactions.create({ agent: "antigravity-preview-09-2026", input, environment: "remote" })` in `@google/genai`, API version `v1beta`. Preview; schemas may change.
- Streams `interaction.created`, `step.start`, `step.delta`, `step.stop`, `interaction.completed` and `error`.
- Supports remote MCP over Streamable HTTP with `headers` and `allowed_tools`; server names must be lowercase.
- Continue with `previous_interaction_id` plus the environment id. Stored 55 days on paid projects, 1 day on free, unless `store=false`.
- **`thinking_level` is rejected with a 400**, as are `temperature` and `max_output_tokens`. Structured output is not supported.
- Google documents hooks that run inside its sandbox, but I found no way to ask your user to approve a built-in tool.

Consider it as a separate, later adapter when you want Google to host the sandbox.

## Not verified

- `localharness` or the SDK against the real Gemini API or Vertex, including real thinking granularity and rate-limit errors.
- Linux x86_64, Windows, and the Linux sandbox with user namespaces enabled.
- Subagent, compaction, image, web-search and workflow events on the wire.
- Claude through the SDK's Vertex endpoint.
- `agy` newer than 1.5.24.
