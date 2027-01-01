import { Answers, type HarnessSession, SessionLost } from "@levanify/harness-core";
import { z } from "zod";
import { RpcPeer } from "../json-rpc.ts";
import { harnesses } from "../registry.ts";
import { of, serverAsks } from "./protocol.ts";
import { openTunnel } from "./tunnel.ts";

/** Runs inside the sandbox: one harness session, driven over stdin and stdout. */
const peer = new RpcPeer(process.stdin, process.stdout);
const tunnel = await openTunnel(peer, process.stdout);
const inside = (url: string) => tunnel.origin + new URL(url).pathname;
let session: HarnessSession | undefined;

peer.onNotification = (method, params) => tunnel.receive(method, params);
peer.onRequest = async (method, params) => {
  const asked = serverAsks(method, params);
  if (asked?.type === "start") {
    const { harness, options } = asked.value;
    const { access, mcpServers } = options;
    try {
      session = await harnesses[harness].create({ isolated: true }).start({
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
  switch (asked?.type) {
    case "run":
      return session.run(asked.value.prompt, {
        start: (item) => peer.notify("item.started", { item }),
        delta: (itemId, delta) => peer.notify("item.delta", { itemId, delta }),
        complete: (item, status) => peer.notify("item.completed", { item, status }),
        notice: (message) => peer.notify("notice", { message }),
        approve: (call, reason) => peer.call("approve", { call, reason }, z.boolean()),
        question: (questions) => peer.call("question", { questions }, of(Answers)),
      });
    case "interrupt":
      return session.interrupt();
    case "close":
      return session.close();
    case undefined:
      throw new Error(`Unsupported: ${method}`);
  }
};

// The server is gone, or is done with us.
await peer.closed;
await session?.close().catch(() => {});
process.exit(0);
