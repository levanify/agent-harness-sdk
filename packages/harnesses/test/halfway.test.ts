import { execFile } from "node:child_process";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";

const program = fileURLToPath(new URL("./halfway.ts", import.meta.url));

it("goes on when hundreds of requests are cut before, in and right after their body", async () => {
  const ended = await new Promise<object>((done) => {
    execFile(process.execPath, ["--no-warnings", program], (error, stdout, stderr) =>
      done({ code: error?.code ?? 0, stdout, stderr }),
    );
  });
  const stdout = "reached the model true, still answers 200 200 200 200\n";
  expect(ended).toEqual({ code: 0, stdout, stderr: "" });
});
