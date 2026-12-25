import "@fontsource-variable/schibsted-grotesk";
import "@office/react/look.css";
import "./workbench.css";
import { createHarnessClient } from "@levanify/harness-client";
import { OfficeProvider } from "@office/react";
import { createRoot } from "react-dom/client";
import { Workbench } from "./Workbench.tsx";

/** Good for a few minutes. Asked for before each request, as your page would ask your server. */
const signedIn = (at: "harness" | "office") => async () => {
  const response = await fetch(`/api/${at}-token`, { method: "POST" });
  if (!response.ok) throw new Error("Could not sign in.");
  return response.text();
};
const client = createHarnessClient({ baseUrl: location.origin, token: signedIn("harness") });

const root = document.getElementById("root");
if (root) {
  createRoot(root).render(
    // Not in StrictMode: Office's slide list stays blank when React mounts it twice.
    <OfficeProvider server="http://localhost:5182" signIn={signedIn("office")}>
      <Workbench client={client} />
    </OfficeProvider>,
  );
}
