import { AccessError, type Billing } from "@agent-access/client";
import type { TurnOutcome } from "@levanify/harness-client";
import { describe, expect, it, vi } from "vitest";
import { completed, fakeHarness, say } from "../../core/test/fake.ts";
import type { ServerOptions } from "../src/index.ts";
import { cookies, follow, key, model, people, restart, server } from "./support.ts";

describe("credits", () => {
  const prices = {
    turn: 5,
    models: { [model]: { input: 10, cached: 1, output: 100 } },
  };
  const shared = [{ type: "anthropic", apiKey: "shared" }] as const;
  const usage = { inputTokens: 100_000, cachedInputTokens: 50_000, outputTokens: 1_000 };

  /** A server where Agent Access runs credits, and what it was told. */
  async function selling(outcome: () => TurnOutcome, options: Partial<ServerOptions> = {}) {
    const told: unknown[] = [];
    let left = 6;
    const credits: Billing = {
      async reserve({ credits, what, organization, person }) {
        if (left < credits) throw new AccessError("no_credits", "Your credits are used up.");
        left -= credits;
        told.push({ credits, what, organization, person });
        return { id: "r", available: left };
      },
      async settle({ credits }) {
        told.push(credits);
        return { available: left };
      },
    };
    const acme = people.organization("Acme");
    const mia = people.person("mia", acme);
    cookies.set("mia", mia.cookie);
    const { harness } = fakeHarness("claude", async (_, turn) => {
      if (outcome().result.status !== "failed") say(turn, "hello");
      return outcome();
    });
    await restart({
      ...{ people: { ...people, credits }, prices, sharedKeys: shared, harnesses: [harness] },
      ...options,
    });
    const turn = async (organization: string | null = acme) => {
      const client = server.as("mia");
      const { id } = await client.createConversation({ organization });
      await client.send(id, { model, text: "hi" });
      await follow(client, id, "turn.ended");
      await vi.waitFor(() => expect(told.length % 2).toBe(0));
    };
    return { told, turn, acme, mia };
  }

  it("holds what a turn may cost, takes what it came to, and refuses when there is too little", async () => {
    const { told, turn, acme, mia } = await selling(() => ({ ...completed, usage }));
    await turn();
    const what = "Claude Opus 5.6";
    expect(told).toEqual([{ credits: 5, what, organization: acme, person: mia.id }, 0.65]);
    await expect(turn()).rejects.toMatchObject({
      status: 402,
      message: "Your credits are used up.",
    });
    await expect(turn(null)).rejects.toMatchObject({ code: "no_credits" });
    // A key of their own is between them and its provider.
    await server.as("mia").putKey(key);
    await turn();
    expect(told).toHaveLength(2);
  });

  it("takes what was held when nobody knows what a turn used, and nothing when no model ran", async () => {
    let outcome: TurnOutcome = completed;
    const first = await selling(() => outcome);
    await first.turn();
    expect(first.told.at(-1)).toBe(5);
    outcome = { result: { status: "failed", code: "auth", message: "No." }, usage: null };
    const second = await selling(() => outcome);
    await second.turn();
    expect(second.told.at(-1)).toBe(0);
  });

  it("gives back what was held when the server closes before the turn has begun", async () => {
    const { acme } = await selling(() => completed);
    let answer = () => {};
    const held = new Promise<void>((done) => {
      answer = done;
    });
    const settled: number[] = [];
    let isAsked = false;
    const credits: Billing = {
      async reserve() {
        isAsked = true;
        await held;
        return { id: "r", available: 1 };
      },
      async settle({ credits }) {
        settled.push(credits);
        return { available: 6 };
      },
    };
    await restart({ people: { ...people, credits }, prices, sharedKeys: shared });
    const client = server.as("mia");
    const { id } = await client.createConversation({ organization: acme });
    const sent = client.send(id, { model, text: "hi" }).catch((error: unknown) => error);
    await vi.waitFor(() => expect(isAsked).toBe(true));
    const closing = server.engine.close();
    answer();
    await closing;
    expect(await sent).toBeInstanceOf(Error);
    await vi.waitFor(() => expect(settled).toEqual([0]));
  });

  it("offers a model without a price only to those who have a key for it", async () => {
    const { turn } = await selling(() => completed, { prices: { turn: 5, models: {} } });
    await expect(turn()).rejects.toMatchObject({ code: "missing_credential" });
  });
});
