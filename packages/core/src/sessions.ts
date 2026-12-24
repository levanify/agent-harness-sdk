import type { Conversation, Credential, Effort, McpServer } from "./contracts.ts";
import {
  type Folders,
  type Gateway,
  type Grant,
  type Harness,
  type HarnessSession,
  SessionLost,
} from "./ports.ts";

/** What a turn needs its process to have been started with. */
export type Wanted = {
  harness: Harness;
  conversation: Conversation;
  credential: Credential;
  servers: readonly McpServer[];
  model: string;
  effort: Effort | undefined;
  /** Of the credential, instructions and tools. */
  fingerprint: string;
  /** The native session that knows the conversation, if there is one. */
  resume: string | undefined;
};

type Running = {
  /** Everything the process was started with, and the session it has now. */
  setup: string;
  session: HarnessSession;
  grant: Grant;
  /** Set while it waits for the next message. */
  idle?: ReturnType<typeof setTimeout>;
};

type Options = {
  gateway: Gateway;
  folders: Folders;
  limits: { idleSessionMs: number; sessions: number; stopMs: number };
  /** Conversations that have, or are about to have, a turn. */
  busy: ReadonlyMap<string, unknown>;
};

/** The harness processes, at most one for each conversation. */
export class Sessions {
  readonly #running = new Map<string, Running>();
  /** Processes on their way out. They still hold their session, folder and place. */
  readonly #leaving = new Map<string, Promise<void>>();
  readonly #options: Options;

  constructor(options: Options) {
    this.#options = options;
  }

  /** The process this conversation already has, if it fits, or a new one. */
  async open(
    wanted: Wanted,
    stopped: AbortSignal,
  ): Promise<{ session: HarnessSession; resumed: boolean }> {
    const { conversation, harness, servers } = wanted;
    const running = this.#running.get(conversation.id);
    if (running && running.setup === setupOf(wanted, wanted.resume)) {
      clearTimeout(running.idle);
      return { session: running.session, resumed: true };
    }
    const ready = this.close(conversation.id).then(() => this.#makeRoom());
    await Promise.race([ready, rejectsOn(stopped)]);

    const folders = await this.#options.folders.open(conversation.id, harness.id);
    const grant = await this.#options.gateway.grant(wanted.credential, servers);
    const start = (resume: string | undefined) =>
      harness.start({
        ...folders,
        ...(resume && { resume }),
        model: wanted.model,
        ...(wanted.effort && { effort: wanted.effort }),
        instructions: conversation.instructions,
        tools: conversation.tools,
        access: grant.access,
        mcpServers: grant.mcpServers,
      });
    try {
      let resumed = wanted.resume !== undefined;
      const starting = start(wanted.resume).catch((error: unknown) => {
        if (!(error instanceof SessionLost)) throw error;
        resumed = false;
        return start(undefined);
      });
      const session = await Promise.race([starting, rejectsOn(stopped)]).catch((error: unknown) => {
        // Nobody waits for it any more, but it may still come.
        void this.#leave(
          conversation.id,
          starting.then((late) => late.close()),
        );
        throw error;
      });
      this.#running.set(conversation.id, { setup: setupOf(wanted, session.id), session, grant });
      return { session, resumed };
    } catch (error) {
      grant.revoke();
      throw error;
    }
  }

  /** Keeps the process for the next message, for a while. */
  rest(conversationId: string): void {
    const running = this.#running.get(conversationId);
    if (!running) return;
    clearTimeout(running.idle);
    running.idle = setTimeout(
      () => void this.close(conversationId),
      this.#options.limits.idleSessionMs,
    );
  }

  /** Resolves when nothing uses the conversation's session and folder any more. */
  async close(conversationId: string): Promise<void> {
    const running = this.#running.get(conversationId);
    if (running) {
      this.#running.delete(conversationId);
      clearTimeout(running.idle);
      running.grant.revoke();
      void this.#leave(conversationId, running.session.close());
    }
    await this.#leaving.get(conversationId);
  }

  async closeAll(): Promise<void> {
    const all = new Set([...this.#running.keys(), ...this.#leaving.keys()]);
    await Promise.all([...all].map((id) => this.close(id)));
  }

  /** Not for ever: a harness that cannot even end must not block its conversation. */
  #leave(conversationId: string, gone: Promise<void>): Promise<void> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const enough = new Promise<void>((resolve) => {
      timer = setTimeout(resolve, this.#options.limits.stopMs);
    });
    const earlier = this.#leaving.get(conversationId);
    const left = Promise.race([Promise.allSettled([earlier, gone]), enough]).then(() => {
      clearTimeout(timer);
      if (this.#leaving.get(conversationId) === left) this.#leaving.delete(conversationId);
    });
    this.#leaving.set(conversationId, left);
    return left;
  }

  /** Closes waiting processes, so that with one for every running turn we stay within the limit. */
  async #makeRoom(): Promise<void> {
    const { busy, limits } = this.#options;
    const waiting = [...this.#running.keys()].filter((id) => !busy.has(id));
    const leaving = [...this.#leaving.keys()].filter((id) => !busy.has(id));
    const room = Math.max(0, limits.sessions - busy.size);
    if (waiting.length + leaving.length <= room) return;
    const extra = waiting.slice(0, Math.max(0, waiting.length - room));
    await Promise.all([...leaving, ...extra].map((id) => this.close(id)));
  }
}

/** Two turns can share a process when this is the same for both. */
const setupOf = (
  { harness, model, effort, fingerprint, servers }: Wanted,
  sessionId: string | undefined,
) => JSON.stringify([harness.id, sessionId, model, effort, fingerprint, servers]);

function rejectsOn(signal: AbortSignal): Promise<never> {
  return new Promise((_, reject) => {
    const stop = () => reject(signal.reason);
    if (signal.aborted) stop();
    else signal.addEventListener("abort", stop, { once: true });
  });
}
