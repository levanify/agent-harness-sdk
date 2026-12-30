import type {
  ClientConversation,
  HarnessClient,
  Image,
  Me,
  Model,
  ToolAccess,
} from "@levanify/harness-client";
import { useConversation } from "@levanify/harness-client/react";
import { useCallback, useEffect, useState } from "react";
import { Composer } from "./Composer.tsx";
import { Settings } from "./Settings.tsx";
import { Thread } from "./Thread.tsx";

const fromUrl = () => location.hash.slice(1) || undefined;

/** What stands for "only me" where an organization can be chosen. */
const ONLY_ME = "";

export function App({ client, me }: { client: HarnessClient; me: Me }) {
  const [worksFor, setWorksFor] = useState(() => {
    const last = localStorage.getItem("organization");
    const known = last === ONLY_ME || me.organizations.some(({ id }) => id === last);
    return last !== null && known ? last : (me.organizations[0]?.id ?? ONLY_ME);
  });
  const [models, setModels] = useState<readonly Model[]>([]);
  const [tools, setTools] = useState<readonly ToolAccess[]>(["mcp"]);
  const [conversations, setConversations] = useState<ClientConversation[]>([]);
  const [id, setId] = useState(fromUrl);
  const [model, setModel] = useState(() => localStorage.getItem("model") ?? "");
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [problem, setProblem] = useState<string>();
  const chat = useConversation(client, id);
  const conversation = conversations.find((one) => one.id === id);

  const attempt = useCallback(async (work: () => Promise<unknown>) => {
    setProblem(undefined);
    try {
      await work();
      return true;
    } catch (error) {
      setProblem((error as Error).message);
      return false;
    }
  }, []);
  const refresh = useCallback(async () => setConversations(await client.conversations()), [client]);

  useEffect(() => {
    void attempt(async () => {
      const offered = await client.models();
      setModels(offered.models);
      setTools(offered.tools);
      setModel((current) =>
        offered.models.some((one) => one.id === current) ? current : (offered.models[0]?.id ?? ""),
      );
    });
    const onHash = () => setId(fromUrl());
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, [client, attempt]);

  // The first message gives a conversation its title. A turn can be over before it was seen to run.
  const turn = chat.view.turns.at(-1)?.id;
  useEffect(() => void attempt(refresh), [refresh, attempt, turn, chat.running]);

  const open = (next: string | undefined) => {
    location.hash = next ?? "";
    setId(next);
    setProblem(undefined);
  };
  const send = (text: string, images: Image[]) =>
    attempt(async () => {
      const target =
        id ??
        (
          await client.createConversation({
            tools: tools.at(-1) ?? "mcp",
            organization: worksFor || null,
          })
        ).id;
      await client.send(target, { text, images, model });
      if (!id) open(target);
    });

  const chosen = models.find((one) => one.id === model);
  const failure = problem ?? chat.error?.message;
  return (
    <div className="app">
      <nav className="side" aria-label="Conversations">
        <button type="button" className="new" onClick={() => open(undefined)}>
          New conversation
        </button>
        <ul>
          {conversations.map((one) => (
            <li key={one.id}>
              <a
                href={`#${one.id}`}
                aria-current={one.id === id ? "page" : undefined}
                onClick={() => setProblem(undefined)}
              >
                {one.title || "Untitled"}
              </a>
            </li>
          ))}
        </ul>
        {!me.alone && me.organizations.length > 0 && (
          <label>
            New ones are for
            <select
              value={worksFor}
              onChange={({ target }) => {
                localStorage.setItem("organization", target.value);
                setWorksFor(target.value);
              }}
            >
              {me.organizations.map(({ id, name }) => (
                <option key={id} value={id}>
                  {name}
                </option>
              ))}
              <option value={ONLY_ME}>Only me</option>
            </select>
          </label>
        )}
        <button type="button" className="plain" onClick={() => setSettingsOpen(true)}>
          Keys and connections
        </button>
        <form method="post" action="/access/signout">
          <button type="submit" className="plain">
            Sign out{!me.alone && ` ${me.person.name}`}
          </button>
        </form>
      </nav>

      <main>
        {conversation && (
          <header>
            <h1>{conversation.title || "Untitled"}</h1>
            <label>
              Tools{" "}
              <select
                value={conversation.approval}
                onChange={({ target }) =>
                  attempt(async () => {
                    const approval = target.value as "ask" | "auto";
                    await client.updateConversation(conversation.id, { approval });
                    await refresh();
                  })
                }
              >
                <option value="ask">Ask me first</option>
                <option value="auto">Run without asking</option>
              </select>
            </label>
            <button
              type="button"
              className="plain"
              onClick={() =>
                confirm("Delete this conversation and its files?") &&
                attempt(async () => {
                  await client.deleteConversation(conversation.id);
                  open(undefined);
                  await refresh();
                })
              }
            >
              Delete
            </button>
          </header>
        )}
        <Thread
          client={client}
          {...(id && { conversation: id })}
          view={chat.view}
          models={models}
          onAnswer={(request, answer) => attempt(() => chat.answer(request, answer))}
          empty={
            <>
              <h2>One conversation, three harnesses.</h2>
              <p>
                Ask something, then change the model and carry on. Each lab's model runs in that
                lab's own harness, and the next one is told what happened before.
              </p>
            </>
          }
        />
        {failure && (
          <p className="problem" role="alert">
            {failure}
            {/\bkey\b/i.test(failure) && (
              <button type="button" onClick={() => setSettingsOpen(true)}>
                Add a key
              </button>
            )}
          </p>
        )}
        <Composer
          models={models}
          chosen={chosen}
          previous={chat.view.turns.at(-1)?.harness}
          running={chat.running}
          onModel={(next) => {
            localStorage.setItem("model", next);
            setModel(next);
          }}
          onSend={send}
          onProblem={setProblem}
          onStop={() => attempt(chat.interrupt)}
        />
      </main>
      {settingsOpen && <Settings client={client} me={me} onClose={() => setSettingsOpen(false)} />}
    </div>
  );
}
