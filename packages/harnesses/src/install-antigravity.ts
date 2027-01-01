import { createHash } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, rename, writeFile } from "node:fs/promises";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import { inflateRawSync } from "node:zlib";
import { ANTIGRAVITY_FILE, ANTIGRAVITY_VERSION } from "./antigravity-binary.ts";

/**
 * Google ships its harness only inside a Python package. This takes the program out of the official
 * wheel, checked against the hash PyPI published for this version. Python is not needed.
 */
const wheels: Record<string, { path: string; sha256: string }> = {
  "darwin-arm64": {
    path: "71/60/d276f00361ddedb6f9d3f2618775a909acff006279fb7bc6a64e23c75fcf/google_antigravity-0.1.24-py3-none-macosx_11_0_arm64.whl",
    sha256: "9c359bfa7b752ad3417da1a455a114dca643d02bdea7281e8de8d0d0f44c9cca",
  },
  "darwin-x64": {
    path: "32/e5/23dca5b02fe92b5e4b2516ee41b1fd762de501d931aff2be6893472d60a4/google_antigravity-0.1.24-py3-none-macosx_11_0_x86_64.whl",
    sha256: "ff368c84cc712b822c87dd2ac99b8fac47716c44ffa39bd1caf823e62f00a18f",
  },
  "linux-arm64": {
    path: "3d/2b/8ae68143e638cd7ac4db9824cc9b0fb6036b2ad92f8a15c4467602d53dfd/google_antigravity-0.1.24-py3-none-manylinux_2_17_aarch64.musllinux_1_1_aarch64.whl",
    sha256: "55c95c04b00c417667d37a000931638c23479d0f1fa0fbe6e89abb8c60057cda",
  },
  "linux-x64": {
    path: "bc/4f/c697485a4fabffd38947eab670485fbcf7e24add178a64c6982f72c4708a/google_antigravity-0.1.24-py3-none-manylinux_2_17_x86_64.musllinux_1_1_x86_64.whl",
    sha256: "678c5c56a4efa8d94b90df808a93b339cf3ead498b01898272d5833c8c9ad13f",
  },
};

const target =
  process.argv[2] ?? process.env.ANTIGRAVITY_BINARY ?? join(homedir(), ANTIGRAVITY_FILE);
const platform = `${process.platform}-${process.arch}`;
if (existsSync(target)) {
  console.log(`Antigravity ${ANTIGRAVITY_VERSION} is already at ${target}`);
} else {
  const wheel = wheels[platform];
  if (!wheel) throw new Error(`Antigravity has no build for ${platform}.`);
  const response = await fetch(`https://files.pythonhosted.org/packages/${wheel.path}`);
  if (!response.ok) throw new Error(`PyPI answered ${response.status}.`);
  const archive = Buffer.from(await response.arrayBuffer());
  const hash = createHash("sha256").update(archive).digest("hex");
  if (hash !== wheel.sha256) throw new Error(`Wrong hash for ${wheel.path}: ${hash}`);
  await mkdir(dirname(target), { recursive: true });
  await writeFile(`${target}.part`, unzipOne(archive, "google/antigravity/bin/localharness"));
  await chmod(`${target}.part`, 0o755);
  await rename(`${target}.part`, target);
  console.log(`Antigravity ${ANTIGRAVITY_VERSION} is at ${target}`);
}

function unzipOne(zip: Buffer, wanted: string): Buffer {
  const end = zip.lastIndexOf(Buffer.from("PK\x05\x06", "latin1"));
  let at = zip.readUInt32LE(end + 16);
  for (let left = zip.readUInt16LE(end + 10); left > 0; left--) {
    const nameLength = zip.readUInt16LE(at + 28);
    if (zip.toString("utf8", at + 46, at + 46 + nameLength) === wanted) {
      const packed = zip.readUInt32LE(at + 20);
      const header = zip.readUInt32LE(at + 42);
      const start = header + 30 + zip.readUInt16LE(header + 26) + zip.readUInt16LE(header + 28);
      const data = zip.subarray(start, start + packed);
      return zip.readUInt16LE(at + 10) === 0 ? data : inflateRawSync(data);
    }
    at += 46 + nameLength + zip.readUInt16LE(at + 30) + zip.readUInt16LE(at + 32);
  }
  throw new Error(`${wanted} is not in the wheel.`);
}
