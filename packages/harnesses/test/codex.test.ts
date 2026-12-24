import { codexHarness } from "../src/index.ts";
import { codexOnly } from "./codex-only.ts";
import { conformance } from "./conformance.ts";

conformance(codexHarness());
codexOnly(codexHarness());
