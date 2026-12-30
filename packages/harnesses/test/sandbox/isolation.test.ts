import { afterAll, beforeAll, expect, it } from "vitest";
import { dockerSandbox, sandboxed } from "../../src/index.ts";
import { resultIn, setup, toolsIn } from "../setup.ts";

let world: Awaited<ReturnType<typeof setup>>;
beforeAll(async () => {
  world = await setup([sandboxed("claude", dockerSandbox())]);
});
afterAll(() => world.close());

const shell = async (command: string) => {
  const on = await world.conversation({ tools: "workspace", approval: "auto" });
  const events = await world.turn(on, "claude", `shell ${command}`);
  expect(resultIn(events)).toEqual({ status: "completed" });
  return toolsIn(events)[0]?.output ?? "";
};

it("has no network, no privileges and a read-only system", async () => {
  const output = await shell(
    "id -u; ls /sys/class/net; touch /etc/x 2>&1; grep CapEff /proc/self/status; timeout 3 bash -c 'echo > /dev/tcp/1.1.1.1/443' 2>&1",
  );
  expect(output).toMatch(/^[1-9]\d*$/m);
  expect(output).not.toContain("eth0");
  expect(output).toContain("Read-only file system");
  expect(output).toMatch(/CapEff:\s+0{16}/);
  expect(output).toMatch(/unreachable/i);
});

it("cannot reach anything else through the gateway", async () => {
  // Finds the tunnel's address the way a hostile command would, then tries its neighbours.
  const output = await shell(
    `node -e 'const u=new URL(process.env.ANTHROPIC_BASE_URL||"http://x");Promise.all(["/other/model/v1/messages",u.pathname+"/v1/files",u.pathname+"/../../x"].map(p=>fetch(u.origin+p,{method:"POST"}).then(r=>r.status,()=>"refused"))).then(r=>console.log(JSON.stringify(r)))'`,
  );
  expect(output).toMatch(/\["refused",(404|"refused"),(404|"refused")\]/);
});

it("sees the files of no other conversation, and leaves nothing behind for one", async () => {
  await shell("echo mine > /workspace/only-here.txt; echo mine > /tmp/only-here.txt");
  const output = await shell("find / -name only-here.txt 2>/dev/null; ls -a /workspace; echo end");
  expect(output).not.toContain("only-here");
  expect(output).toContain("end");
});
