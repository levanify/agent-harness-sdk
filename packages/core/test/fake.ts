import {
  type Credential,
  Engine,
  type EngineOptions,
  type Folders,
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

/** Whoever owns the conversations of a test. */
export const me = { owner: "me", person: "me", organization: null };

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

/** An engine over these harnesses. `options` replaces any other part of it. */
export function engineWith(
  harnesses: Harness[],
  limits: Partial<Limits> = {},
  options: Partial<EngineOptions> = {},
) {
  const store = options.store ?? memoryStore();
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
      folders: foldersThat(async () => {}),
      credential: async (harness) => keys[harness],
      ...options,
    });
  return { engine: make(), make, store, keys, granted };
}

/** Folders that only do something when they are removed. */
export const foldersThat = (remove: Folders["remove"]): Folders => ({
  open: async () => ({ workspace: "/w", home: "/h" }),
  remove,
});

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

/** The log as it stands. */
export async function logOf(engine: Engine, id: string): Promise<HarnessEvent[]> {
  const stop = AbortSignal.timeout(20);
  const events: HarnessEvent[] = [];
  for await (const event of engine.events(id, 0, stop)) events.push(event);
  return events;
}

/** Says back the last line of the prompt. */
export const echo = () =>
  fakeHarness("claude", async (prompt, turn) => {
    say(turn, `echo ${prompt.split("\n").at(-1)}`);
    return completed;
  });

/** For checks with random input: a few cases each time, and many at night with `RANDOM_RUNS=50`. */
export const cases = (few: number) => ({ numRuns: few * Number(process.env.RANDOM_RUNS ?? 1) });
