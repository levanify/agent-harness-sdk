import {
  type Answer,
  applyEvent,
  emptyView,
  type Message,
  type View,
} from "@levanify/harness-core/pages";
import { useCallback, useEffect, useState } from "react";
import type { HarnessClient } from "./index.ts";

/** One conversation, live. Survives reloads and lost connections. */
export function useConversation(client: HarnessClient, id: string | undefined) {
  const [state, setState] = useState<{ id?: string; view: View; error?: Error }>({
    view: emptyView,
  });

  useEffect(() => {
    if (!id) return;
    const stop = new AbortController();
    setState({ id, view: emptyView });
    (async () => {
      for await (const event of client.events(id, { signal: stop.signal })) {
        if (stop.signal.aborted) return;
        setState((state) => ({ ...state, view: applyEvent(state.view, event) }));
      }
    })().catch((error: Error) => {
      if (!stop.signal.aborted) setState((state) => ({ ...state, error }));
    });
    return () => stop.abort();
  }, [client, id]);

  const current = state.id === id ? state : { view: emptyView, error: undefined };
  const last = current.view.turns.at(-1);
  const need = useCallback(() => {
    if (!id) throw new Error("There is no conversation yet.");
    return id;
  }, [id]);
  return {
    view: current.view,
    /** The stream failed for good, for example because the conversation is gone. */
    error: current.error,
    running: last !== undefined && last.result === undefined,
    send: useCallback((message: Message) => client.send(need(), message), [client, need]),
    answer: useCallback(
      (requestId: string, answer: Answer) => client.answer(need(), requestId, answer),
      [client, need],
    ),
    interrupt: useCallback(() => client.interrupt(need()), [client, need]),
  };
}

/** The address of an image in a message, for `<img src>`. Undefined until it is here. */
export function useImage(client: HarnessClient, id: string, imageId: string): string | undefined {
  const [url, setUrl] = useState<string>();
  useEffect(() => {
    let made: string | undefined;
    let gone = false;
    client.image(id, imageId).then(
      (blob) => {
        if (gone) return;
        made = URL.createObjectURL(blob);
        setUrl(made);
      },
      () => {}, // The message stays readable without it.
    );
    return () => {
      gone = true;
      if (made) URL.revokeObjectURL(made);
    };
  }, [client, id, imageId]);
  return url;
}
