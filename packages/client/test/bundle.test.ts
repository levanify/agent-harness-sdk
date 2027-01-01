import { fileURLToPath } from "node:url";
import { build } from "vite";
import { expect, it } from "vitest";

it("brings no schemas and no Effect to the browser, only the client", async () => {
  const entry = fileURLToPath(new URL("../src/react.ts", import.meta.url));
  const built = await build({
    ...{ configFile: false, logLevel: "silent" },
    build: {
      write: false,
      lib: { entry, formats: ["es"] },
      rolldownOptions: { external: "react" },
    },
  });
  const [result] = [built].flat();
  if (!result || !("output" in result)) throw new Error("Expected a bundle.");
  const modules = result.output.flatMap((file) => (file.type === "chunk" ? file.moduleIds : []));
  expect(modules.length).toBeGreaterThan(2);
  // If this fails, look for an import from `contracts.ts` that is not a type.
  expect(modules.filter((id) => /zod|contracts|node_modules\/effect\//.test(id))).toEqual([]);
});
