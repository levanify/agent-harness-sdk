import type { ClientConversation, HarnessClient, Image, Model } from "@levanify/harness-client";
import { useConversation } from "@levanify/harness-client/react";
import { OfficeWorkspace, useOffice, useOfficeNow } from "@office/react";
import { useCallback, useEffect, useState } from "react";
import { Composer } from "../../chat/src/Composer.tsx";
import { harnessName } from "../../chat/src/names.ts";
import { Thread } from "../../chat/src/Thread.tsx";
import { Brain } from "./Brain.tsx";
import { useThings } from "./changes.ts";
import { Memory } from "./Memory.tsx";
import { Sites } from "./Sites.tsx";
import { lastChange, lastSite, lastThere, officeFile, type Place, places } from "./work.ts";

const instructions = `You work beside the user in one window. They see the results of your tools there at once, so say briefly what you did and do not repeat the contents.
- office: their spreadsheets, documents and slide decks.
- sites: small websites and web apps. You make drafts. The user publishes them.
- memory: what you know about the user from earlier conversations.
- brain: what their company knows, from its mail and notes. Look here before you answer questions about the company, and say which source you used.`;

const label: Record<Place, string> = {
  office: "Files",
  sites: "Sites",
  memory: "Memory",
  brain: "Company",
};
const ideas = [
  "Look up what our company knows about the spring campaign and make a budget spreadsheet from it.",
  "Make a one-page site that announces the Fjord cargo bike, with the price we are allowed to show.",
  "Remember that I like short answers and prices in euros.",
];

const fromUrl = () => location.hash.slice(1) || undefined;

export function Workbench({ client }: { client: HarnessClient }) {
  const [models, setModels] = useState<readonly Model[]>([]);
  const [conversations, setConversations] = useState<ClientConversation[]>([]);
  const [id, setId] = useState(fromUrl);
  const [model, setModel] = useState(() => localStorage.getItem("model") ?? "");
  const [place, setPlace] = useState<Place>("office");
  const [slug, setSlug] = useState<string>();
  const [problem, setProblem] = useState<string>();
  const office = useOffice();
  const now = useOfficeNow();
  const things = useThings();
  const chat = useConversation(client, id);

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

  useEffect(() => {
    void attempt(async () => {
      const offered = await client.models();
      setModels(offered.models);
      setModel((current) =>
        offered.models.some((one) => one.id === current) ? current : (offered.models[0]?.id ?? ""),
      );
    });
    const onHash = () => setId(fromUrl());
    addEventListener("hashchange", onHash);
    return () => removeEventListener("hashchange", onHash);
  }, [client, attempt]);
  // Again with each turn: the first message gives a title.
  useEffect(
    () => void attempt(async () => setConversations(await client.conversations())),
    [client, attempt, chat.running, id],
  );

  // Show what the assistant has just changed. Between its changes the user may look elsewhere.
  const change = lastChange(chat.view);
  // Once for each change.
  useEffect(() => {
    if (!change) return;
    setPlace(change.place);
    const file = change.place === "office" && officeFile(change.tool);
    if (file) office.offer(file);
  }, [change?.id]);
  const slugs = things?.sites.map((site) => site.slug) ?? [];
  const changed = lastSite(chat.view, slugs);
  useEffect(() => {
    if (changed) setSlug(changed);
  }, [changed]);

  const open = (next: string | undefined) => {
    location.hash = next ?? "";
    setId(next);
    setProblem(undefined);
  };
  const send = (text: string, images: Image[]) =>
    attempt(async () => {
      const target = id ?? (await client.createConversation({ instructions, approval: "auto" })).id;
      const context = looking();
      const response = await fetch(`/api/conversations/${target}/messages`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ text, images, model, ...(context && { context }) }),
      });
      if (!response.ok) throw new Error((await response.json()).error?.message ?? "Not sent.");
      if (!id) open(target);
    });
  /** What "this" means, when the user says it. */
  const looking = (): string | undefined => {
    if (place === "sites" && shownSite) return `The user is looking at the site "${shownSite}".`;
    if (place !== "office" || !now.shown) return undefined;
    const selected = now.selection();
    return selected
      ? `The user has selected ${selected.place} in the Office file ${selected.file}, at revision ${selected.revision}.`
      : `The user is looking at the Office file ${now.shown}.`;
  };
  const shownSite = things?.sites.find((site) => site.slug === slug)?.slug ?? slugs[0];

  const there = lastThere(chat.view);
  const failure = problem ?? chat.error?.message;
  return (
    <div className="workbench">
      <main>
        <header>
          <select
            aria-label="Conversation"
            value={id ?? ""}
            onChange={({ target }) => open(target.value || undefined)}
          >
            <option value="">New conversation</option>
            {conversations.map((one) => (
              <option key={one.id} value={one.id}>
                {one.title || "Untitled"}
              </option>
            ))}
          </select>
        </header>
        <Thread
          client={client}
          {...(id && { conversation: id })}
          view={chat.view}
          models={models}
          onAnswer={(request, answer) => attempt(() => chat.answer(request, answer))}
          empty={
            <>
              <h2>What are we making?</h2>
              <ul className="ideas">
                {ideas.map((idea) => (
                  <li key={idea}>
                    <button type="button" onClick={() => send(idea, [])}>
                      {idea}
                    </button>
                  </li>
                ))}
              </ul>
            </>
          }
        />
        {failure && (
          <p className="problem" role="alert">
            {failure}
          </p>
        )}
        <Composer
          models={models}
          chosen={models.find((one) => one.id === model)}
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
      <section className="things">
        <div className="tabs" role="tablist" aria-label="What you work on">
          {places.map((one) => (
            <button
              key={one}
              type="button"
              role="tab"
              id={`tab-${one}`}
              aria-controls={`pane-${one}`}
              aria-selected={one === place}
              data-harness={there[one]}
              title={there[one] && `${harnessName[there[one]]} was here last`}
              onClick={() => setPlace(one)}
            >
              {label[one]}
            </button>
          ))}
        </div>
        {/* All stay in the page, so that an open file or a half filled form is still there. */}
        {places.map((one) => (
          <div
            key={one}
            className="pane"
            role="tabpanel"
            id={`pane-${one}`}
            aria-labelledby={`tab-${one}`}
            hidden={one !== place}
          >
            {one === "office" && <OfficeWorkspace files={false} />}
            {one === "sites" && <Sites sites={things?.sites} shown={shownSite} onShow={setSlug} />}
            {one === "memory" && <Memory facts={things?.facts} />}
            {one === "brain" && <Brain sources={things?.sources} entities={things?.entities} />}
          </div>
        ))}
      </section>
    </div>
  );
}
