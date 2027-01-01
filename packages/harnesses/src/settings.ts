/** What these programs take from the environment of the server. Nothing else reads it. */
import { homedir } from "node:os";
import { join } from "node:path";
import { settings } from "@agent-kit/product/effect";
import { Config, Effect } from "effect";
import { ANTIGRAVITY_FILE } from "./antigravity-binary.ts";

const text = (name: string, otherwise = "") =>
  Config.String(name).pipe(Config.withDefault(otherwise));
const readEnvironment = settings({
  path: text("PATH", "/usr/local/bin:/usr/bin:/bin"),
  home: text("HOME"),
  user: text("USER"),
  lang: text("LANG", "C.UTF-8"),
  certificates: text("SSL_CERT_FILE"),
  antigravity: text("ANTIGRAVITY_BINARY", join(homedir(), ANTIGRAVITY_FILE)),
});

/** What every program needs, and nothing the server knows. */
export const baseEnv = (home: string) =>
  Effect.map(
    readEnvironment(),
    ({ path, lang, certificates }): Record<string, string> => ({
      ...{ PATH: path, HOME: home, LANG: lang },
      ...(certificates && { SSL_CERT_FILE: certificates }),
    }),
  );
/** For one that uses this machine's login: the user's home, still without the server's secrets. */
export const loginEnv = Effect.flatMap(readEnvironment(), ({ home, user }) =>
  Effect.map(baseEnv(home), (base) => ({ ...base, USER: user, LOGNAME: user })),
);
/** Where Google's program is. */
export const antigravityBinary = Effect.map(readEnvironment(), ({ antigravity }) => antigravity);
