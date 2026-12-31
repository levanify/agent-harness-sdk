import { mkdtemp, rm } from "node:fs/promises";
import { createServer as listen } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { readPeople } from "@agent-access/client";
import { createHarnessServer, projectOf } from "@levanify/harness-server";
import { type Browser, chromium, type Page } from "playwright";
import { createServer, type ViteDevServer } from "vite";
import { afterAll, beforeAll, expect, it } from "vitest";
import { completed, fakeHarness, say } from "../../../packages/core/test/fake.ts";
import { pictures } from "../../../packages/harnesses/test/setup.ts";

/** `pnpm chat` in a real browser, in front of the real server. Only the model is scripted. */

const OWNER_KEY = "the-owner-key-of-this-test";
let folder: string;
let origin: string;
let server: Awaited<ReturnType<typeof createHarnessServer>>;
let vite: ViteDevServer;
let browser: Browser;
let page: Page;
const seen: string[][] = [];

/** Below those that the system gives to whoever asks for any, so no other test gets it before Vite does. */
const freePort = () =>
  new Promise<number>((done) => {
    const port = 20_000 + Math.floor(Math.random() * 10_000);
    const probe = listen().once("error", () => done(freePort()));
    probe.listen(port, "127.0.0.1", () => probe.close(() => done(port)));
  });

beforeAll(async () => {
  folder = await mkdtemp(join(tmpdir(), "harness-chat-"));
  origin = `http://127.0.0.1:${await freePort()}`;
  const { harness, log } = fakeHarness("claude", async (prompt, turn, stopped) => {
    seen.push(log.images.at(-1) ?? []);
    const text = prompt.split("\n").at(-1) ?? "";
    if (text === "wait") {
      await stopped;
      return { result: { status: "interrupted" }, usage: null };
    }
    if (text.startsWith("add ")) {
      const input = { a: Number(text.slice(4)) };
      const allowed = await turn.approve({ kind: "mcp", server: "office", name: "add", input });
      say(turn, allowed ? `added ${input.a}` : `did not add ${input.a}`);
    } else say(turn, `**You** said ${text}`);
    return completed;
  });
  server = await createHarnessServer({
    ...{ people: readPeople({ OWNER_KEY }, projectOf(origin)), origin, dataDir: folder },
    ...{ masterKey: "m".repeat(32), harnesses: [harness] },
    sharedKeys: [{ type: "anthropic", apiKey: "not-a-real-key" }],
  });
  const { port } = await server.listen(0);
  // The settings of the chat, as `.env` gives them.
  process.env.HARNESS_URL = `http://127.0.0.1:${port}`;
  process.env.ORIGIN = origin;
  vite = await createServer({ root: fileURLToPath(new URL("..", import.meta.url)) });
  await vite.listen();
  const { CHROMIUM } = process.env;
  browser = await chromium.launch(CHROMIUM ? { executablePath: CHROMIUM } : { channel: "chrome" });
  page = await browser.newPage();
  page.setDefaultTimeout(10_000);
  await page.goto(origin);
  await page.getByRole("link", { name: "Sign in" }).click();
  await page.getByLabel("Owner key").fill(OWNER_KEY);
  await page.getByRole("button", { name: "Sign in" }).click();
  await page.getByLabel("Message").waitFor();
});
afterAll(async () => {
  await browser?.close();
  await vite?.close();
  await server?.close();
  await rm(folder, { recursive: true, force: true });
});

const start = () => page.getByRole("button", { name: "New conversation" }).click();
async function send(text: string) {
  await page.getByLabel("Message").fill(text);
  await page.getByRole("button", { name: "Send" }).click();
}
const shows = (text: string) => page.getByRole("main").getByText(text, { exact: true }).waitFor();
/** The approval that is asked for `add <n>`. */
const asked = (n: number) => page.getByRole("group").filter({ hasText: `"a": ${n}` });

it("shows a conversation as it happens, and again after a reload", async () => {
  await start();
  await send("hello");
  await shows("You said hello");
  await page.reload();
  await shows("You said hello");
  await send("more");
  await shows("You said more");
  expect(await page.getByRole("main").getByText("You said").allTextContents()).toEqual([
    "You said hello",
    "You said more",
  ]);
});

it("names a new conversation, however quickly it is answered", async () => {
  for (const n of [1, 2, 3, 4, 5, 6, 7, 8]) {
    await start();
    await send(`quick ${n}`);
    await page.getByRole("heading", { name: `quick ${n}` }).waitFor();
    await page
      .getByRole("navigation")
      .getByRole("link", { name: `quick ${n}` })
      .waitFor();
  }
});

it("shows one conversation at a time", async () => {
  await start();
  await send("in the second");
  await shows("You said in the second");
  const side = page.getByRole("navigation", { name: "Conversations" });
  await side.getByRole("link", { name: "hello" }).click();
  await shows("You said hello");
  expect(await page.getByText("You said in the second").count()).toBe(0);
});

it("runs a tool only once the user allows it, and asks again unless told not to", async () => {
  await start();
  await send("add 1");
  await asked(1).getByRole("button", { name: "Decline" }).click();
  await shows("did not add 1");
  await send("add 2");
  await asked(2).getByRole("button", { name: "Allow", exact: true }).click();
  await shows("added 2");
  await send("add 3");
  await asked(3).getByRole("button", { name: "Allow in this conversation" }).click();
  await shows("added 3");
  await send("add 4");
  await shows("added 4");
  // Whoever changes the setting is asked again.
  await page.getByRole("main").getByLabel("Tools").selectOption("Run without asking");
  await page.getByRole("main").getByLabel("Tools").selectOption("Ask me first");
  await send("add 5");
  await asked(5).getByRole("button", { name: "Decline" }).click();
  await shows("did not add 5");
});

it("stops a turn", async () => {
  await start();
  await send("wait");
  await page.getByRole("button", { name: "Stop" }).click();
  await shows("Stopped.");
  await page.getByRole("button", { name: "Send" }).waitFor();
});

it("sends an image in a size that every model takes, and shows it", async () => {
  await start();
  const wide = await page.evaluate(async () => {
    const canvas = new OffscreenCanvas(3000, 600);
    const context = canvas.getContext("2d");
    if (context) context.fillStyle = "rgb(0, 160, 0)";
    context?.fillRect(0, 0, 3000, 600);
    const blob = await canvas.convertToBlob({ type: "image/webp" });
    return Array.from(new Uint8Array(await blob.arrayBuffer()));
  });
  const small = Buffer.from(pictures.red.data, "base64");
  await page.getByLabel("Add image").setInputFiles([
    { name: "red.png", mimeType: "image/png", buffer: small },
    { name: "wide.webp", mimeType: "image/webp", buffer: Buffer.from(wide) },
  ]);
  await page.getByRole("img", { name: "Attached 2" }).waitFor();
  await send("look");
  await shows("You said look");
  const sent = page.getByRole("img", { name: "Sent with this message" });
  await sent.nth(1).waitFor();
  const sizes = await sent.evaluateAll((images) =>
    images.map((image) => {
      const { naturalWidth, naturalHeight } = image as HTMLImageElement;
      return [naturalWidth, naturalHeight];
    }),
  );
  expect(sizes).toEqual([
    [64, 64],
    [2000, 400],
  ]);
  // The harness got the same two, and both are PNG.
  expect(seen.at(-1)?.map((data) => data.slice(0, 11))).toEqual(["iVBORw0KGgo", "iVBORw0KGgo"]);
});

it("says so when a file is not an image", async () => {
  await start();
  await page
    .getByLabel("Add image")
    .setInputFiles([{ name: "a.png", mimeType: "image/png", buffer: Buffer.from("no picture") }]);
  await page.getByRole("alert").getByText("This file is not an image that can be read.").waitFor();
});

it("says so when a conversation is gone", async () => {
  await start();
  await send("soon gone");
  await shows("You said soon gone");
  page.once("dialog", (dialog) => dialog.accept());
  const gone = page.url();
  await page.getByRole("button", { name: "Delete" }).click();
  await page.getByRole("heading", { name: "One conversation, three harnesses." }).waitFor();
  await page.goto(gone);
  await page.getByRole("alert").getByText("There is no such conversation.").waitFor();
});
