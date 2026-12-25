import type {
  ApiKey,
  HarnessClient,
  Me,
  Product,
  SavedConnection,
  SavedKey,
} from "@levanify/harness-client";
import { useCallback, useEffect, useRef, useState } from "react";

const providers: Record<ApiKey["type"], string> = {
  anthropic: "Anthropic",
  openai: "OpenAI",
  gemini: "Google Gemini",
  bedrock: "Amazon Bedrock (Claude)",
};

type Props = { client: HarnessClient; me: Me; onClose(): void };
export function Settings({ client, me, onClose }: Props) {
  const dialog = useRef<HTMLDialogElement>(null);
  const [keys, setKeys] = useState<SavedKey[]>([]);
  const [products, setProducts] = useState<Product[]>([]);
  const [connections, setConnections] = useState<SavedConnection[]>([]);
  const [type, setType] = useState<ApiKey["type"]>("anthropic");
  const [connection, setConnection] = useState({ name: "", url: "" });
  const [problem, setProblem] = useState<string>();

  const load = useCallback(async () => {
    setKeys(await client.keys());
    setConnections(await client.connections());
    setProducts(await client.products(location.href));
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
            onChange={({ target }) => setType(target.value as ApiKey["type"])}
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

      {products.length > 0 && (
        <section>
          <h3>Your other products</h3>
          <p>
            Let conversations work in them as you, for one organization. They never do more than you
            allow there.
          </p>
          <ul>
            {products.map(({ name, label, allowed, page }) => (
              <li key={name}>
                <span>
                  {label}{" "}
                  <small>{allowed ? worksFor(me, allowed.organization) : "Not allowed"}</small>
                </span>
                <a
                  className="button"
                  href={page}
                  aria-label={`${allowed ? "Change" : "Allow"} ${label}`}
                >
                  {allowed ? "Change" : "Allow"}
                </a>
              </li>
            ))}
          </ul>
        </section>
      )}

      <section>
        <h3>Connections</h3>
        <p>Other MCP servers, with a key of yours. Every harness can use them.</p>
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

const worksFor = ({ organizations }: Me, id: string | null) =>
  id === null
    ? "In conversations that are only yours"
    : `In conversations for ${organizations.find((one) => one.id === id)?.name ?? "an organization you left"}`;
