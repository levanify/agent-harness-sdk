import {
  type HarnessId,
  type HarnessSession,
  SessionLost,
  type SessionOptions,
} from "@levanify/harness-core";
import { antigravityHarness } from "../antigravity.ts";
import { claudeHarness } from "../claude.ts";
import { codexHarness } from "../codex.ts";
import { RpcPeer } from "../json-rpc.ts";
import { openTunnel } from "./tunnel.ts";

/** Runs inside the sandbox: one harness session, driven over stdin and stdout. */
const harnesses = {
  claude: claudeHarness(),
  codex: codexHarness({ isolated: true }),
  antigravity: antigravityHarness({
    isolated: true,
    ...(process.env.ANTIGRAVITY_BINARY && { binary: process.env.ANTIGRAVITY_BINARY }),
  }),
};

const peer = new RpcPeer(process.stdin, process.stdout);
const tunnel = await openTunnel(peer, process.stdout);
const inside = (url: string) => tunnel.origin + new URL(url).pathname;
let session: HarnessSession | undefined;

peer.onNotification = (method, params) => {
  if (method.startsWith("http.")) tunnel.receive(method, params);
};
peer.onRequest = async (method, params) => {
  if (method === "start") {
    const { harness, options } = params as { harness: HarnessId; options: SessionOptions };
    const { access, mcpServers } = options;
    try {
      session = await harnesses[harness].start({
        ...options,
        access: access.type === "api" ? { ...access, baseUrl: inside(access.baseUrl) } : access,
        mcpServers: mcpServers.map(({ name, url }) => ({ name, url: inside(url) })),
      });
      return { id: session.id };
    } catch (error) {
      if (error instanceof SessionLost) return { lost: true };
      throw error;
    }
  }
  if (!session) throw new Error("There is no session.");
  switch (method) {
    case "run":
      return session.run(params.prompt, {
        start: (item) => peer.notify("item.started", { item }),
        delta: (itemId, delta) => peer.notify("item.delta", { itemId, delta }),
        complete: (item, status) => peer.notify("item.completed", { item, status }),
        notice: (message) => peer.notify("notice", { message }),
        ask: (request) => peer.call("ask", { request }),
      });
    case "interrupt":
      return session.interrupt();
    case "close":
      return session.close();
    default:
      throw new Error(`Unsupported: ${method}`);
  }
};

// The server is gone, or is done with us.
await peer.closed;
await session?.close().catch(() => {});
process.exit(0);
