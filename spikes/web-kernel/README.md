# Spike: the agent kernel as a VS Code web extension

This spike runs a minimal agent kernel inside the VS Code for the Web extension host (a browser Web Worker). It is not production code.

## What it does

`src/extension.ts`, bundled as a web extension (`browser` entry, no `main`):

- One **leader tab per workspace**, elected with `navigator.locks.request("zoo-kernel:<workspace>")`. The browser releases the lock when the tab closes.
- Other tabs are **clients**. They send commands to the leader and receive events over `BroadcastChannel`.
- An **IndexedDB journal** through `idb`: stores `journal` (key `[taskId, seq]`) and `tasks`, written together in one `readwrite` transaction with `durability: "strict"`.
- A task has five steps: `model` (scripted deltas, sent live to clients), `approval` (waits for any tab), `tool-write` (`vscode.workspace.fs`, 3 s delay), `tool-bash`, and `provider-cors`.
- On election, the leader **resumes** unfinished tasks from the journal. Completed steps are replayed from the journal. A step that started but did not complete runs again.
- `tool-bash` runs in a **nested worker** (`src/executor.ts`) with [just-bash](https://github.com/vercel-labs/just-bash). The kernel passes the files in and reads the changed files back.

## Run it

```bash
npm install
node build.mjs
npx vscode-test-web --browserType=none --coi --port 3000 --extensionDevelopmentPath=. ./workspace
```

Open `http://localhost:3000/` in two tabs. Use the commands `Zoo Spike: Start task`, `Zoo Spike: Approve pending tool`, `Zoo Spike: Dump journal`, and `Zoo Spike: Set secret`. Results are `[zoo-spike]` lines in the browser console. Chrome DevTools MCP drove the run below.

## Results (Chrome, VS Code for the Web Insiders through `@vscode/test-web` 0.0.81, `--coi`)

| Check                                                           | Result                                                                                                                                                                                                                                                                       |
| --------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Extension host origin                                           | `http://v--<hash>.localhost:3000`, one hash per workspace                                                                                                                                                                                                                    |
| `crossOriginIsolated`, `SharedArrayBuffer`                      | `true`, `true`                                                                                                                                                                                                                                                               |
| `SharedWorker`                                                  | Not available                                                                                                                                                                                                                                                                |
| Web Locks, `BroadcastChannel`, IndexedDB, OPFS (`getDirectory`) | Available                                                                                                                                                                                                                                                                    |
| `navigator.storage.persist()`                                   | Not available. `estimate()` reports a 10 GB quota.                                                                                                                                                                                                                           |
| Nested worker                                                   | Works. Same origin, with IndexedDB, Web Locks, and cross-origin isolation.                                                                                                                                                                                                   |
| Second tab, same workspace                                      | Became a follower. Shares the leader's IndexedDB.                                                                                                                                                                                                                            |
| Task started from the follower                                  | The leader ran it. The follower received 7 deltas live (about 400 ms apart, as scripted).                                                                                                                                                                                    |
| Approval from the follower                                      | The leader journaled it and started `tool-write`.                                                                                                                                                                                                                            |
| Leader tab closed during `tool-write`                           | The follower became leader about 90 ms later. It replayed `model` and `approval` without running them again, re-ran `tool-write` (at least once), and finished the task. The journal sequence continues across tabs: entries 1–6 from the old leader, 7–13 from the new one. |
| just-bash in a nested worker                                    | `grep -c`, append, and `wc -l` over the workspace file: correct output in about 90 ms. The bundle is 1.7 MB.                                                                                                                                                                 |
| Anthropic with `anthropic-dangerous-direct-browser-access`      | Readable (401 with an invalid key)                                                                                                                                                                                                                                           |
| Anthropic without that header                                   | Blocked by CORS                                                                                                                                                                                                                                                              |
| OpenRouter                                                      | Readable (200)                                                                                                                                                                                                                                                               |
| Zoo gateway (`www.zoocode.dev/api/gateway/v1`)                  | Blocked by CORS                                                                                                                                                                                                                                                              |
| `SecretStorage` after a page reload                             | Lost (in memory only in this harness)                                                                                                                                                                                                                                        |
| IndexedDB journal after a page reload                           | Kept. The completed task was not resumed.                                                                                                                                                                                                                                    |

## Findings

1. Leader election with Web Locks and resume from an IndexedDB journal work in the web extension host. Handoff after a tab closes takes about 90 ms.
2. just-bash's browser bundle still imports `node:zlib`. The build points it at a stub (`src/zlib-stub.ts`), so gzip commands fail in the browser.
3. Zoo's gateway needs CORS before the browser host can route blocked providers through it.
4. Secrets need another path on the web: Zoo account sign-in with keys held by the gateway, or ask again after a reload.

## Not tested

- The real vscode.dev and github.dev origins (`vscode-cdn.net`), storage partitioning, and Safari or Firefox. `@vscode/test-web` serves VS Code on localhost.
- Persistence of workspace files. The harness's mounted file system keeps writes in memory.
- QuickJS isolation for scripts the model writes. The executor runs trusted code only.
- Large-repository search, and a real model call with a key.
