import { useEffect, useState } from "react";
import type { Entity, Source } from "../server/brain.ts";

type Claim = { id: string; text: string; status: string; evidence?: { title: string }[] };
type Opened =
  | { kind: "source"; source: Source & { author?: string }; text: string; claims: Claim[] }
  | { kind: "entity"; entity: Entity; claims: Claim[] };

export function Brain(props: { sources: Source[] | undefined; entities: Entity[] | undefined }) {
  const { sources, entities } = props;
  const [id, setId] = useState<string>();
  const [opened, setOpened] = useState<Opened>();
  // Read again when Brain has changed.
  useEffect(() => {
    if (!id) return setOpened(undefined);
    let gone = false;
    fetch(`/api/brain/${id}`)
      .then((response) => response.json())
      .then((found) => gone || setOpened(found))
      .catch(() => gone || setOpened(undefined));
    return () => {
      gone = true;
    };
  }, [id, sources, entities]);

  if (!sources) return <p className="nothing">Loading</p>;
  return (
    <div className="brain">
      <nav aria-label="What the company knows">
        <h3>Written down</h3>
        <List items={sources.map(({ id, title }) => ({ id, title }))} open={id} onOpen={setId} />
        <h3>Found in it</h3>
        {entities?.length ? (
          <List
            items={entities.map(({ id, name }) => ({ id, title: name }))}
            open={id}
            onOpen={setId}
          />
        ) : (
          <p className="note">Brain is still reading. People, products and dates appear here.</p>
        )}
      </nav>
      <div className="page">
        {opened ? <Page opened={opened} /> : <p className="note">Choose something to read.</p>}
      </div>
    </div>
  );
}

function List(props: {
  items: { id: string; title: string }[];
  open: string | undefined;
  onOpen(id: string): void;
}) {
  return (
    <ul>
      {props.items.map(({ id, title }) => (
        <li key={id}>
          <button
            type="button"
            className="plain"
            aria-current={id === props.open || undefined}
            onClick={() => props.onOpen(id)}
          >
            {title}
          </button>
        </li>
      ))}
    </ul>
  );
}

function Page({ opened }: { opened: Opened }) {
  if (opened.kind === "entity") {
    return (
      <>
        <h2>{opened.entity.name}</h2>
        <Claims claims={opened.claims} />
      </>
    );
  }
  const { source, text, claims } = opened;
  return (
    <>
      <h2>{source.title}</h2>
      <small>{source.author}</small>
      <p>{text}</p>
      {claims.length > 0 && (
        <>
          <h3>What Brain took from it</h3>
          <Claims claims={claims} />
        </>
      )}
    </>
  );
}

function Claims({ claims }: { claims: Claim[] }) {
  return (
    <ul className="facts">
      {claims.map(({ id, text, status, evidence }) => (
        <li key={id}>
          {status === "current" ? text : <s>{text}</s>}
          {evidence && <small>{evidence.map(({ title }) => title).join(", ")}</small>}
        </li>
      ))}
    </ul>
  );
}
