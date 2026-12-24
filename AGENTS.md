# Working in this repository

Read `docs/design.md` first, and `docs/extending.md` before you add anything. `packages/core/src/contracts.ts` and `ports.ts` are the source of truth
for types and behaviour; do not fork a type that is defined there.

- Behaviour belongs in the engine, with a test in `packages/core/test/rules.test.ts`. An adapter only translates. If two adapters need the same code to
  act alike, it is in the wrong place.
- `packages/core` and `packages/client` use web APIs only. The linter checks it.
- No real key or MCP header may reach a harness, a log, an event or an error message.
- What a harness does wrong is handled in its adapter, with a comment that says what it does.
- A change to an adapter must pass `packages/harnesses/test/conformance.ts` for all three. Test
  against the real program and a scripted model, not a fake of the program.
- Read what a program sends with the schemas in its `*-protocol.ts`, never with a cast or `any`.
- Harness versions are pinned, except `agy`, which is whatever the user has installed. Read `docs/research/` before you raise one, and rerun everything.
- Expected failures are `HarnessError` with a message that says what to do next.
- A released step in `sqlite.ts` never changes. Add one.
- Trust internal types. Validate where data enters: HTTP, a harness's output, a sandbox.
- Comments say why, not what. No dead code, no speculative options.
- Import files with their `.ts` extension. No enums or parameter properties: Node runs the source.

Commands: `pnpm check`, `pnpm test`, `pnpm test:sandbox`, `pnpm typecheck`, `pnpm lint`,
`pnpm format`, `pnpm start`, `pnpm chat`.

On a Mac, `pnpm test` leaves out the tests that start the labs' programs, because those may open the
user's keychain. Run them in Docker with `pnpm test:sandbox`. Set `HARNESS_TEST_KEYCHAIN=1` to run
them outside only when the person whose keychain it is has said so.

Tests that need something: `HARNESS_TEST_SIBLINGS` (real Office, Sites and Memory servers) and
`HARNESS_TEST_LIVE` (real models on this machine's logins). Both files say how.
