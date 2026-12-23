# Where the harness runs, and how tenants are isolated

Checked 2026-12-24 against official docs, installed SDK types and local Docker tests. No vendor account was used, so nothing about E2B, Modal, Daytona, Vercel, Cloudflare, AWS or Azure was run live.

Tags: **[ran]** I ran it here. **[types]** read in the installed SDK. **[doc]** vendor documentation. **[inference]** my reasoning. **[unverified]** not confirmed.

## Decisions

1. **Port:** `spawn()` with streaming stdin, stdout and stderr, plus files and lifecycle (section 1). No port-exposure method in v1.
2. **Architecture:** run the harness inside the sandbox. All three native harnesses support that today.
3. **Keys:** keep the real key outside the sandbox. The harness gets a per-session token and a base URL pointing at a gateway we run. The gateway swaps in the real key.
4. **Tenancy:** one sandbox per session. The local-process driver is for one trusted user, and multi-tenant mode must refuse to start with it.
5. **Docker** is the self-hosted default, with the flags in section 5. Hostile tenants need gVisor or a microVM.

The most important result: hiding the key from the shell's environment does not protect it. With Codex's strict environment policy on, `env` was clean, but a shell command still read the key from `/proc/<pid>/environ` [ran].

## 1. The port

```ts
export interface SandboxProvider {
  readonly name: string
  /** Multi-tenant mode refuses 'none'. gVisor and microVMs are 'own-kernel'. */
  readonly isolation: 'none' | 'shared-kernel' | 'own-kernel'
  /** Must throw if it cannot enforce part of the spec, such as egress. */
  create(spec: SandboxSpec): Promise<Sandbox>
  /** Reattach after a server restart. Null if it is gone. */
  attach(id: string): Promise<Sandbox | null>
}

export interface SandboxSpec {
  image: string
  /** Hosts the sandbox may reach. Empty means no network. */
  egress: { allow: string[] }
  limits: { cpus: number; memoryMiB: number; pids?: number; diskMiB?: number; maxLifetimeMs: number }
  /** Session and tenant ids, used to find and remove orphans. */
  labels: Record<string, string>
}

export interface Sandbox {
  readonly id: string
  /** argv only, no shell string, no PTY. */
  spawn(p: { argv: string[]; cwd: string; env: Record<string, string>; signal?: AbortSignal }): Promise<SandboxProcess>
  readFile(path: string): Promise<Uint8Array>
  writeFile(path: string, data: Uint8Array): Promise<void>
  /** Disk survives, processes may not. attach() wakes it. */
  suspend?(): Promise<void>
  /** Idempotent. */
  destroy(): Promise<void>
}

export interface SandboxProcess {
  readonly stdin: WritableStream<Uint8Array>   // ordered; close() sends EOF
  readonly stdout: ReadableStream<Uint8Array>  // bytes; the caller splits lines
  readonly stderr: ReadableStream<Uint8Array>
  readonly exited: Promise<{ code: number | null; signal?: string }>
  kill(signal?: 'SIGTERM' | 'SIGKILL'): Promise<void>
}
```

Rules for drivers:

- **A process can vanish at any time.** Every vendor has a maximum lifetime or can restart the host. The server resumes from the harness's own saved session, not from a live process.
- **`suspend` promises only disk.** E2B keeps memory. Vercel and Cloudflare keep only files.
- **Bytes, not text.** Splitting on chunk boundaries breaks multi-byte characters. Cap line length in the caller.
- **Files can be built on `spawn`** (`cat` and `tee` as the sandbox user), so a driver need not write them. `docker cp` cannot reach tmpfs mounts, and a read-only container uses those ([doc](https://docs.docker.com/reference/cli/docker/container/cp/)).

This is close to what the Vercel AI SDK arrived at: its `SandboxSession` has file methods, `run` and `spawn`, and its Claude adapter runs the CLI in the sandbox through `spawnClaudeCodeProcess` ([source](https://github.com/vercel/ai/tree/main/packages/harness), revision `a645390`, read locally). It also has port exposure and network-policy calls. Leave those out until an adapter needs them.

### How each harness uses `spawn`

| Harness | Fit |
| --- | --- |
| Claude Agent SDK | The SDK stays on our server. Its `spawnClaudeCodeProcess` hook starts the CLI in the sandbox [types]. This worked against a hardened container [ran]. The hook is synchronous and `spawn` is not, so wrap it with pass-through streams. Set `pathToClaudeCodeExecutable` to the path inside the image. |
| Codex | `codex app-server` is JSON lines on stdio. It worked in a hardened container [ran]. |
| Antigravity | `localharness` does its handshake on stdio, then moves to a WebSocket on the sandbox's localhost ([source](https://github.com/google-antigravity/antigravity-sdk-python), read locally). Put a small relay in the image that starts it and copies WebSocket frames to stdio. The relay is not built or tested. `agy acp` speaks stdio directly. See `antigravity.md`. |

### Which vendors fit

| Vendor | Streaming stdin and stdout | Way in from Node |
| --- | --- | --- |
| Docker | Yes [ran] | `docker exec -i` or the Engine API |
| E2B | Yes [types] | `commands.run({background, stdin})` plus `commands.streamInput`. Use that, not `sendStdin`: separate requests have no ordering guarantee. Set `timeoutMs: 0`; the default is 60 s. |
| Modal | Yes [types] | `sandbox.exec()` returns web streams. Closest match to the port. |
| Daytona | Yes, v2 SDK [types] | `process.start({stdin:'open'})`, `writeStdin`, `streamLogs`. Output is log frames with a cursor, so the driver converts them. |
| Vercel Sandbox | Yes [types] | `runCommand({detached, stdin})`, `writeStdin`, `logs()` |
| Azure Container Apps Sandboxes | Yes [types], beta SDK | `startExecSession` over WebSocket. Set `allocateTerminal: false`; it defaults to true. Reconnect not found. |
| Azure Foundry hosted agents | Preview | `exec/stream` WebSocket, documented for diagnostics, no reconnect ([doc](https://learn.microsoft.com/azure/foundry/agents/how-to/exec-hosted-agent-session)) |
| Cloudflare | Yes, but only inside a Worker or Durable Object [doc] | Needs a small bridge Worker that relays a WebSocket |
| AWS AgentCore Runtime | **No clean pipe.** One command API has no stdin; the shell API is a terminal. | Put a bridge in the image and use its `/ws` endpoint |
| AWS AgentCore Code Interpreter | **No** | Tool calls only. Usable as a place to run tools, not a harness. |
| Azure dynamic sessions | **No** | HTTP to your container only |

**Why spawn wins over a port:** Docker and five hosted vendors offer it directly from Node, two harnesses speak stdio natively, and nothing in the sandbox has to listen on a network. A port-first design would put a server, its auth and its reconnect logic in every image. Vendors that offer only a port can hide a bridge behind the same `spawn()`.

## 2. Vendor details

| | Isolation | Longest run | Pause or snapshot | Egress control | Adds keys outside the sandbox |
| --- | --- | --- | --- | --- | --- |
| Docker | Shared kernel | None | Volumes; no memory pause used | Networks plus our gateway | Our gateway |
| E2B | microVM (not re-checked) | 1 h Hobby, 24 h Pro; pausing resets it | Memory and disk, snapshots, fork | Domain, IP, CIDR | Yes |
| Modal | gVisor or VM | 24 h (default 5 min) | Disk snapshots; memory is experimental | Outbound policy | Yes, beta |
| Daytona | Containers by default, VMs as a separate class | Configurable; v2 default 5 min | Pause needs `persistent`; containers only stop | Domain or CIDR; lower tiers restricted | Yes, headers only |
| Vercel | Firecracker microVM | 45 min Hobby, 24 h Pro | Disk snapshots, auto-resume | Domain or CIDR | Yes |
| Cloudflare | microVM | No guarantee | Disk snapshots, beta | Off, or through a Worker | Yes, in the Worker |
| AgentCore Runtime | microVM per session | 8 h; 14 days on Instances | Session storage, preview | VPC security groups | None found |
| Azure Sandboxes | microVM | **[unverified]** | Memory and disk | Policy; open by default | Yes, also managed identity |

| | Cold start | Price shape | Custom image | TypeScript SDK |
| --- | --- | --- | --- | --- |
| E2B | [unverified] | Per second while running. 2 vCPU: $0.000028/s, memory extra. Pro from $150/month. | Yes | `e2b` 2.68.0 |
| Modal | [unverified] | The larger of request and use. $0.1419/core-h (1 core is 2 vCPU), $0.024/GiB-h | Yes | `modal` 0.12.1 |
| Daytona | Under 90 ms (vendor claim) | Reserved size by state. Page lists $0.0858/vCPU-h; which states it covers was not checked. | Yes | `@daytona/sdk` 2.18.0 |
| Vercel | [unverified] | $0.128/active vCPU-h, $0.0212/GB-h. Waiting on the model is not billed as CPU. | From Vercel's registry only | `@vercel/sandbox` 5.4.1 |
| Cloudflare | Often 1 to 3 s [doc] | $0.000020/active vCPU-s, $0.0000025/GiB-s, after plan allowance | Yes | Worker-only |
| AgentCore Runtime | [unverified] | $0.1276/vCPU-h and $0.0169/GB-h, by use | Yes, 2 GB (V1) or 10 GB (V2) | AWS SDK; no class for the WebSocket or shell calls |
| Azure Sandboxes | Sub-second (vendor claim) | Per vCPU-s and GiB-s while running | Yes | `@azure/containerapps-sandbox` 2.0.0-beta.2 |

All of them accept environment variables and offer file access. AgentCore environment variables are fixed per runtime version, capped at 4 KB, and so cannot carry a session's token; the bridge must take it in its first message.

Other traps:

- **AgentCore:** any code in the VM can fetch the execution role's credentials from the metadata service ([doc](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/security-best-practices.html)). Give that role almost nothing. WebSocket connections end after 60 minutes, so the bridge must replay.
- **Daytona:** its intro claims a dedicated kernel, but default sandboxes are Linux containers. Use the VM class for hostile tenants.
- **Vercel:** domain rules match the TLS server name, so domain fronting is possible unless TLS is terminated ([doc](https://vercel.com/docs/sandbox/concepts/firewall)).

**First drivers:** `local` and `docker`. For the first hosted one, E2B: it is callable from any Node server, keeps processes across pauses, and has the most complete key injection. Modal is a close second. Azure is promising but still a beta SDK.

## 3. Harness inside or outside

| | Harness inside (recommended) | Harness outside, tools inside |
| --- | --- | --- |
| Native tools | Work unchanged | Lost for Claude unless you replace them |
| Provider key | Must be kept out on purpose | Stays outside naturally |
| Hooks, stdio MCP, plugins | Run in the sandbox | Run on our server unless blocked |
| Idle cost | Sandbox is held while the model thinks | Sandbox can sleep |

What each harness permits:

- **Claude Agent SDK:** Anthropic's deployment guide puts the harness inside the boundary and the credential proxy outside ([doc](https://code.claude.com/docs/en/agent-sdk/secure-deployment)). There is no option to run built-in tools somewhere else. You could disable them and supply your own MCP tools, but then it is no longer the native harness [inference]. Anthropic's separate Managed Agents product does split this way, with Anthropic hosting the loop (beta, [doc](https://platform.claude.com/docs/en/managed-agents/self-hosted-sandboxes)).
- **Codex:** has an experimental split. `codex exec-server` runs commands remotely while app-server stays outside [types]. Worth revisiting when stable.
- **Antigravity:** no split found.

## 4. Keys

### What the tests showed

Real harness binaries, fake model APIs, fake keys, hardened container (section 5), a shell command issued through the model.

| Setup | `env` in the shell | `/proc/*/environ` |
| --- | --- | --- |
| Claude, key in env | **Leaked** | **Leaked** |
| Codex, default policy, provider `env_key` | **Leaked** | **Leaked** |
| Codex, `inherit="core"`, `ignore_default_excludes=false` | Clean | **Leaked** |
| Claude, gateway plus session token | Session token only | Session token only |

In the last row the fake API received the real key and the turn completed.

- **Same user means readable.** All processes run as one user. Dropping capabilities and `no-new-privileges` did not help. A different user could not read it [ran], but neither harness offers to run its shell as another user [inference].
- **Claude's `CLAUDE_CODE_SUBPROCESS_ENV_SCRUB=1`** puts Bash in its own PID namespace. It would not start in a plain image: it needs `bubblewrap`, then also `socat` [ran]. I did not get it working. It also forced the permission mode back to default.
- **Nested sandboxes fail in default Docker.** `bwrap` and Codex's `workspace-write` both failed with "No permissions to create a new namespace" [ran]. Loosening seccomp to fix this weakens the outer wall, so do not. Use Codex's `externalSandbox` or `danger-full-access`, and let the container isolate.
- **`docker inspect` shows env values** to anyone with Docker access [ran].

### The gateway

One small reverse proxy outside the sandbox, and the only host a sandbox can reach by default:

1. The sandbox gets a random token bound to one session. It is revoked when the session ends.
2. The gateway checks the token, **removes any credential the client sent**, and adds the real key. Without the removal, an attacker can send data to their own account at an allowed provider.
3. It allows only the needed paths and, if set, models. It enforces per-session request and token limits.
4. It forwards to a base URL fixed at session creation, never one named in the request.
5. Remote MCP servers go through it too (`/mcp/<server-id>`), so their tokens also stay outside.
6. It streams bodies unmodified and never logs auth headers or bodies.

A stolen session token still lets code in that sandbox spend that session's budget. That is the remaining risk, and the limits bound it.

| Harness | Point it at the gateway |
| --- | --- |
| Claude, Anthropic | `ANTHROPIC_BASE_URL`, with the token in `ANTHROPIC_API_KEY` [ran] |
| Claude, Bedrock | `CLAUDE_CODE_USE_BEDROCK=1`, `ANTHROPIC_BEDROCK_BASE_URL`, `CLAUDE_CODE_SKIP_BEDROCK_AUTH=1`; the gateway signs. Forward the event-stream body and its content type unchanged ([doc](https://code.claude.com/docs/en/amazon-bedrock)). Not run. |
| Codex, OpenAI or compatible | Custom `model_providers` entry with `base_url` and `env_key` [ran against a fake API in the same container, not through the gateway] |
| Codex, Bedrock | Built-in provider takes `AWS_BEARER_TOKEN_BEDROCK`. Base URL override not verified; otherwise use a custom provider aimed at the gateway. |
| Antigravity | `baseUrl` per model; see `antigravity.md` |

**Bedrock:** SigV4 signs the whole request, so a vendor feature that only swaps a header cannot do it. Our gateway can. Bedrock API keys are plain bearer tokens; short-term ones last up to 12 hours ([doc](https://docs.aws.amazon.com/bedrock/latest/userguide/api-keys.html)).

**Vendor key injection** (E2B, Modal, Daytona, Vercel, Cloudflare, Azure) does steps 1 and 2 without our gateway. It matters when a hosted sandbox cannot reach a self-hosted server. Treat it as a later option: it differs per vendor and does not cover SigV4 in general.

## 5. Docker defaults

One internal network per session, with the gateway attached to it and to a normal network.

```sh
docker network create --internal \
  -o com.docker.network.bridge.gateway_mode_ipv4=isolated  ahs-$SESSION
docker network connect --alias gateway ahs-$SESSION ahs-gateway

docker run -d --init --rm --pull never \
  --name ahs-$SESSION --label ahs.session=$SESSION \
  --network ahs-$SESSION \
  --user 1000:1000 --read-only \
  --cap-drop ALL --security-opt no-new-privileges \
  --ipc private --cgroupns private \
  --memory 2g --memory-swap 2g --cpus 2 --pids-limit 512 --ulimit nofile=4096:4096 \
  --tmpfs /tmp:rw,nosuid,nodev,size=512m \
  --tmpfs /home/agent:rw,nosuid,nodev,size=512m,uid=1000,gid=1000 \
  -v ahs-$SESSION-work:/workspace \
  --log-driver none \
  $IMAGE@sha256:... sleep infinity

docker exec -i -w /workspace ahs-$SESSION <harness argv>
```

What was run: a container started with exactly these `docker run` flags (`node:22-slim`, not pinned by digest). Separately, the real Claude CLI completed a turn through the gateway under the same hardening, but as the container's main process, with 1 GiB, 256 pids, smaller tmpfs mounts and a tmpfs workspace.

Two traps found while testing [ran]:

- **The workspace volume is owned by root** unless the image already has `/workspace` owned by uid 1000. Create that directory in the image.
- **Killing the `docker exec` client leaves the process running inside.** Dropping the connection is not a kill. `kill()` must signal the process from inside the container, or `destroy()` must remove the container.

| Flag | Why |
| --- | --- |
| `--internal` and `isolated` | The internet, `169.254.169.254` and outside DNS were unreachable; only the gateway answered [ran]. `--internal` alone leaves host services reachable on the bridge address ([doc](https://docs.docker.com/engine/network/port-publishing/#gateway-modes)). |
| One network per session | Containers on one network can reach each other. |
| `--memory-swap` equal to `--memory` | Otherwise it can use swap. Over the limit the process was killed, exit 137 [ran]. |
| `--pids-limit` | Stopped a fork burst [ran]. |
| `--init` | Reaps finished children, which otherwise use up the pid limit. |
| `--log-driver none` | Docker's default driver writes the main process's output to host disk. If the harness is ever the main process, that is the whole conversation. |
| Default seccomp | Keep it. Never `unconfined`. |

Never use `--privileged`, the Docker socket, `--network host`, host PID, or a bind mount of a caller-supplied host path.

Operator notes:

- **Hostile tenants:** add `--runtime=runsc` (gVisor, [doc](https://gvisor.dev/docs/user_guide/quick_start/docker/)) or use a microVM vendor. gVisor was not installed here, so it is untested with these harnesses.
- **Docker access is root on the host.** Docker warns about web servers that create containers ([doc](https://docs.docker.com/engine/security/#docker-daemon-attack-surface)). Prefer rootless Docker or `userns-remap`, on a dedicated machine. Never let request data set image, mounts or flags.
- **Network pool:** Docker's built-in address pools allow about 31 networks. Set smaller `default-address-pools` ([doc](https://docs.docker.com/engine/network/#automatic-subnet-allocation)) or session creation will start to fail.
- **Disk is not capped.** `--storage-opt size` needs xfs with `pquota` on overlay2 and does not cover volumes. Monitor and reap.
- **Put the harness binary in the image.** Bind-mounted on Docker Desktop, the first message took 17 to 19 s. From a Docker volume it took 2 to 3.5 s [ran].
- **CA certificates:** `node:22-slim` has none; see `codex.md`.

**Streaming test [ran]:** a hardened container, Engine API exec, one connection held 375 s. An 8 MiB line with non-ASCII text arrived whole, 288 round trips completed, the stream worked after 75 s idle, and closing stdin gave the child's own exit code. Median 17 ms, worst 1.2 s, on a busy Docker Desktop. That is not a benchmark.

## 6. Threat model

**Assume:** the model will at some point run whatever an attacker wrote in a repo, web page or MCP result. Permission prompts and model refusals reduce this but are not a boundary.

**Protect:** other tenants' files, transcripts and keys; the server's own secrets; the host and internal network; the bill.

### Local-process driver

The harness runs as the server's user. A shell command can read the server's environment through `/proc`, its database credentials, every workspace, and every tenant's transcripts, and can reach the internal network and cloud metadata. A path check or a harness permission mode does not change that.

Ship it so that:

- It reports `isolation: 'none'`. In multi-tenant mode the server refuses to start with it. An override needs a loud name such as `dangerouslyAllowUnsandboxedTenants`.
- The server binds to `127.0.0.1` when it is in use.
- The child environment is built from an allowlist, never copied from `process.env`.

### Threats and defaults

| Threat | Default |
| --- | --- |
| Tenant reads tenant | One sandbox, volume, `HOME`, `CLAUDE_CONFIG_DIR` and `CODEX_HOME` per session. Look sessions up by `(tenant, id)` in one function. |
| Repo config runs code | `settingSources: []` for Claude: project hooks and `.mcp.json` otherwise run with no trust prompt ([doc](https://code.claude.com/docs/en/agent-sdk/secure-deployment)). Even without this, hostile code stays in the sandbox. |
| Prompt injection sends data out | Egress is the gateway only. Callers add hosts explicitly. Any allowed host is a way out, including package registries and Git hosts. |
| Stdio MCP server from a caller | It is arbitrary code. Run it only inside the sandbox. Refuse it with the local driver in multi-tenant mode. |
| Path traversal | Do file operations as the sandbox user inside the sandbox, so `..` and symlinks resolve there and not on the host. In the local driver, resolve with `realpath` and check containment; a race remains, because the agent can swap a symlink after the check. |
| Untrusted output | Treat harness output, file names and tool results as hostile text. Escape them in any UI. |
| Raw protocol access | Do not proxy harness JSON-RPC to clients. Codex's `fs/*` and `process/*` methods bypass its sandbox (see `codex.md`). |

### SSRF through base URLs and MCP URLs

The gateway sits on a trusted network and fetches caller-supplied URLs, so this is where it matters.

- HTTPS only, no credentials in the URL, port 443 unless allowed by the operator.
- Block private, loopback, link-local, carrier-grade NAT, multicast and reserved ranges, IPv4 and IPv6.
- Check **the address actually connected to**, at connect time. Checking first and connecting later allows DNS rebinding ([OWASP](https://cheatsheetseries.owasp.org/cheatsheets/Server_Side_Request_Forgery_Prevention_Cheat_Sheet.html)).
- Do not follow redirects. The same rules cover URLs found during MCP OAuth discovery ([MCP](https://modelcontextprotocol.io/specification/latest/basic/security_best_practices)).
- Operators can allow named internal hosts, for example a private model server. Callers cannot.
- Run the gateway where it cannot reach the metadata service or database, as a second wall. The MCP guide suggests an existing egress proxy such as Smokescreen over hand-written checks.

A Node trap [ran]: a custom `lookup` function on `http.get` blocked `localhost`, but Node never calls it for literal addresses. `http://127.0.0.1`, `http://2130706433` and `http://[::ffff:127.0.0.1]` all got through. Check literal hosts as well. `net.BlockList` matched IPv4-mapped IPv6 addresses correctly.

### Resource limits to ship

Starting values, all configurable. They are judgement, not measurements, except where section 5 says otherwise.

| Limit | Default |
| --- | --- |
| Live sandboxes per tenant / per server | 5 / 50 |
| Idle time before the sandbox is stopped | 10 min |
| Longest turn / longest sandbox life | 30 min / 8 h |
| CPU, memory, processes | 2, 2 GiB, 512 |
| One protocol line from the harness | 16 MiB, then kill the process |
| Stored tool output per call | 1 MiB, then truncate |
| Request body / file upload | 1 MiB / 50 MiB |
| Slow event reader | Bounded buffer, then disconnect; the client resumes from its last event id |

Also set the harness's own turn limit; Anthropic says sessions have no timeout and recommends `maxTurns` ([doc](https://code.claude.com/docs/en/agent-sdk/hosting)). On startup, remove sandboxes whose label has no live session.

### What to tell users

- The local driver gives no isolation. Use it only for yourself, on code you trust.
- Docker shares the host kernel. It suits teams who trust each other, not the public.
- Anything in the sandbox can be read by the agent and sent to any host you allow.
- Approvals are a product feature, not a security boundary.
- The operator of a managed server can see callers' keys. Encrypt them at rest, never return them, and support rotation.

## 7. Not verified

- Any hosted vendor, live. Stream behaviour over many minutes there comes from types and docs only.
- Cold starts for E2B, Modal, Vercel and AgentCore. The longest Azure Sandbox life.
- AgentCore: whether the TypeScript `bedrock-agentcore` 0.6.0 package has a WebSocket helper; any key-injection feature for model calls.
- gVisor, rootless Docker, `userns-remap`, Linux hosts outside Docker Desktop, and x86-64.
- Claude or Codex on Bedrock through a signing gateway.
- The Antigravity relay.
- The gateway used in tests was about 15 lines and checked token, path and key swap only.

## Sources

- **E2B:** [secrets](https://docs.e2b.dev/secrets.md), [injection](https://docs.e2b.dev/secrets/inject.md), [workload identity](https://docs.e2b.dev/iam/workload-identity.md), [billing](https://docs.e2b.dev/billing.md)
- **Modal:** [isolation](https://modal.com/docs/guide/sandbox-security-and-isolation.md), [lifecycle](https://modal.com/docs/guide/sandbox-lifecycle.md), [snapshots](https://modal.com/docs/guide/sandbox-snapshots.md), [secret injection](https://modal.com/docs/examples/sandbox_secret_injection.md), [pricing](https://modal.com/pricing)
- **Daytona:** [sandboxes](https://www.daytona.io/docs/en/sandboxes.md), [secrets](https://www.daytona.io/docs/en/secrets.md), [network limits](https://www.daytona.io/docs/en/network-limits.md), [pricing](https://www.daytona.io/pricing)
- **Vercel:** [firewall](https://vercel.com/docs/sandbox/concepts/firewall), [credentials](https://vercel.com/docs/sandbox/concepts/credentials), [pricing](https://vercel.com/docs/sandbox/pricing)
- **Cloudflare:** [execute commands](https://developers.cloudflare.com/containers/guides/execute-commands/), [architecture](https://developers.cloudflare.com/containers/platform-details/architecture/), [outbound traffic](https://developers.cloudflare.com/containers/configuration/outbound-traffic/), [pricing](https://developers.cloudflare.com/containers/pricing/), [coding agents](https://developers.cloudflare.com/sandbox/coding-agents/)
- **AWS:** [limits](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/bedrock-agentcore-limits.html), [commands](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-execute-command.html), [shell](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-get-started-command-shell.html), [service contract](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-service-contract.html), [lifecycle](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/runtime-lifecycle-settings.html), [VPC](https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/agentcore-vpc.html), [pricing](https://aws.amazon.com/bedrock/agentcore/pricing/)
- **Azure:** [sandboxes](https://learn.microsoft.com/azure/container-apps/sandboxes-overview), [egress](https://sandboxes.azure.com/docs/sandboxes/sandbox/egress), [hosted agents](https://learn.microsoft.com/azure/foundry/agents/concepts/hosted-agents), [dynamic sessions](https://learn.microsoft.com/azure/container-apps/session-pool)
- **Harnesses:** [Claude env vars](https://code.claude.com/docs/en/env-vars), [Claude nested sandboxes](https://code.claude.com/docs/en/sandbox-environments), [Codex approvals and security](https://learn.chatgpt.com/docs/agent-approvals-security), [Codex config](https://learn.chatgpt.com/docs/config-file/config-advanced)
- **Docker:** [seccomp](https://docs.docker.com/engine/security/seccomp/), [resource limits](https://docs.docker.com/engine/containers/resource_constraints/), [userns-remap](https://docs.docker.com/engine/security/userns-remap/)
