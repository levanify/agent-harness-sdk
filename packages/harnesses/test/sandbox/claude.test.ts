import { dockerSandbox, sandboxed } from "../../src/index.ts";
import { conformance } from "../conformance.ts";

conformance(sandboxed("claude", dockerSandbox()), { workspace: "/workspace" });
