import type { Done } from "@agent-access/client/effect";

/**
 * What an agent did, in the words that the admins of its organization read in Agent Access. They keep
 * these, so a name never changes.
 */
export const ACTIONS = {
  "GET /v1/me": "read_me",
  "GET /v1/models": "list_models",
  "GET /v1/products": "list_products",
  "GET /v1/keys": "list_keys",
  "PUT /v1/keys": "save_key",
  "DELETE /v1/keys/:type": "remove_key",
  "GET /v1/connections": "list_connections",
  "PUT /v1/connections/:name": "save_connection",
  "DELETE /v1/connections/:name": "remove_connection",
  "GET /v1/conversations": "list_threads",
  "POST /v1/conversations": "start_thread",
  "GET /v1/conversations/:id": "read_thread",
  "PATCH /v1/conversations/:id": "edit_thread",
  "DELETE /v1/conversations/:id": "delete_thread",
  "POST /v1/conversations/:id/messages": "send_turn",
  "GET /v1/conversations/:id/images/:image": "read_image",
  "POST /v1/conversations/:id/interrupt": "stop_turn",
  "POST /v1/conversations/:id/requests/:request": "answer_request",
  "GET /v1/conversations/:id/events": "follow_thread",
} as const;
export type Endpoint = keyof typeof ACTIONS;

export const outcomeOf = (status: number): Done["outcome"] =>
  status < 400 ? "ok" : status < 500 ? "refused" : "failed";
