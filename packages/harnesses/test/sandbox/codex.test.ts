import { dockerSandbox, sandboxed } from "../../src/index.ts";
import { conformance } from "../conformance.ts";

conformance(sandboxed("codex", dockerSandbox()), { workspace: "/workspace" });
