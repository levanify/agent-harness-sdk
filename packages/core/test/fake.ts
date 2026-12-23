import {
  type Credential,
  Engine,
  type Harness,
  type HarnessEvent,
  type HarnessId,
  type Limits,
  memoryStore,
  SessionLost,
  type SessionOptions,
  type TurnContext,
  type TurnOutcome,
} from "../src/index.ts";

export const completed: TurnOutcome = { result: { status: "completed" }, usage: null };
type Script = (prompt: string, turn: TurnContext, stopped: Promise<void>) => Promise<TurnOutcome>;

/** A harness whose turns are whatever the test says. */
export function fakeHarness(id: HarnessId, script: Script) {
  const log = {
    prompts: [] as string[],
    images: [] as string[][],
    starts: [] as SessionOptions[],
    closed: 0,
  };
  const sessions = new Set<string>();
  const harness: Harness = {
    id,
    accepts: ["anthropic", "openai", "gemini"],
    async start(options) {
      log.starts.push(options);
      if (options.resume && !sessions.has(options.resume)) throw new SessionLost();
      const session = options.resume ?? `${id}-${sessions.size + 1}`;
      sessions.add(session);
      let stop = () => {};
      return {
        id: session,
        run(prompt, turn) {
          log.prompts.push(prompt.text);
          log.images.push(prompt.images.map(({ data }) => data));
          const stopped = new Promise<void>((resolve) => {
            stop = resolve;
          });
          return script(prompt.text, turn, stopped);
        },
        interrupt: async () => stop(),
        close: async () => {
          log.closed++;
        },
      };
    },
  };
  return { harness, log, sessions };
}

export function engineWith(
  harnesses: Harness[],
  limits: Partial<Limits> = {},
  store = memoryStore(),
) {
  const keys: Partial<Record<HarnessId, Credential>> = {
    claude: { type: "anthropic", apiKey: "a" },
    codex: { type: "openai", apiKey: "b" },
  };
  const granted = { open: 0 };
  const make = () =>
    new Engine({
      harnesses,
      store,
      limits,
      gateway: {
        async grant() {
          granted.open++;
          return {
            access: { type: "login" },
            mcpServers: [],
            revoke: () => {
              granted.open--;
            },
          };
        },
      },
      folders: { open: async () => ({ workspace: "/w", home: "/h" }), remove: async () => {} },
      credential: async (harness) => keys[harness],
    });
  return { engine: make(), make, store, keys, granted };
}

export async function until(
  engine: Engine,
  id: string,
  type: HarnessEvent["type"],
  after = 0,
): Promise<HarnessEvent[]> {
  const events: HarnessEvent[] = [];
  for await (const event of engine.events(id, after)) {
    events.push(event);
    if (event.type === type) break;
  }
  return events;
}

export const say = (turn: TurnContext, text: string) => {
  const id = crypto.randomUUID();
  turn.start({ type: "message", id, role: "assistant", text: "" });
  turn.delta(id, text);
  turn.complete({ type: "message", id, role: "assistant", text }, "completed");
};
