import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv, type Plugin } from "vite";

const root = new URL("../..", import.meta.url).pathname;

export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, root, "");
  const server = env.HARNESS_URL || "http://127.0.0.1:4700";
  return {
    plugins: [react(), backend(server, env.HARNESS_SERVER_KEY ?? "")],
    define: { __HARNESS_URL__: JSON.stringify(server) },
    server: { host: "localhost", port: 4710, strictPort: true },
  };
});

/**
 * Stands in for your app's backend. It keeps the server key, knows who is signed in, and gives that
 * person's browser a token. Here everyone is the same person.
 */
function backend(server: string, serverKey: string): Plugin {
  return {
    name: "example-backend",
    configureServer({ middlewares }) {
      middlewares.use("/token", async (_, response) => {
        response.setHeader("content-type", "application/json");
        try {
          const answer = await fetch(`${server}/v1/tokens`, {
            method: "POST",
            headers: { authorization: `Bearer ${serverKey}` },
            body: JSON.stringify({ user: "me" }),
          });
          response.statusCode = answer.status;
          response.end(await answer.text());
        } catch {
          response.statusCode = 502;
          response.end(JSON.stringify({ error: { message: `No harness server at ${server}.` } }));
        }
      });
    },
  };
}
