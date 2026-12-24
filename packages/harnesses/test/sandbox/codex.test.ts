import { dockerSandbox, sandboxed } from "../../src/index.ts";
import { codexOnly } from "../codex-only.ts";
import { conformance } from "../conformance.ts";

const codex = sandboxed("codex", dockerSandbox());
conformance(codex, { workspace: "/workspace" });
codexOnly(codex);
