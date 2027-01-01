/** The programs of the labs, the gateway and the sandbox, for programs on Effect. */
export { makeLocalFolders } from "./folders.ts";
export { type GatewayOptions, makeGateway, type RunningGateway } from "./gateway.ts";
export { sandboxFrom } from "./promises.ts";
export { harnesses, harnessesHere } from "./registry.ts";
export { type DockerOptions, makeDockerSandbox } from "./sandbox/docker.ts";
export type { Sandbox, SandboxProcess } from "./sandbox/sandbox.ts";
export { sandboxedHarness } from "./sandbox/sandboxed.ts";
