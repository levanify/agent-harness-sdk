# Workbench

One app on all five SDKs. You talk on the left, to Claude, GPT or Gemini. On the right is what they work on: files in [Office](https://github.com/levanify/agent-office-sdk), drafts in [Sites](https://github.com/levanify/agent-sites-sdk), what [Memory](https://github.com/levanify/agent-memory-sdk) knows about you, and what the company's [Brain](https://github.com/levanify/agent-brain-sdk) knows. Each harness reaches all four through the same connections, and what it makes appears on the right by itself.

![Gemini made a deck, with its numbers linked to a spreadsheet that Claude made](../../docs/images/workbench.jpg)

## Start

You need Docker (for Office's database), Node 22.19 or later, pnpm, and at least one of Claude Code, Codex and `agy`, signed in. Memory and Brain use `claude -p` with Haiku to sort what they are given. Set `AGENT_MEMORY_LLM` and `AGENT_BRAIN_LLM` to use something else.

Put Office, Sites, Memory and Brain next to this repository and build them. Office also needs Bun 1.5.0.

```bash
for name in office sites memory brain; do git clone https://github.com/levanify/agent-$name-sdk.git ../agent-$name-sdk; done
```

```bash
for name in sites memory brain; do (cd ../agent-$name-sdk && pnpm install && pnpm build); done
```

```bash
cd ../agent-office-sdk && bun install --frozen-lockfile && bun --bun run --filter @office/app build && bun --no-env-file --no-install packaging/packages.mjs
```

For newer versions later, run `git pull` in each of the four, build them again, and run `pnpm install` here.

Then, after `pnpm install` in this repository:

```bash
cd examples/workbench && pnpm install && pnpm start
```

Open http://localhost:5180. It uses ports 5180 to 5187, and starts its own copy of every service, so it does not touch others that you run. The company in Brain, Halden Bikes, is made up.

Everything is kept in `.data`, and Office's files in the Docker container `harness-workbench-db`. To start over, stop it and remove both:

```bash
rm -rf .data && docker rm -fv harness-workbench-db
```

## Try

1. "Look up what our company knows about the spring campaign and make a budget spreadsheet from it."
2. Click a cell, switch to another model, and say "Raise this to 7,500 and keep the total the same." It knows which cell you mean.
3. "I always want headings in sentence case, and I'm away every Friday." Then start a new conversation with another model and ask for slides.
4. Add a picture and ask for a site in its colours.

## How it fits together

- [`server/host.ts`](server/host.ts) is what makes the five one app. The workbench has the people, so it signs who somebody is, and Office, Sites, Memory, Brain and the harness trust that. None has accounts of its own. For the assistant it signs a second identity, "Assistant", with only what it may do: it can draft sites but not publish them.
- [`server/main.ts`](server/main.ts) runs the harness server inside itself. It gets a short-lived pass for the four services when a turn needs one, so no keys are stored. Conversations are made with `approval: "auto"`, so nobody is asked before a tool runs.
- Messages pass through it, so that Memory can add what it knows as `context`, and hears afterwards what was said. Turns that use Brain are not passed on: a copy of what the company knows would grow old in Memory, and the model would trust it instead of looking.
- What you have open or selected goes into `context` too, from [`web/work.ts`](web/work.ts).
- Drafts are shown from an address of their own, because an agent wrote them.

This is an example for one person on one computer. It has no sign-in, and whoever can open the page can use your subscriptions.
