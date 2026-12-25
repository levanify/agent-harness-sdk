import "@fontsource-variable/schibsted-grotesk";
import { createHarnessClient, HarnessClientError } from "@levanify/harness-client";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { App } from "./App.tsx";
import { SignIn } from "./SignIn.tsx";
import "./style.css";

// The browser is signed in at this address, so it needs no token.
const client = createHarnessClient({ baseUrl: location.origin });

const element = document.getElementById("root");
if (element) {
  const root = createRoot(element);
  client.me().then(
    (me) =>
      root.render(
        <StrictMode>
          <App client={client} me={me} />
        </StrictMode>,
      ),
    (error: Error) =>
      root.render(
        error instanceof HarnessClientError && error.status === 401 ? (
          <SignIn />
        ) : (
          <SignIn problem={error.message} />
        ),
      ),
  );
}
