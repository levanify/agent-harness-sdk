import type { HarnessClient, NewKey, SavedConnection, SavedKey } from "@levanify/harness-client";
import { useCallback, useEffect, useRef, useState } from "react";

const providers: Record<NewKey["type"], string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google Gemini",
  bedrock: "Amazon Bedrock (Claude)",
};
const presets = [
  { name: "office", label: "Office", url: "http://localhost:4100/mcp" },
  { name: "sites", label: "Sites", url: "http://localhost:8787/mcp" },
  { name: "memory", label: "Memory", url: "http://localhost:4400/mcp" },
];

export function Settings({ client, onClose }: { client: HarnessClient; onClose(): void }) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [keys, setKeys] = useState<SavedKey[]>([]);
  const [connections, setConnections] = useState<SavedConnection[]>([]);
  const [type, setType] = useState<NewKey["type"]>("anthropic");
  const [connection, setConnection] = useState({ name: "", url: "" });
  const [problem, setProblem] = useState<string>();

  const load = useCallback(async () => {
    setKeys(await client.keys());
    setConnections(await client.connections());
  }, [client]);
  const change = useCallback(
    async (work: () => Promise<unknown>) => {
      setProblem(undefined);
      try {
        await work();
        await load();
        return true;
      } catch (error) {
        setProblem((error as Error).message);
        return false;
      }
    },
    [load],
  );
  useEffect(() => {
    dialog.current?.showModal();
    void change(async () => {});
  }, [change]);

  return (
    <dialog ref={dialog} onClose={onClose} aria-labelledby="settings-title">
      <header>
        <h2 id="settings-title">Keys and connections</h2>
        <button type="button" className="plain" onClick={() => dialog.current?.close()}>
          Close
        </button>
      </header>
      {problem && (
        <p className="problem" role="alert">
          {problem}
        </p>
      )}

      <section>
        <h3>Model keys</h3>
        <p>Stored encrypted on the server. No harness, tool or page ever sees them again.</p>
        <ul>
          {keys.map((key) => (
            <li key={key.type}>
              <span>
                {providers[key.type]} ending in {key.hint}
              </span>
              <button type="button" onClick={() => change(() => client.removeKey(key.type))}>
                Remove
              </button>
            </li>
          ))}
        </ul>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const data = new FormData(form);
            const apiKey = String(data.get("key"));
            const region = String(data.get("region"));
            void change(() =>
              client.putKey(type === "bedrock" ? { type, apiKey, region } : { type, apiKey }),
            ).then((saved) => saved && form.reset());
          }}
        >
          <select
            aria-label="Provider"
            value={type}
            onChange={({ target }) => setType(target.value as NewKey["type"])}
          >
            {Object.entries(providers).map(([id, label]) => (
              <option key={id} value={id}>
                {label}
              </option>
            ))}
          </select>
          {type === "bedrock" && (
            <input name="region" aria-label="AWS region" defaultValue="us-east-1" required />
          )}
          <input
            name="key"
            type="password"
            autoComplete="off"
            aria-label="API key"
            placeholder="API key"
            required
          />
          <button type="submit">Save key</button>
        </form>
      </section>

      <section>
        <h3>Connections</h3>
        <p>MCP servers every harness can use: your documents, sites and memory stay the same.</p>
        <ul>
          {connections.map(({ name, url, trusted }) => (
            <li key={name}>
              <span>
                {name} <small>{url}</small>
                {trusted && <small>Runs without asking</small>}
              </span>
              <button type="button" onClick={() => change(() => client.removeConnection(name))}>
                Remove
              </button>
            </li>
          ))}
        </ul>
        <p className="presets">
          Fill in for{" "}
          {presets.map(({ name, label, url }) => (
            <button key={name} type="button" onClick={() => setConnection({ name, url })}>
              {label}
            </button>
          ))}
        </p>
        <form
          onSubmit={(event) => {
            event.preventDefault();
            const form = event.currentTarget;
            const data = new FormData(form);
            const token = String(data.get("token")).trim();
            void change(() =>
              client.putConnection(connection.name, {
                url: connection.url,
                ...(token && { headers: { Authorization: `Bearer ${token}` } }),
                trusted: data.get("trusted") === "on",
              }),
            ).then((saved) => {
              if (!saved) return;
              form.reset();
              setConnection({ name: "", url: "" });
            });
          }}
        >
          <input
            aria-label="Name"
            placeholder="Name"
            required
            value={connection.name}
            onChange={({ target }) => setConnection({ ...connection, name: target.value })}
          />
          <input
            aria-label="Address"
            placeholder="https://example.com/mcp"
            type="url"
            required
            value={connection.url}
            onChange={({ target }) => setConnection({ ...connection, url: target.value })}
          />
          <input
            name="token"
            type="password"
            autoComplete="off"
            aria-label="Token"
            placeholder="Token, if it needs one"
          />
          <label>
            <input name="trusted" type="checkbox" /> Run its tools without asking
          </label>
          <button type="submit">Save connection</button>
        </form>
      </section>
    </dialog>
  );
}
