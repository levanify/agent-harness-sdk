import { expect, it } from "vitest";
import { completed, fakeHarness } from "../../core/test/fake.ts";
import { cookieOf, folder, follow, key, model, ORIGIN, restart, server, start } from "./support.ts";

it("tells whoever is cut off by the end of the server that it may have been saved", async () => {
  const { harness } = fakeHarness("claude", async () => completed);
  let ends = () => {};
  const ending = new Promise<void>((done) => {
    ends = done;
  });
  const stubborn: typeof harness = {
    ...harness,
    start: async (options, signal) => ({
      ...(await harness.start(options, signal)),
      close: () => {
        ends();
        return new Promise(() => {});
      },
    }),
  };
  await restart({ harnesses: [stubborn] });
  const ann = server.as("ann");
  await ann.putKey(key);
  const { id } = await ann.createConversation();
  await ann.send(id, { model, text: "hi" });
  await follow(ann, id, "turn.ended");

  const { port, close } = await server.listen(0);
  // It waits for the program first, for longer than the server waits for its last answers.
  const deleting = fetch(`http://127.0.0.1:${port}/v1/conversations/${id}`, {
    method: "DELETE",
    headers: { cookie: cookieOf("ann"), origin: ORIGIN },
  });
  await ending;
  const closing = close();
  const answer = await deleting;
  expect(answer.status).toBe(503);
  expect(await answer.json()).toEqual({
    error: { code: "stopped", message: expect.stringContaining("may have been saved") },
  });
  await closing;
}, 30_000);

it("gives a client that connects again after a restart each event once and in order", async () => {
  const ann = server.as("ann");
  await ann.putKey(key);
  const { id } = await ann.createConversation();
  await ann.send(id, { model, text: "one" });
  const before = await follow(ann, id, "turn.ended");
  const last = before.flatMap((event) => ("seq" in event ? [event.seq] : [])).at(-1) ?? 0;
  await server.stop();
  const later = await start(folder);
  try {
    const again = later.as("ann");
    await again.send(id, { model, text: "two" });
    const after = await follow(again, id, "turn.ended", last);
    const all = [...before, ...after].flatMap((event) => ("seq" in event ? [event.seq] : []));
    expect(all).toEqual(all.map((_, index) => index + 1));
    expect(after.length).toBeGreaterThan(2);
  } finally {
    await later.stop();
  }
});
