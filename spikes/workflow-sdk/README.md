# Spike: Workflow SDK as the task engine

This spike tests whether the Workflow SDK (`vercel/workflow`) with `@workflow/world-local` can run a Zoo task turn durably inside extension host processes. It is not production code and is not part of the pnpm workspace.

## What it runs

`workflows/agent-turn.ts` is one task turn:

1. Step `callModel` (turn 1). A scripted handler yields Zoo `ApiStreamChunk` values. The step forwards text to the `tokens` stream and returns a tool call.
2. Hook `approve:<taskId>:call_1`. The run waits for an approval.
3. Step `runTool`. It writes `hello.txt` in the workspace.
4. Step `callModel` (turn 2). It returns the final text.

`host.mjs` is one simulated extension host. It opens the shared SQLite world with `recoverActiveRuns: false`, registers an in-process handler, and holds a lease per task. The lease is a Unix socket. The OS closes it when the process exits. The same socket carries hook resumes from other hosts to the owner.

`run-spike.mjs` forks hosts on one data directory and runs the experiments.

## Run it

```bash
npm install
node build.mjs
PORT=39999 node run-spike.mjs      # all experiments
PORT=39999 node run-spike.mjs 5    # one experiment
```

`PORT` skips a per-step `lsof` call in the SDK. See finding 1. To run without `PORT`, apply the upstream fix that the timing results used:

```bash
patch -p1 < patches/workflow-core-5.10.1-get-port-lazy.patch
```

E8 and M1 come from separate scripts. Their recorded output is in `extra-results.json`:

```bash
node --no-warnings two-extensions.mjs
node --no-warnings --expose-gc mem-probe.mjs
```

## Results

Node 22.23.4, macOS, machine load average about 30 on 14 cores.

| #   | Experiment                                                                         | Result                                                                                                                                                                                                                                                                                               |
| --- | ---------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| E1  | `node:sqlite` available                                                            | Pass                                                                                                                                                                                                                                                                                                 |
| E2  | Happy path and token streaming                                                     | Pass. Run 808 ms, of which about 700 ms is scripted model output. Tokens reach the reader 1 to 5 ms after the write, before the step ends.                                                                                                                                                           |
| E3  | Window B resumes the hook directly                                                 | The rest of the run (tool and turn 2) executes in B, not in the owner A.                                                                                                                                                                                                                             |
| E4  | Window B sends the resume to the owner over the lease socket                       | Pass. The tool and turn 2 run in A.                                                                                                                                                                                                                                                                  |
| E5  | A is killed inside `runTool`, B recovers                                           | Pass. Recovery took 431 ms. Turn 1 is not sent to the model again. `runTool` starts twice (A, then B) and completes once.                                                                                                                                                                            |
| E6  | B tries to take the lease while A is alive                                         | Pass. B is refused, and B cannot recover the run.                                                                                                                                                                                                                                                    |
| E7  | B starts with default recovery while A runs the tool                               | Hazard reproduced. `runTool` runs in A and in B at the same time. The event log has two `step_started` events for the step. B then runs turn 2.                                                                                                                                                      |
| E8  | Two extensions in one process, each with its own world (`two-extensions.mjs`)      | Collision. The SDK keeps the active world in a process global. A run that "Zoo" started was stored in the other extension's database and delivered to its handler.                                                                                                                                   |
| M1  | Memory of the engine in one process (`mem-probe.mjs`, run with `node --expose-gc`) | Recorded in `extra-results.json`: bare Node 40 MB RSS, 140 MB after loading the SDK, 144 MB (heap 46 MB) after starting a world, and 155 MB (heap 54 MB) after five runs. Measured in plain Node, not in an extension host. This is the Workflow SDK's cost, not the cost of the kernel in ADR-0007. |

## Findings

1. **Per-step `lsof` call.** On each step the SDK resolves a dev-server port with `lsof` (`@workflow/core/dist/runtime/get-port-lazy.js`). It caches only a found port. Zoo listens on no TCP port, so the lookup runs on every step. On this machine it took 2 to 3 s per step, and the full run took 12 to 19 s. `PORT` skips the lookup, but `PORT` in the extension host would leak into every command Zoo starts. Upstream fixed this in vercel/workflow#5606 (PR #5760, merged 2026-12-11) with a 5 s cache for the "no port" answer. The internal npm registry serves only up to 5.10.1, which does not have the fix. With the fix applied by hand to `node_modules/@workflow/core/dist/runtime/get-port-lazy.js` (original kept as `.orig`), a run takes 1.7 to 2.1 s without `PORT`. The first step after 5 s idle still pays one `lsof` call.
2. **Steps run at least once.** A step that crashes runs again from the start (E5). Tool steps need an idempotency guard, for example a checkpoint before the side effect.
3. **Finished steps do not run again.** After a crash, replay reads the step result from the log. The model is not called again for a completed turn (E5).
4. **Token streaming works.** The stream channel delivers tokens while the step runs (E2).
5. **Resuming a hook moves execution to the caller.** Approvals from another window or channel must go to the lease owner (E3, E4).
6. **Default recovery is unsafe with several windows.** `recoverActiveRuns: false` and a lease per run are required (E7).
7. **Leases work.** A live owner keeps the lease. A crashed owner frees it, and another host can recover the run (E5, E6).
8. **Overhead is small.** With finding 1 avoided, the engine adds about 60 ms before the first step and less than 10 ms per later step. Host start takes 0.6 to 1.2 s.
9. **VS Code floor.** `node:sqlite` needs Node 22.13 or later. VS Code 1.100 ships Node 20.19, and VS Code 1.101 ships Node 22.15.1. Zoo would need `engines.vscode` at `^1.101.0` or later.

## Not tested

- The real VS Code extension host. The hosts are plain Node child processes, so the "windows" in every experiment are Node processes, not VS Code windows.
- A real Zoo provider. The model is a scripted generator with Zoo chunk types.
- Zoo's esbuild pipeline. The spike uses the SDK's own builder.
- Windows. The lease uses Unix sockets. Windows needs named pipes.
- Upgrading Zoo while a run is paused (workflow versioning).
- Child workflows for delegation.
- `npm audit` output. The install reports advisories that this spike did not review.

## Daemon spike: one engine for all windows

`daemon/` replaces the engine in each window with one daemon per user. The daemon runs the workflow engine and serves the Agent Host Protocol (AHP) 1.1 over a WebSocket with a connection token. Each window is a thin AHP client.

- `daemon/daemon.mjs`: single-instance lock (an exclusive SQLite transaction that the OS releases when the process exits), registration file `daemon.json`, AHP host built on the official reducers, action log for restart, `recoverActiveRuns: true`, idle shutdown.
- `daemon/zoo-client.mjs`: what a window runs. It finds the daemon or starts it detached, then connects with the official `AhpClient`.
- `workflows/zoo-turn.ts`: one turn. Steps send AHP actions straight to the host in the same process. Tool approval and client tool results are hooks. Each hook is registered (`getConflict()`) before the tool call is announced.
- `daemon/run-daemon-spike.mjs`: the experiments.

```bash
node build.mjs
node --no-warnings daemon/run-daemon-spike.mjs       # all
node --no-warnings daemon/start-for-vscode.mjs       # prints a chat.remoteAgentHosts entry
```

| #   | Experiment                                                                                 | Result                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                                  |
| --- | ------------------------------------------------------------------------------------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| D1  | Four windows start at once with no daemon                                                  | Pass. One daemon. Three extra daemons lost the lock and exited.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                         |
| D2  | Two windows share one task. Window B approves the tool                                     | Pass. Both windows end with identical chat state. The tool ran once. Turn took 1.5 to 3.2 s across runs (3.2 s in the last run, recorded in `daemon/daemon-results.json`, on a machine with a load average near 30). The daemon exited 3 s after the last window left and removed its registration.                                                                                                                                                                                                                                                     |
| D4  | Window A contributes a client tool                                                         | Pass. The call carries `contributor.clientId = window-A`. A completion sent by window B is rejected. Window A's completion resumes the run.                                                                                                                                                                                                                                                                                                                                                                                                             |
| D5  | Window A disconnects during its client tool                                                | Pass. After a 500 ms grace period the daemon fails the call with `cancelled`, and the turn ends with that failure.                                                                                                                                                                                                                                                                                                                                                                                                                                      |
| D6  | Daemon killed inside a tool step. A new window connects                                    | Pass. The new window starts a new daemon. It rebuilds chat state from the action log and recovers the run. Turn 1 is not sent to the model again. The tool step starts twice and completes once. Recovery took 4.7 to 5.8 s across runs, of which 3 s is the slow tool.                                                                                                                                                                                                                                                                                 |
| D8  | Memory                                                                                     | Daemon 171 to 178 MB RSS in `daemon/daemon-results.json`. Each window client adds 22 MB.                                                                                                                                                                                                                                                                                                                                                                                                                                                                |
| D9  | Two windows with different workspaces run turns at the same time                           | Pass. Each tool wrote only into its own session's working directory.                                                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| D10 | Stdio MCP servers (`daemon/mcp-instances.mjs`, probe server `daemon/mcp-probe-server.mjs`) | Pass, 12 checks. One instance per workspace, one shared instance for a `shared` server. Working directory, `PATH`, and `${env:…}` come from the window, not the daemon. Untrusted sessions are refused for MCP calls only. The spike does not gate commands or edits on trust, and the trust flag is sent by the client without a check. Servers that honor stdin close exit with the daemon. A server that ignores it is stopped on the next daemon start. Open: window B on the same workspace with a different environment gets window A's instance. |

All experiments also pass with `ZOO_DAEMON_RUNTIME="/Applications/Visual Studio Code.app/Contents/MacOS/Code"`. That starts the daemon on VS Code 1.146's own runtime (Electron 43.8.6, Node 24.22.1) with `ELECTRON_RUN_AS_NODE=1`, as an extension host would. The first attempt failed because the daemon imported `build.mjs`, which loads SWC's native binding, and that binding has no `darwin-universal` build. The daemon must not load build tooling at runtime.

Each session's working directory comes from `workingDirectories` in `createSession`. Tool steps resolve paths against it and refuse paths outside it.

Findings:

1. A tool call must not be announced before its hook exists. The first version announced the approval request one step early, and a fast approval failed with `HookNotFoundError`.
2. AHP actions have required fields that the reducers enforce (`startedAt` on `chat/turnStarted`, `duration` on `chat/turnComplete`).
3. The action log stores every token delta. That is the storage cost the streaming guidance warns about. A real daemon should compact deltas into the final part.
4. Steps that run again after a crash send their actions again. The reducers accepted the repeats here, but a real host needs to drop duplicates.
5. VS Code 1.146 on this machine has `code agent host`, so it can connect to remote agent hosts. Connecting VS Code's Agents window to this daemon was not tested. pi-ahp carries workarounds for VS Code client behavior (`src/core/client-workarounds.ts`), so expect some.

## Versions

`workflow` 5.10.1, `@workflow/core` 5.10.1, `@workflow/world-local` 5.6.6, `@workflow/builders` 5.2.2. The installed tree is 95 MB, because `workflow` depends on every framework adapter. Zoo would depend on `@workflow/core` and `@workflow/world-local` only.
