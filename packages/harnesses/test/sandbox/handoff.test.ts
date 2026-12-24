import { HarnessId } from "@levanify/harness-core";
import { dockerSandbox, sandboxed } from "../../src/index.ts";
import { switching } from "../switching.ts";

switching(HarnessId.options.map((id) => sandboxed(id, dockerSandbox())));
