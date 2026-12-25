import react from "@vitejs/plugin-react";
import { defineConfig, loadEnv } from "vite";

const root = new URL("../..", import.meta.url).pathname;

/** The chat and the server share one address, so that signing in to one is signing in to both. */
export default defineConfig(({ mode }) => {
  const server = loadEnv(mode, root, "").HARNESS_URL || "http://127.0.0.1:4700";
  const { port, hostname: host } = new URL(process.env.ORIGIN || "http://localhost:4710");
  return {
    plugins: [react()],
    server: {
      host,
      port: Number(port),
      strictPort: true,
      proxy: { "/v1": server, "/access": server, "/.well-known": server },
    },
  };
});
