import { createHash, timingSafeEqual } from "node:crypto";
import { HarnessError } from "@levanify/harness-core";
import { sign, verify } from "hono/jwt";

/** `server` may act for anyone and issue user tokens. */
export type Caller = { owner: string; role: "server" | "user" };

export type Authenticate = (request: Request) => Promise<Caller>;

const digest = (text: string) => createHash("sha256").update(text).digest();

/**
 * The app's backend holds the server key and names the user in `Harness-User`. Browsers get a
 * short-lived token for one user, made by the backend with `POST /v1/tokens`.
 */
export function keyAuth(
  serverKey: string,
): Authenticate & { issue(user: string, seconds: number): Promise<string> } {
  const secret = createHash("sha256")
    .update(`agent-harness user tokens\0${serverKey}`)
    .digest("hex");
  const authenticate: Authenticate = async (request) => {
    const given = request.headers.get("authorization")?.replace(/^Bearer /i, "") ?? "";
    if (timingSafeEqual(digest(given), digest(serverKey))) {
      return { owner: request.headers.get("harness-user") ?? "default", role: "server" };
    }
    const claims = await verify(given, secret, "HS256").catch(() => undefined);
    if (typeof claims?.sub !== "string") {
      throw new HarnessError("unauthorized", "Send a valid key or user token as a bearer token.");
    }
    return { owner: claims.sub, role: "user" };
  };
  return Object.assign(authenticate, {
    issue: (user: string, seconds: number) =>
      sign({ sub: user, exp: Math.floor(Date.now() / 1000) + seconds }, secret, "HS256"),
  });
}
