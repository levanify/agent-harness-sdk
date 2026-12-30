import type { HarnessClient } from "@levanify/harness-client";
import { expect, it } from "vitest";
import { pictures } from "../../harnesses/test/setup.ts";
import { type Client, follow, key, model, ORIGIN, people, server } from "./support.ts";

/** Every method of the client against the real server: a new one does not compile without a proof. */

const office = { url: "https://office.example/mcp", headers: { "x-key": "s3cret" } };
/** A conversation whose turn waits for an answer. */
async function asking(ada: Client) {
  await ada.putKey(key);
  const { id } = await ada.createConversation();
  await ada.send(id, { model, text: "ask" });
  const opened = (await follow(ada, id, "request.opened")).at(-1);
  if (opened?.type !== "request.opened") throw new Error("Expected a request.");
  return { id, request: opened.request.id };
}
const lastOf = async (ada: Client, id: string) => (await follow(ada, id, "turn.ended")).at(-1);

const methods: Record<keyof HarnessClient, (ada: Client) => Promise<void>> = {
  me: async (ada) => expect(await ada.me()).toMatchObject({ person: { name: "ada" } }),
  models: async (ada) =>
    expect(await ada.models()).toMatchObject({ models: [{ harness: "claude" }, {}, {}, {}] }),
  keys: async (ada) => {
    expect(await ada.keys()).toEqual([]);
    await ada.putKey(key);
    expect(await ada.keys()).toEqual([{ type: "anthropic", hint: "1234" }]);
  },
  putKey: async (ada) => {
    await ada.putKey(key);
    await ada.putKey({ type: "anthropic", apiKey: "sk-ant-another-9999" });
    await ada.putKey({ type: "bedrock", apiKey: "bedrock-key-5678", region: "eu-west-1" });
    expect(await ada.keys()).toEqual([
      { type: "anthropic", hint: "9999" },
      { type: "bedrock", hint: "5678", region: "eu-west-1" },
    ]);
  },
  removeKey: async (ada) => {
    await ada.putKey(key);
    await ada.putKey({ type: "openai", apiKey: "sk-openai-5678" });
    await ada.removeKey("anthropic");
    expect(await ada.keys()).toEqual([{ type: "openai", hint: "5678" }]);
    const { id } = await ada.createConversation();
    await ada.removeKey("openai");
    await expect(ada.send(id, { model, text: "hi" })).rejects.toMatchObject({
      code: "missing_credential",
    });
  },
  connections: async (ada) => expect(await ada.connections()).toEqual([]),
  putConnection: async (ada) => {
    await ada.putConnection("office", office);
    await ada.putConnection("office", { url: "https://new.example/mcp", trusted: true });
    expect(await ada.connections()).toEqual([
      { name: "office", url: "https://new.example/mcp", headers: [], trusted: true },
    ]);
  },
  removeConnection: async (ada) => {
    await ada.putConnection("office", office);
    await ada.putConnection("sites", { url: "https://sites.example/mcp" });
    await ada.removeConnection("office");
    expect(await ada.connections()).toMatchObject([{ name: "sites" }]);
  },
  products: async (ada) => {
    people.project("Whiteboard", "https://boards.example/mcp");
    const [product] = await ada.products(`${ORIGIN}/#here`);
    expect(product).toMatchObject({ label: "Whiteboard", allowed: null });
    expect(decodeURIComponent(product?.page ?? "")).toContain(`${ORIGIN}/#here`);
  },
  conversations: async (ada) => {
    const made = [await ada.createConversation(), await ada.createConversation()];
    const all = await ada.conversations();
    expect(all.map(({ id }) => id).sort()).toEqual(made.map(({ id }) => id).sort());
    const [first, second] = all;
    if (!first) throw new Error("Expected a conversation.");
    expect(await ada.conversations(first)).toEqual([second]);
  },
  createConversation: async (ada) => {
    const settings = { title: "T", instructions: "Be brief.", connections: ["a"] };
    const made = await ada.createConversation(settings);
    expect(made).toMatchObject({ ...settings, approval: "ask", tools: "mcp", allowed: [] });
  },
  conversation: async (ada) => {
    const made = await ada.createConversation({ title: "T" });
    expect(await ada.conversation(made.id)).toEqual(made);
  },
  updateConversation: async (ada) => {
    const made = await ada.createConversation({ title: "T", instructions: "Be brief." });
    const changed = await ada.updateConversation(made.id, { title: "U" });
    expect(changed).toEqual({ ...made, title: "U", updatedAt: changed.updatedAt });
    expect(await ada.conversation(made.id)).toEqual(changed);
  },
  deleteConversation: async (ada) => {
    const [gone, kept] = [await ada.createConversation(), await ada.createConversation()];
    await ada.deleteConversation(gone.id);
    expect(await ada.conversations()).toEqual([kept]);
    await expect(ada.conversation(gone.id)).rejects.toMatchObject({ code: "not_found" });
  },
  send: async (ada) => {
    await ada.putKey(key);
    const { id } = await ada.createConversation();
    const { turnId } = await ada.send(id, { model, text: "hi", effort: "low", context: "Monday" });
    expect(await lastOf(ada, id)).toMatchObject({ turnId, result: { status: "completed" } });
    expect(server.log.prompts.at(-1)).toContain("Monday");
  },
  answer: async (ada) => {
    const { id, request } = await asking(ada);
    await ada.answer(id, request, { type: "approval", decision: "deny" });
    await lastOf(ada, id);
    const events = await follow(ada, id, "turn.ended");
    expect(events).toContainEqual(
      expect.objectContaining({ type: "request.resolved", requestId: request, outcome: "denied" }),
    );
    expect(JSON.stringify(events)).toContain('"text":"denied"');
  },
  image: async (ada) => {
    await ada.putKey(key);
    const { id } = await ada.createConversation();
    await ada.send(id, { model, text: "", images: [pictures.blue] });
    const text = JSON.stringify(await follow(ada, id, "turn.ended"));
    const image = /"images":\[{"id":"([^"]+)"/.exec(text)?.[1] ?? "";
    const blob = await ada.image(id, image);
    expect(blob.type).toBe("image/png");
    expect(Buffer.from(await blob.arrayBuffer()).toString("base64")).toBe(pictures.blue.data);
  },
  interrupt: async (ada) => {
    const { id } = await asking(ada);
    await ada.interrupt(id);
    expect(await lastOf(ada, id)).toMatchObject({ result: { status: "interrupted" } });
    // Nothing runs any more, so there is nothing to stop.
    await ada.interrupt(id);
  },
  events: async (ada) => {
    await ada.putKey(key);
    const { id } = await ada.createConversation();
    await ada.send(id, { model, text: "hi" });
    const all = await follow(ada, id, "turn.ended");
    const seqs = all.flatMap((event) => ("seq" in event ? [event.seq] : []));
    expect(seqs).toEqual(seqs.map((_, index) => index + 1));
    expect(await follow(ada, id, "turn.ended", 2)).toMatchObject([{ seq: 3 }, { seq: 4 }]);
  },
};

it.each(Object.entries(methods))("client.%s does what it says", async (_, prove) => {
  await prove(server.as("ada"));
});
