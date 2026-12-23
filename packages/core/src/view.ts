import type {
  Handoff,
  HarnessEvent,
  HarnessId,
  Item,
  ItemStatus,
  Request,
  TurnResult,
  Usage,
} from "./contracts.ts";

export type ViewItem = Item & { status: ItemStatus | "running" };
export type ViewTurn = {
  id: string;
  harness?: HarnessId;
  model?: string;
  handoff?: Handoff;
  items: ViewItem[];
  /** Waiting for the user. */
  requests: Request[];
  notices: string[];
  result?: TurnResult;
  usage?: Usage | null;
};
export type View = { seq: number; turns: ViewTurn[] };

export const emptyView: View = { seq: 0, turns: [] };

/** Folds an event into what a chat shows. Pure, so it fits any UI state. */
export function applyEvent(view: View, event: HarnessEvent): View {
  if ("seq" in event && event.seq <= view.seq) return view;
  const turn = view.turns.find(({ id }) => id === event.turnId) ?? {
    id: event.turnId,
    items: [],
    requests: [],
    notices: [],
  };
  const next = change(turn, event);
  return {
    seq: "seq" in event ? event.seq : view.seq,
    turns: view.turns.includes(turn)
      ? view.turns.map((other) => (other === turn ? next : other))
      : [...view.turns, next],
  };
}

function change(turn: ViewTurn, event: HarnessEvent): ViewTurn {
  switch (event.type) {
    case "turn.started":
      return { ...turn, harness: event.harness, model: event.model };
    case "handoff":
      return { ...turn, handoff: event.handoff };
    case "item.started":
      return { ...turn, items: put(turn.items, { ...event.item, status: "running" }) };
    case "item.completed":
      return { ...turn, items: put(turn.items, { ...event.item, status: event.status }) };
    case "item.delta":
      return {
        ...turn,
        items: turn.items.map((item) => {
          if (item.id !== event.itemId) return item;
          return item.type === "tool"
            ? { ...item, output: (item.output ?? "") + event.delta }
            : { ...item, text: item.text + event.delta };
        }),
      };
    case "request.opened":
      return { ...turn, requests: [...turn.requests, event.request] };
    case "request.resolved":
      return { ...turn, requests: turn.requests.filter(({ id }) => id !== event.requestId) };
    case "notice":
      return { ...turn, notices: [...turn.notices, event.message] };
    case "turn.ended":
      return { ...turn, result: event.result, usage: event.usage };
  }
}

function put(items: ViewItem[], item: ViewItem): ViewItem[] {
  return items.some(({ id }) => id === item.id)
    ? items.map((other) => (other.id === item.id ? item : other))
    : [...items, item];
}
