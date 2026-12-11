# Noeros

The terminal agent lives in `cli/`. The SDK workspace is under `noeros/`,
and its packages use `@noeros/*`.
Saved graphs keep their original `z1.*` node IDs. New local state uses
`.noeros/`. Existing `.z1/` data moves when the runtime opens it.

## Start the terminal agent

```sh
pnpm install --frozen-lockfile
pnpm build
pnpm noeros
```

Launch from another working directory with the absolute path to `cli/noeros`
on POSIX or `noeros.cmd` on Windows. See the [CLI guide](cli/README.md) for
models, tools, browser setup, and checkpoints.

## What is Noeros?

Noeros is an agent runtime built as a **graph of executable nodes** instead of a chat
loop. A model provider, a tool call, filesystem access, the prompt itself, and the
agent loop are all modules with declared inputs and outputs. A workflow is
assembled, not prompted.

The runtime is small and durable: every node execution is a checkpoint in an
append-only journal, a run can resume after a crash, a fork is a pointer rather
than a copy, and approvals are data on the node rather than a global switch.

```
chat / CLI / canvas
        │
        ▼
   graph template ──► executor ──► nodes
                                      │
                    journal ◄─────────┤
                    branches ◄────────┤
                    services ◄────────┘ (llm · fs · tools)
                                      │
                                      ▼
                               worker modules
```

## Why

- **Everything is a module.** Nodes, services, providers and graph templates are
  packages with manifests. Third-party code is installed with an explicit grant,
  runs in a child process, and reports every capability call back to the host.
- **A graph run is the primitive.** The agent loop is a graph you can read, diff
  and fork — not hidden control flow.
- **The prompt is a graph.** Sections are nodes, the stack is a node, and the
  rendered hash is journaled, so the prompt behind any branch is reproducible.
- **Memory is the run tree.** Ancestors, siblings and recent steps become a
  context envelope; a sibling records what was tried, not what is true.
- **Approvals are per node.** `auto`, `ask`, `deny`, with runtime escalation as a
  separate decision. A paused run is persisted, not a parked process.

## Architecture

```text
chat / CLI / canvas
  → graph template
    → executor
      → nodes
        ├── run journal      append-only, resume, fork
        ├── branch memory    ancestors, siblings, recent steps
        └── services         llm · fs · tools
              └── worker module → capability broker → nodes
```

The executor is the only component that schedules work. Everything it touches —
a node, a service, a provider, a prompt section, a graph template — is resolved
from a module or a config entry, never imported by the CLI directly.

## Quick start

Requires **Node.js 24.9+** and **pnpm 11**.

```bash
pnpm install
pnpm -C noeros build                 # typecheck every package
pnpm -C noeros test

# run the agent loop with the deterministic mock model
pnpm noeros run --template agent.loop --message '[[tool:echo]] hi'

# canvas from one process
pnpm noeros:canvas:build
pnpm noeros studio
```

## Providers

Noeros talks to any OpenAI-compatible `/chat/completions` endpoint. A run selects a
model as `--model <provider>/<model>`; without `--live` it uses the mock.

```bash
# OpenAI
export OPENAI_API_KEY=sk-...
pnpm noeros run --template agent.loop --live \
  --model openai/gpt-4.1-mini --message 'hello'

# a local server (Ollama, vLLM, LM Studio): override the base URL
export OPENAI_API_KEY=local
export Z1_OPENAI_BASE_URL=http://127.0.0.1:11434/v1
pnpm noeros run --template agent.loop --live \
  --model openai/qwen3 --message 'hello'

# River is just another OpenAI-compatible endpoint
export RIVER_API_KEY=...
pnpm noeros run --template agent.loop --live \
  --model river/deepseek-ai/DeepSeek-V4.1-Flash --message 'hello'
```

The model string is passed through, so use any model your key can access. A new
provider is data, not code — add it to `noeros.config.json` (existing `z1.config.json` files still work):

```json
{
  "providers": [
    {
      "id": "local",
      "envKey": "LOCAL_API_KEY",
      "baseURL": "http://127.0.0.1:11434/v1"
    }
  ]
}
```

then run with `--model local/qwen3`. `Z1_<ID>_BASE_URL` overrides a provider's
base URL. Rate limits are retried with backoff; tune the budget with
`Z1_LLM_RETRY_ATTEMPTS`, `Z1_LLM_RETRY_BASE_MS` and `Z1_LLM_RETRY_MAX_MS`.

## Commands

| Command | What it does |
| --- | --- |
| `noeros run --template <id>` | run a graph template without a graph file |
| `noeros run <graph.json>` | run a graph document |
| `noeros tree` / `noeros fork` | inspect the run tree, fork a branch |
| `noeros memory context <run>` | print the branch-tree context envelope |
| `noeros module propose/approve/list` | review and install executable modules |
| `noeros cassette export <run>` | turn a recorded run into a replayable file |
| `noeros eval <cases.json>` | run a task suite and report pass rate, steps, tokens |
| `noeros serve` | headless WebSocket server |
| `noeros studio` | server + built canvas in one process |

## Measuring a change

Every model turn is journaled (`llm.request` / `llm.response`; payloads live in
the journal's blob table and the event keeps the hash). That makes a run
replayable and a change measurable:

```bash
noeros run --template agent.loop --message "..."        # journaled as usual
noeros cassette export <runId> -o case.jsonl            # portable, no keys
noeros eval noeros/examples/eval/smoke.json --cassette case.jsonl --json
```

`noeros eval` runs each case through the real `run` path in its own directory and
reports status, loop steps, tool calls and errors, tokens and wall time. It has
no model-based judge: assertions are `outputContains`, `outputMatches`, file
contents, a command's exit code, and step/tool-error budgets. `Z1_RECORD_LLM`
selects `full`, `hashes` or `off`.

## The node contract

```ts
export const chat = defineNode({
  id: 'z1.llm.chat',
  version: '1.0.0',
  category: 'llm',
  config: z.object({ system: z.string().optional() }),
  inputs: [
    dataPort('messages', z.array(messageSchema)),
    flowPort('in', { required: false }),
  ],
  outputs: [dataPort('text', z.string()), flowPort('out')],
  async execute(ctx) {
    const result = await ctx.llm.chat(
      { model: ctx.config.model, messages: ctx.inputs.messages },
      (delta) => ctx.emit('text', delta.text),
    )
    return { text: result.message.content, out: true }
  },
})
```

Data ports are pulled from cache; flow edges order side effects. Cycles live only
inside `flow.loop`, `flow.map` or a subgraph. Nested runs carry an iteration label,
so a fork inside a loop replays only the earlier iterations.

## What is in the repo

| Path | Contents |
| --- | --- |
| `noeros/packages/node`, `graph`, `runtime` | the kernel: contract, document, executor |
| `noeros/packages/nodes` | core, flow, llm, tool and prompt nodes |
| `noeros/packages/prompt` | sections, role presets, stacking and hashing |
| `noeros/packages/journal` | SQLite run journal, forks, blobs |
| `noeros/packages/memory`, `agent` | branch context and the agent loop as a graph |
| `noeros/packages/module`, `node-host` | executable modules and the worker sandbox |
| `noeros/packages/provider`, `template`, `bootstrap` | providers, templates, one runtime |
| `noeros/packages/protocol`, `server` | JSON-RPC over WebSocket and the headless server |
| `noeros/apps/cli`, `canvas` | the `noeros` command and the React Flow canvas |

## Status

**Early.** The graph engine, journal, resume, approvals, forks, prompt nodes,
sandboxed modules, server and canvas are implemented and tested.

Not in this repository:

- **concrete tools** — they live in a separate `noeros-tools` repository; the
  SDK keeps only the tools service contract and brokered capabilities;
- **editor integration** — the canvas is a standalone app for now;
- **OS-level sandboxing** for untrusted modules — Node's permission model is not
  a network boundary, which is documented in `noeros/packages/node-host/README.md`.

## Documentation

- [`noeros/SPEC.md`](noeros/SPEC.md) — node, graph, executor, journal and module contracts
- [`noeros/TASKS.md`](noeros/TASKS.md) — what was built, milestone by milestone
- [`noeros/README.md`](noeros/README.md) — service modules and the trust boundary
- [`NOTICE.md`](NOTICE.md) — fork provenance and what changed upstream

## Licence

MIT. z1 additions are Copyright (c) 2026 z1 contributors; the upstream
DeepSeek Harness notice is retained in [LICENSE](LICENSE). Third-party
components are listed in [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md), and
the fork is described in [NOTICE.md](NOTICE.md).
