import { dockerSandbox, sandboxed } from "../../src/index.ts";
import { conformance } from "../conformance.ts";

conformance(sandboxed("antigravity", dockerSandbox()), { workspace: "/workspace" });
