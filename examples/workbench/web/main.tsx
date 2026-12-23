import "@fontsource-variable/schibsted-grotesk";
import "@office/react/look.css";
import "./workbench.css";
import { createHarnessClient } from "@levanify/harness-client";
import { OfficeProvider } from "@office/react";
import { createRoot } from "react-dom/client";
import { Workbench } from "./Workbench.tsx";

let token: { value: string; until: number } | undefined;
const client = createHarnessClient({
  baseUrl: location.origin,
  async token() {
    if (token && token.until > Date.now()) return token.value;
    const response = await fetch("/api/harness-token", { method: "POST" });
    const body = await response.json();
    if (!response.ok) throw new Error(body.error?.message ?? "Could not sign in.");
    token = { value: body.token, until: Date.now() + (body.expiresIn - 60) * 1000 };
    return token.value;
  },
});

async function officeToken(): Promise<string> {
  const response = await fetch("/api/office-token", { method: "POST" });
  if (!response.ok) throw new Error("Office did not sign you in.");
  return response.text();
}

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    // Not in StrictMode: Office's slide list stays blank when React mounts it twice.
    <OfficeProvider server="http://localhost:5182" signIn={officeToken}>
      <Workbench client={client} />
    </OfficeProvider>,
  );
}
