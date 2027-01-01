# Working in this repository

Read `docs/design.md` for the reasons, and `docs/extending.md` before you add a harness, a key, a setting or a database.
`packages/core/src/contracts.ts` and `ports.ts` say what the types are and mean. Do not make a second version of a type from there.

## Commands

| Command                       | What it does                                                                                    |
| ----------------------------- | ----------------------------------------------------------------------------------------------- |
| `pnpm check`                  | Decides whether a change is done: the standard, lint and format, types, tests. CI runs the same |
| `pnpm vitest run <file>`      | One test file, while you work                                                                   |
| `pnpm bench`                  | After a change to the handoff: what does the next model still know? No model is called          |
| `pnpm format`                 | Formats, and fixes what is safe to fix                                                          |
| `pnpm test:sandbox`           | Builds the image and runs the real harness programs in Docker                                   |
| `pnpm start`, `pnpm chat`     | The server, and the example chat in front of it                                                 |
| `docker build -t harness .`   | The server as an image. Never publish it: it has Claude Code in it                              |
| `scripts/package.sh <folder>` | Makes the files of a release, installs them in that folder and starts the server once           |

On a Mac, the tests leave out the labs' own programs, because those may open the user's keychain. Run them with
`pnpm test:sandbox`. Set `HARNESS_TEST_KEYCHAIN=1` to run them outside Docker only when the person whose keychain it is has said so.
The tests of the server use a Postgres that is built in. With `TEST_DATABASE_URL=postgres://...` they use a server, where calls
really run at the same moment, so do that after a change to `store.ts` or `vault.ts`. CI does both.

The browser tests use Google Chrome, or the browser that `CHROMIUM` names. `RANDOM_RUNS=50` tries 50 times as many random cases.

## Where things go

<!-- map: made from standard.json by `node scripts/standard.mjs --write` -->

| Path                                            | Kind     | Holds                                                     |
| ----------------------------------------------- | -------- | --------------------------------------------------------- |
| `packages/core/src/contracts.ts`                | data     | the words that every part shares                          |
| `packages/core/src/errors.ts`                   | data     | what can go wrong, as values                              |
| `packages/core/src/api.ts`                      | data     | what goes over HTTP                                       |
| `packages/core/src/ports.ts`                    | data     | what programs with promises give the engine               |
| `packages/core/src/events.ts`                   | rules    | what an event does to an item                             |
| `packages/core/src/view.ts`                     | rules    | a conversation as a page shows it                         |
| `packages/core/src/models.ts`                   | rules    | the models and who runs them                              |
| `packages/core/src/policy.ts`                   | rules    | which tools run without a question                        |
| `packages/core/src/handoff.ts`                  | rules    | what the next harness is told                             |
| `packages/core/src/results.ts`                  | rules    | how a turn ended, in words                                |
| `packages/core/src/promises.ts`                 | runtime  | the engine for programs with promises                     |
| `packages/core/src/index.ts`                    | index    | what programs with promises import                        |
| `packages/core/src/effect.ts`                   | index    | what programs on Effect import                            |
| `packages/core/src/pages.ts`                    | index    | what pages import                                         |
| `packages/core/src/`                            | services | conversations, turns and sessions                         |
| `packages/harnesses/src/errors.ts`              | data     | what can go wrong between us and a program                |
| `packages/harnesses/src/antigravity-binary.ts`  | data     | which version of Google's program                         |
| `packages/harnesses/src/settings.ts`            | settings | what programs take from the environment                   |
| `packages/harnesses/src/promises.ts`            | runtime  | the harnesses for programs with promises                  |
| `packages/harnesses/src/index.ts`               | index    | what programs with promises import                        |
| `packages/harnesses/src/effect.ts`              | index    | what programs on Effect import                            |
| `packages/harnesses/src/sandbox/worker.ts`      | start    | the program inside a sandbox                              |
| `packages/harnesses/src/install-antigravity.ts` | script   | the command that fetches Google's program                 |
| `packages/harnesses/src/`                       | services | what one lab's program says, the gateway and the sandbox  |
| `packages/server/src/bodies.ts`                 | data     | what HTTP lets in, and its limits                         |
| `packages/server/src/names.ts`                  | data     | the endpoints, and what Agent Access calls them           |
| `packages/server/src/people.ts`                 | rules    | who may do what                                           |
| `packages/server/src/prices.ts`                 | data     | what a turn on shared keys costs                          |
| `packages/server/src/settings.ts`               | settings | everything that the server is told from outside           |
| `packages/server/src/asking.ts`                 | actions  | who asks, whether they may, and what is reported          |
| `packages/server/src/endpoints.ts`              | actions  | what each endpoint does                                   |
| `packages/server/src/app.ts`                    | edge     | the endpoints over HTTP                                   |
| `packages/server/src/live.ts`                   | start    | which services belong together                            |
| `packages/server/src/main.ts`                   | start    | the start of the server                                   |
| `packages/server/src/promises.ts`               | runtime  | the server for programs with promises                     |
| `packages/server/src/index.ts`                  | index    | what programs with promises import                        |
| `packages/server/src/effect.ts`                 | index    | what programs on Effect import                            |
| `packages/server/src/`                          | services | storage, keys, products, credits and what the engine asks |
| `packages/client/src/calls.ts`                  | client   | the client for programs on Effect                         |
| `packages/client/src/effect.ts`                 | index    | what programs on Effect import                            |
| `packages/client/src/requests.ts`               | client   | the calls of the server, for pages too                    |
| `packages/client/src/`                          | pages    | the client for browsers, and its hooks                    |
| `examples/`                                     | script   | programs that use this                                    |
| `evals/`                                        | script   | how much the next model still knows                       |
| `scripts/`                                      | script   | commands for who works on this                            |

| Stays without Effect              | Why                                                                       |
| --------------------------------- | ------------------------------------------------------------------------- |
| `packages/client/src/requests.ts` | pages load it, and they should not have to load Effect for a few requests |

| Kind     | What it is                                                                         | May import                                   |
| -------- | ---------------------------------------------------------------------------------- | -------------------------------------------- |
| data     | schemas, IDs and errors                                                            | data                                         |
| rules    | product logic and calculations, as plain functions                                 | rules, data                                  |
| runtime  | the one bridge between promises and Effect, and the public functions with promises | everything                                   |
| index    | what a package shows to others: only export lines                                  | what it shows                                |
| services | rights, transactions, jobs and calls to other systems                              | services, rules, data, settings              |
| settings | what the program is told from outside, read once with Config                       | settings, data                               |
| start    | starts the program and puts all services together                                  | everything                                   |
| script   | tools for the people and agents who work here                                      | everything                                   |
| actions  | one definition for each thing that an agent or a program can do                    | actions, services, rules, data               |
| edge     | MCP, HTTP and commands: takes a call and gives it to an action                     | edge, actions, data, settings, views, client |
| client   | what other programs import to call the product                                     | client, rules, data                          |
| pages    | what runs in a browser                                                             | pages, client, rules, data                   |

<!-- /map -->

| You change                                | It goes in                                         | Prove it in                                                  |
| ----------------------------------------- | -------------------------------------------------- | ------------------------------------------------------------ |
| A type that others see                    | `packages/core/src/contracts.ts`, `api.ts`         | the compiler lists who has to decide                         |
| How a turn behaves                        | `engine.ts`, `run.ts`, `turn.ts` in `core/src`     | `packages/core/test/rules.test.ts`, `random.test.ts`         |
| Whether a tool call needs an answer       | `packages/core/src/policy.ts`                      | `packages/core/test/approvals.test.ts`                       |
| What the next harness is told             | `packages/core/src/handoff.ts`                     | `packages/core/test/handoff.test.ts`                         |
| What one lab's program says or does wrong | its adapter and `*-protocol.ts` in `harnesses/src` | `packages/harnesses/test/conformance.ts`                     |
| What may leave through the gateway        | `packages/harnesses/src/gateway.ts`                | `packages/harnesses/test/gateway.test.ts`                    |
| The sandbox                               | `packages/harnesses/src/sandbox/`, `sandbox/`      | `packages/harnesses/test/sandbox/`                           |
| An endpoint                               | `packages/server/src/app.ts`, `actions.ts`         | an example in `packages/server/test/endpoints.test.ts`       |
| Who may open what                         | `packages/server/src/people.ts`                    | `packages/server/test/endpoints.test.ts`, `people.test.ts`   |
| Agent Kit and other products              | `packages/server/src/products.ts`                  | `packages/server/test/products.test.ts`                      |
| The database                              | a new step in `packages/server/src/database.ts`    | `packages/server/test/store.test.ts`, `store-contract.ts`    |
| A setting of the server                   | `packages/server/src/main.ts`, `.env.example`      | `packages/server/test/main.test.ts`                          |
| The browser client and its hooks          | `packages/client/src/`                             | `packages/server/test/client.test.ts`, `examples/chat/test/` |

Every endpoint, exported function and command is in `catalogue.json` with the tests that prove it.

## Rules

| Rule                                                                                              | Enforced by                                             |
| ------------------------------------------------------------------------------------------------- | ------------------------------------------------------- |
| `core` uses no other package of ours, `client` and `harnesses` only `core`, `server` not `client` | lint: `noRestrictedImports`                             |
| `core` and `client` use web APIs only                                                             | lint: `noNodejsModules`                                 |
| Only `turn.ts` asks the policy. Only `process.ts` and `docker.ts` start programs                  | lint: `noRestrictedImports`                             |
| Only `store.ts` writes conversations, and only `vault.ts` secrets                                 | lint: `noRestrictedImports` on `@agent-kit/database`    |
| What is written because of what was read has a lock. Nothing else is waited for inside            | `store-contract.ts`, `store.test.ts` with calls at once |
| Settings come from the environment in `main.ts` only                                              | lint: `noProcessEnv`                                    |
| No `any`, no lost promise, no import cycle, no forgotten case                                     | lint, and `scripts/standard.mjs --prove`                |
| A tool runs only when the policy or the user allows it                                            | `approvals.test.ts`, `random.test.ts`, `conformance.ts` |
| Whoever may not open something gets the same answer as when it is not there                       | `endpoints.test.ts`                                     |
| A conversation reaches a product only while that works for its organization                       | `products.test.ts`                                      |
| Agent Access hears of every call of an agent, with ids and no text                                | `endpoints.test.ts`                                     |
| No real key reaches a harness, its files or a reply                                               | `conformance.ts`, `gateway.test.ts`, `server.test.ts`   |
| A released step of the database never changes                                                     | `store.test.ts` with their hashes                       |
| Every endpoint, function and command has a test                                                   | `repository.test.ts` with `catalogue.json`              |
| One version everywhere, with an entry in `CHANGELOG.md`                                           | `repository.test.ts`                                    |

## Judgment

- Behaviour belongs in the engine. An adapter only translates. If two adapters need the same code to act alike, it is in the wrong place.
- Test an adapter against the real program and a scripted model, not against a fake of the program. No test calls a real model by itself.
- Read what a program sends with the schemas in its `*-protocol.ts`, never with a cast.
- No real key or MCP header may reach a harness, a log, an event or an error message.
- Harness versions are pinned, except `agy`. Read `docs/research/` before you raise one, and run everything again.
- An expected failure is a typed error of `packages/core/src/errors.ts` whose message says what to do next. Programs with promises get it as a `HarnessError`.
- Trust our own types. Check data where it enters: HTTP, the output of a program, a sandbox.
- Comments say why, not what. No dead code, and no options that nobody asked for.
- For a bug, commit the test that fails first, then the fix.
- When a test or a rule looks wrong, or after three tries that failed, stop and say so in the pull request. Do not change the check.
