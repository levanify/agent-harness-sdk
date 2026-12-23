import type {
  Answer,
  Handoff,
  HarnessClient,
  HarnessId,
  Model,
  Request,
  View,
  ViewItem,
  ViewTurn,
} from "@levanify/harness-client";
import { useImage } from "@levanify/harness-client/react";
import { useEffect, useRef, useState } from "react";
import Markdown from "react-markdown";
import remarkGfm from "remark-gfm";
import { harnessName } from "./names.ts";

type OnAnswer = (requestId: string, answer: Answer) => Promise<unknown>;

type Pictures = { client: HarnessClient; conversation: string };

export function Thread(
  props: { view: View; models: Model[]; onAnswer: OnAnswer } & Partial<Pictures>,
) {
  const { view, models, onAnswer, client, conversation } = props;
  const box = useRef<HTMLDivElement>(null);
  const follow = useRef(true);
  useEffect(() => {
    if (follow.current) box.current?.scrollTo({ top: box.current.scrollHeight });
  }, [view]);

  return (
    <div
      className="thread"
      ref={box}
      onScroll={({ currentTarget: { scrollHeight, scrollTop, clientHeight } }) => {
        follow.current = scrollHeight - scrollTop - clientHeight < 80;
      }}
    >
      {view.turns.length === 0 && (
        <div className="empty">
          <h2>One conversation, three harnesses.</h2>
          <p>
            Ask something, then change the model and carry on. Each lab's model runs in that lab's
            own harness, and the next one is told what happened before.
          </p>
        </div>
      )}
      <ol>
        {view.turns.map((turn, index) => (
          <Turn
            key={turn.id}
            turn={turn}
            from={client && conversation ? { client, conversation } : undefined}
            previous={view.turns[index - 1]?.harness}
            label={models.find(({ id }) => id === turn.model)?.label ?? turn.model}
            onAnswer={onAnswer}
          />
        ))}
      </ol>
    </div>
  );
}

function Turn(props: {
  turn: ViewTurn;
  from: Pictures | undefined;
  previous: HarnessId | undefined;
  label: string | undefined;
  onAnswer: OnAnswer;
}) {
  const { turn, from, previous, label, onAnswer } = props;
  const [question, ...rest] = turn.items;
  const switched = previous !== undefined && turn.harness !== previous;
  const waiting = !turn.result && rest.every(({ status }) => status !== "running");
  return (
    <li className="turn" data-harness={turn.harness} data-from={switched ? previous : undefined}>
      {question?.type === "message" && question.text && <p className="asked">{question.text}</p>}
      {from && question?.type === "message" && question.images && (
        <ul className="pictures">
          {question.images.map(({ id }) => (
            <li key={id}>
              <Picture {...from} id={id} />
            </li>
          ))}
        </ul>
      )}
      {turn.harness && (
        <p className="ran">
          <b>{label}</b> in {harnessName[turn.harness]}
          {turn.handoff && <span className="told">{told(turn.handoff)}</span>}
        </p>
      )}
      {rest.map((item) => (
        <Item key={item.id} item={item} />
      ))}
      {turn.requests.map((request) => (
        <Ask key={request.id} request={request} onAnswer={onAnswer} />
      ))}
      {turn.notices.map((notice) => (
        <p key={notice} className="note">
          {notice}
        </p>
      ))}
      {waiting && turn.requests.length === 0 && <p className="note working">Working</p>}
      {turn.result?.status === "failed" && <p className="note failed">{turn.result.message}</p>}
      {turn.result?.status === "interrupted" && <p className="note">Stopped.</p>}
    </li>
  );
}

function Picture({ client, conversation, id }: Pictures & { id: string }) {
  const url = useImage(client, conversation, id);
  return url ? <img src={url} alt="Sent with this message" /> : null;
}

function told({ mode, carriedItems, omittedItems, shortenedItems }: Handoff): string {
  const items = `${carriedItems} ${carriedItems === 1 ? "item" : "items"}`;
  const start =
    mode === "full"
      ? `Took over with ${items} from before.`
      : `Caught up on ${items} it had missed.`;
  const left = omittedItems > 0 ? ` ${omittedItems} did not fit.` : "";
  return start + left + (shortenedItems > 0 ? ` ${shortenedItems} shortened.` : "");
}

function Item({ item }: { item: ViewItem }) {
  switch (item.type) {
    case "message":
      return (
        <div className="said">
          <Markdown remarkPlugins={[remarkGfm]}>{item.text}</Markdown>
        </div>
      );
    case "reasoning":
      return item.text ? (
        <details className="step">
          <summary>{item.status === "running" ? "Thinking" : "Thought it over"}</summary>
          <pre>{item.text}</pre>
        </details>
      ) : null;
    case "tool":
      return (
        <details className="step" data-status={item.status}>
          <summary>
            {item.server ? `${item.server}: ${item.name}` : item.name}
            <span>{state[item.status]}</span>
          </summary>
          <pre>{pretty(item.input)}</pre>
          {item.output && <pre>{item.output}</pre>}
        </details>
      );
  }
}

const state: Record<ViewItem["status"], string> = {
  running: "running",
  completed: "done",
  failed: "failed",
  declined: "declined",
  interrupted: "stopped",
};

const pretty = (value: unknown) =>
  typeof value === "string" ? value : JSON.stringify(value, null, 2);

function Ask({ request, onAnswer }: { request: Request; onAnswer: OnAnswer }) {
  const [busy, setBusy] = useState(false);
  const answer = async (value: Answer) => {
    setBusy(true);
    await onAnswer(request.id, value);
    setBusy(false);
  };
  if (request.type === "approval") {
    const decide = (decision: "allow" | "allow_always" | "deny") => () =>
      answer({ type: "approval", decision });
    return (
      <fieldset className="ask" disabled={busy}>
        <legend>{request.title}</legend>
        <pre>{pretty(request.input)}</pre>
        <button type="button" className="main" onClick={decide("allow")}>
          Allow
        </button>
        <button type="button" onClick={decide("allow_always")}>
          Allow in this conversation
        </button>
        <button type="button" onClick={decide("deny")}>
          Decline
        </button>
      </fieldset>
    );
  }
  return (
    <form
      className="ask"
      onSubmit={(event) => {
        event.preventDefault();
        const data = new FormData(event.currentTarget);
        const answers = Object.fromEntries(
          request.questions.map(({ id }) => [
            id,
            data
              .getAll(id)
              .map((value) => String(value).trim())
              .filter(Boolean),
          ]),
        );
        void answer({ type: "question", answers });
      }}
    >
      {request.questions.map(({ id, text, multiple, options }) => (
        <fieldset key={id} disabled={busy}>
          <legend>{text}</legend>
          {options.map(({ label, description }) => (
            <label key={label}>
              <input type={multiple ? "checkbox" : "radio"} name={id} value={label} />
              <span>
                {label}
                {description && <small>{description}</small>}
              </span>
            </label>
          ))}
          <input
            name={id}
            aria-label={`Your own answer to: ${text}`}
            placeholder="Or type an answer"
          />
        </fieldset>
      ))}
      <button type="submit" className="main" disabled={busy}>
        Answer
      </button>
    </form>
  );
}
