/** A server of its own for `children.test.ts`, which kills it. It has one conversation, whose turn goes on. */
import { Engine, memoryStore } from "@levanify/harness-core";
import { promisedHarness } from "@levanify/harness-core/effect";
import { makeAgy } from "../src/agy.ts";
import { localFolders } from "../src/index.ts";

const [root = "", program = ""] = process.argv.slice(2);
const folders = localFolders(root);
const engine = new Engine({
  harnesses: [promisedHarness(makeAgy(program))],
  store: memoryStore(),
  folders: { ...folders, open: (_, harness) => folders.open("one", harness) },
  gateway: {
    grant: async () => ({
      access: { type: "api", provider: "gemini", baseUrl: "http://127.0.0.1:1/" },
      mcpServers: [],
      revoke() {},
    }),
  },
  credential: async () => ({ type: "gemini", apiKey: "none" }),
});
const { id } = await engine.createConversation({ owner: "me", person: "me", organization: null });
await engine.send(id, { text: "wait", model: "gemini-4-hydrogen" });
for await (const event of engine.events(id)) if (event.type === "item.delta") console.log("speaks");
