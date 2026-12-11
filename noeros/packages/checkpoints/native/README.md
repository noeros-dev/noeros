# Native checkpoint store

Z1 uses this executable to store tool history and file states. The executable accepts an absolute path to a dedicated local store and one JSON request on stdin. It writes one JSON response to stdout. Errors produce a nonzero exit code and a message on stderr.

| Operation | Request fields | Response |
| --- | --- | --- |
| `init` | Creates a store at a new directory path. | Empty object |
| `append` | `stream`, `expected` (current checkpoint ID or explicit `null` for an empty stream), `step`, `changes`. With `workspace`, pass an absolute source path, an empty `changes` array, and optional workspace-relative `excluded` paths. | Object with a `checkpoint` ID |
| `head` | `stream` | Latest checkpoint ID or `null` for an empty stream |
| `log` | `stream`, `limit`, optional `summary` | Newest-first records. Summary output contains checkpoint ID, title, snapshot availability, tool names and file gaps. |
| `readFile` | `checkpoint`, `path` | Base64 file contents or `null` when absent |
| `planFork` | `source` stream, `checkpoint` | Source head, context IDs, and a bounded list of outcomes from later steps |
| `fork` | `source`, `checkpoint`, `expected` source head, new `stream`, absolute `parent` directory, and Z1 branch `metadata` | Object with the new `workspace` path |

A step contains a `contextId` assigned by Z1 and an ordered `tools` array. Each tool event contains its `name`, `arguments`, and an `outcome` with a `kind` (`result` or `error`) and a `value`. The store accepts file changes as `write` with Base64 `content` and optional `executable`, or `remove`. Both use a relative slash-separated `path`.

One Git commit contains the step metadata and the resulting file tree. Identical files and trees share objects. Each stream has its own ref. The ref advances after the objects are stored, provided it still has the expected checkpoint. The store is a dedicated bare repository. Forking creates a new directory and publishes the new ref after the files and branch metadata have been written.

## SDK integration

Run `cargo build --locked --release` in this directory. The SDK detects that build automatically in a source checkout. A packaged deployment can place the executable next to the Z1 executable or set `Z1_CHECKPOINT_STORE_BIN` to an absolute path. `Z1_CHECKPOINTS=0` disables checkpointing for the process.

Z1 saves the loop transcript of each completed tool group in the run journal. It appends a named checkpoint to `.noeros/checkpoints/history.git` when the batch reaches five calls at a group boundary. Any remaining calls are saved at the end of the turn if their group completed. Checkpoint management calls are excluded from the count. The context ID points to the last included group's journal event. Checkpoints from successive CLI turns share a stream for the same session. Runs without a session ID use separate streams.

Each new step attempts to snapshot the workspace's regular files, including files the agent has not edited. Capture honors local ignore rules and skips `.git`, `.noeros`, tool runtime directories named `.runtime`, dependency directories named `node_modules`, `.env` files, nested repositories, and configured Z1 storage paths. Empty directories are omitted. Unsupported entries or limits of 16 MiB per file, 64 MiB per snapshot, and 10,000 entries fall back to recorded file changes and add a `fileGaps` entry. A fork requires a checkpoint with a complete snapshot of the captured scope.

Run `cargo test --locked` to exercise the executable across processes. Run the SDK checkpoint history integration test with `Z1_CHECKPOINT_STORE_BIN` set to the built binary to exercise a complete agent turn.

## Opening a branch through the SDK

`runtime.forkCheckpoint({ source: { sessionId }, checkpoint, reason, model })` opens a branch in a new directory. A run without a session ID can be selected with `source: { runId }`. Z1 stores the reason and handoff in the branch's `.noeros/branch.json`. When a model is supplied, it can summarize the later events. Z1 can also use a bounded excerpt of recorded outcomes.

Pass the result's `runtimeConfig` to `createRuntime` and the branch's `sessionId` as `hookContext.sessionId` when starting a run. For its first graph, pass `restoredContext` to `buildAgentGraph`. The agent loop starts from the recorded system message and transcript, then receives the handoff and the new user input. `runtime.reopenCheckpointBranch(workspace)` can recover this starting point from the source runtime after a restart.

The terminal launcher uses these operations for `/checkpoints`, `/branches`, and the agent's `checkpoint` tool. The branch record also preserves continuation text and the original conversation ID when supplied by the launcher.
