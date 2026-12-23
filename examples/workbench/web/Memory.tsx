import type { Fact } from "../server/memory.ts";

export function Memory({ facts }: { facts: Fact[] | undefined }) {
  if (!facts?.length) {
    return (
      <p className="nothing">
        {facts
          ? "Nothing yet. What you say about yourself and your work appears here, a little after you say it."
          : "Loading"}
      </p>
    );
  }
  return (
    <div className="page">
      <ul className="facts">
        {facts.map(({ id, text, createdAt }) => (
          <li key={id}>
            {text}
            <small>{day(createdAt)}</small>
          </li>
        ))}
      </ul>
      <p className="note">
        To correct one, say so in the chat, or{" "}
        <a href="http://localhost:5185" target="_blank" rel="noreferrer">
          open Memory
        </a>
        .
      </p>
    </div>
  );
}

const day = (time: string) =>
  new Date(time).toLocaleDateString(undefined, { day: "numeric", month: "long", year: "numeric" });
