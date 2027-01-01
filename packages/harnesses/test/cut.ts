import net from "node:net";

const MOMENTS = ["before its body", "in its body", "right after its body"] as const;

/** Sends a request and leaves: before its body, in the middle of it, or as soon as all of it is sent. */
function cutOne(url: string, headers: string[], body: string, moment: number, ms: number) {
  const { hostname, port, pathname } = new URL(url);
  const head = [
    `POST ${pathname} HTTP/1.1`,
    `host: ${hostname}:${port}`,
    "content-type: application/json",
    `content-length: ${Buffer.byteLength(body)}`,
    ...headers,
  ];
  const part = [0, body.length / 2, body.length][moment] ?? 0;
  return new Promise<void>((done) => {
    const socket = net.connect(Number(port), hostname);
    socket.on("error", () => {});
    socket.on("close", () => done());
    socket.resume();
    socket.write(`${head.join("\r\n")}\r\n\r\n${body.slice(0, part)}`, () =>
      setTimeout(() => socket.destroy(), ms),
    );
  });
}

/** Many of them, twenty at a time, each after another wait of 0 to 6 ms. */
export async function cutMany(url: string, body: object, headers: string[] = [], count = 210) {
  // Long enough to arrive in several pieces.
  const text = JSON.stringify({ ...body, filling: "x".repeat(200_000) });
  for (let sent = 0; sent < count; sent += 20)
    await Promise.all(
      Array.from({ length: 20 }, (_, index) =>
        cutOne(url, headers, text, (sent + index) % MOMENTS.length, index % 7),
      ),
    );
}
