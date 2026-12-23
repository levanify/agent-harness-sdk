import { type Answer, applyEvent, type Effort, emptyView, type View } from "@levanify/harness-core";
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
    send: useCallback(
      (message: { text: string; model: string; effort?: Effort }) => client.send(need(), message),
      [client, need],
    ),
    answer: useCallback(
      (requestId: string, answer: Answer) => client.answer(need(), requestId, answer),
      [client, need],
    ),
    interrupt: useCallback(() => client.interrupt(need()), [client, need]),
  };
}
