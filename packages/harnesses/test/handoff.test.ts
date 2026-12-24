import { antigravityHarness, claudeHarness, codexHarness } from "../src/index.ts";
import { switching } from "./switching.ts";

switching([claudeHarness(), codexHarness(), antigravityHarness()]);
