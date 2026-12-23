import "@fontsource-variable/schibsted-grotesk";
import { createHarnessClient } from "@levanify/harness-client";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import "./style.css";

declare const __HARNESS_URL__: string;

let token: { value: string; until: number } | undefined;
const client = createHarnessClient({
  baseUrl: __HARNESS_URL__,
  async token() {
    if (token && token.until > Date.now()) return token.value;
    const response = await fetch("/token");
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.message ?? "Could not sign in.");
    token = { value: body.token, until: Date.now() + (body.expiresIn - 60) * 1000 };
    return token.value;
  },
});

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    <StrictMode>
      <App client={client} />
    </StrictMode>,
  );
}
