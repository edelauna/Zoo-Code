import { execFileSync, spawn } from "node:child_process"
import { randomUUID } from "node:crypto"
import { existsSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"

import { daemonPaths } from "./paths.mjs"
import { connectWindow } from "./zoo-client.mjs"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function freshDir() {
	return mkdtempSync(join(tmpdir(), "zoo-daemon-spike-"))
}

function readLog(dir, file) {
	const path = join(dir, file)
	if (!existsSync(path)) return []
	return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
}

function rssMb(pid) {
	return Math.round(Number(execFileSync("ps", ["-o", "rss=", "-p", String(pid)]).toString().trim()) / 1024)
}

function killDaemon(dir) {
	try {
		const { pid } = JSON.parse(readFileSync(daemonPaths(dir).registration, "utf8"))
		process.kill(pid, "SIGKILL")
	} catch {}
}

const isAction = (type, extra = () => true) => (envelope) => envelope.action.type === type && extra(envelope.action)

async function openTask(windows, workspace) {
	const session = `ahp-session:/${randomUUID()}`
	const chat = `ahp-chat:/${session.slice("ahp-session:/".length)}`
	await windows[0].createSession(session, { workingDirectories: [pathToFileURL(workspace).href] })
	await Promise.all(windows.map((w) => w.follow(session)))
	for (let i = 0; i < 100 && windows[0].states.get(session)?.lifecycle !== "ready"; i++) await sleep(20)
	await Promise.all(windows.map((w) => w.follow(chat)))
	return { session, chat }
}

function startTurn(window, chat, text) {
	const turnId = `turn-${randomUUID().slice(0, 8)}`
	window.dispatch(chat, {
		type: "chat/turnStarted",
		turnId,
		startedAt: new Date().toISOString(),
		message: { text, origin: { kind: "user" } },
	})
	return turnId
}

function lastResponseText(chatState) {
	const parts = chatState.turns.at(-1)?.responseParts ?? []
	return parts
		.map((part) => (part.kind === "markdown" ? part.content : `[${part.toolCall?.toolName}: ${part.toolCall?.status}]`))
		.join("")
}

const env = (dir, extra = {}) => ({ ZOO_WORKSPACE: dir, ...extra })

async function spawnRace() {
	const dir = freshDir()
	const windows = await Promise.all(
		Array.from({ length: 4 }, () =>
			new Promise((resolve, reject) => {
				const child = spawn(process.execPath, ["--no-warnings", join(import.meta.dirname, "window.mjs")], {
					env: { ...process.env, ZOO_DAEMON_DIR: dir, ZOO_WORKSPACE: dir },
				})
				let out = ""
				child.stdout.on("data", (d) => (out += d))
				child.on("exit", (code) => (code === 0 ? resolve(JSON.parse(out)) : reject(new Error(`window exit ${code}`))))
			}),
		),
	)
	await sleep(500)
	const daemonPids = [...new Set(windows.map((w) => w.daemon))]
	const lockLosers = readFileSync(daemonPaths(dir).log, "utf8").split("\n").filter((l) => l.includes("holds the lock")).length
	killDaemon(dir)
	return { name: "D1 four windows start at once", pass: daemonPids.length === 1, detail: { daemonPids, lockLosers } }
}

async function sharedSessionAcrossWindows() {
	const dir = freshDir()
	const a = await connectWindow(dir, "window-A", env(dir))
	const b = await connectWindow(dir, "window-B", env(dir))
	const { chat } = await openTask([a, b], dir)
	const started = Date.now()
	const turnId = startTurn(a, chat, "write hello")
	const ready = await b.waitFor(isAction("chat/toolCallReady"))
	b.dispatch(chat, {
		type: "chat/toolCallConfirmed",
		turnId,
		toolCallId: ready.action.toolCallId,
		approved: true,
		confirmed: "user-action",
	})
	await Promise.all([a.waitFor(isAction("chat/turnComplete")), b.waitFor(isAction("chat/turnComplete"))])
	const turnMs = Date.now() - started
	await sleep(100)
	const same = JSON.stringify(a.states.get(chat)) === JSON.stringify(b.states.get(chat))
	const deltasSeenByB = b.events.filter((e) => e.action.type === "chat/delta").length
	const daemonRss = rssMb(a.daemonPid)
	const sessions = await a.listSessions()
	a.close()
	b.close()
	const daemonPid = a.daemonPid
	await sleep(Number(process.env.ZOO_IDLE_MS ?? 3000) + 1500)
	let daemonExitedWhenIdle = true
	try {
		process.kill(daemonPid, 0)
		daemonExitedWhenIdle = false
	} catch {}
	const toolExecutions = readLog(dir, "tool-executions.log").map((e) => e.phase)
	killDaemon(dir)
	return {
		name: "D2 two windows share one task, window B approves",
		pass: same && toolExecutions.join() === "start,done" && a.daemonPid === b.daemonPid,
		detail: {
			sameDaemon: a.daemonPid === b.daemonPid,
			chatStateIdenticalInBothWindows: same,
			turnMs,
			deltasSeenByB,
			toolExecutions,
			sessionsListed: sessions.items.length,
			daemonRssMb: daemonRss,
			daemonExitedWhenIdle,
			registrationRemoved: !existsSync(daemonPaths(dir).registration),
			finalText: lastResponseText(a.states.get(chat)).slice(0, 300),
		},
	}
}

async function clientTool(disconnectOwner) {
	const dir = freshDir()
	const a = await connectWindow(dir, "window-A", env(dir))
	const b = await connectWindow(dir, "window-B", env(dir))
	const { session, chat } = await openTask([a, b], dir)
	a.dispatch(session, {
		type: "session/activeClientSet",
		activeClient: {
			clientId: "window-A",
			displayName: "VS Code window A",
			tools: [{ name: "zoo_showDiff", description: "Show a diff in the editor", inputSchema: { type: "object" } }],
			customizations: [],
		},
	})
	await b.waitFor(isAction("session/activeClientSet"))
	startTurn(b, chat, "use the client tool")
	const toolStart = await a.waitFor(isAction("chat/toolCallStart"))
	await a.waitFor(isAction("chat/toolCallReady"))
	const { turnId, toolCallId, contributor } = toolStart.action
	const result = (success) => ({ success, pastTenseMessage: success ? "Showed diff" : "Failed" })
	let bRejected = false
	let detail = {}
	if (disconnectOwner) {
		a.close()
		const failure = await b.waitFor(isAction("chat/toolCallComplete"))
		await b.waitFor(isAction("chat/turnComplete"))
		detail = { failureResult: failure.action.result }
	} else {
		b.dispatch(chat, { type: "chat/toolCallComplete", turnId, toolCallId, result: result(true) })
		bRejected = Boolean(await b.waitFor((e) => e.rejectionReason, 3000).catch(() => undefined))
		a.dispatch(chat, { type: "chat/toolCallComplete", turnId, toolCallId, result: result(true) })
		await Promise.all([a.waitFor(isAction("chat/turnComplete")), b.waitFor(isAction("chat/turnComplete"))])
		a.close()
	}
	await sleep(100)
	const finalText = lastResponseText(b.states.get(chat))
	b.close()
	killDaemon(dir)
	if (disconnectOwner) {
		return {
			name: "D5 owner window disconnects during its client tool",
			pass: detail.failureResult?.success === false && finalText.includes("client disconnected"),
			detail: { contributor, ...detail, finalText: finalText.slice(0, 300) },
		}
	}
	return {
		name: "D4 client tool runs in the window that contributed it",
		pass: contributor?.clientId === "window-A" && bRejected && finalText.includes("diff shown"),
		detail: { contributor, completionFromWindowBRejected: bRejected, finalText: finalText.slice(0, 300) },
	}
}

async function daemonCrashMidTool() {
	const dir = freshDir()
	const slow = env(dir, { ZOO_SLOW_TOOL_MS: "3000" })
	const a = await connectWindow(dir, "window-A", slow)
	const { chat } = await openTask([a], dir)
	const turnId = startTurn(a, chat, "write hello")
	const ready = await a.waitFor(isAction("chat/toolCallReady"))
	a.dispatch(chat, { type: "chat/toolCallConfirmed", turnId, toolCallId: ready.action.toolCallId, approved: true, confirmed: "user-action" })
	for (let i = 0; i < 100 && readLog(dir, "tool-executions.log").length === 0; i++) await sleep(50)
	const firstDaemon = a.daemonPid
	process.kill(firstDaemon, "SIGKILL")
	await sleep(200)
	const restartedAt = Date.now()
	const c = await connectWindow(dir, "window-C", slow)
	const chatState = await c.follow(chat)
	const alreadyDone = chatState.turns?.some((t) => t.id === turnId || t.turnId === turnId)
	if (!alreadyDone) await c.waitFor(isAction("chat/turnComplete"), 30000)
	const recoveryMs = Date.now() - restartedAt
	await sleep(100)
	const summary = {
		firstDaemon,
		secondDaemon: c.daemonPid,
		recoveryMs,
		llmCalls: readLog(dir, "llm-calls.log").map((e) => `turn${e.turn}`),
		toolExecutions: readLog(dir, "tool-executions.log").map((e) => e.phase),
		finalText: lastResponseText(c.states.get(chat)).slice(0, 300),
	}
	c.close()
	a.close()
	killDaemon(dir)
	return {
		name: "D6 daemon killed inside a tool step, next window restarts it",
		pass: c.daemonPid !== firstDaemon && summary.finalText.includes("wrote hello.txt") && summary.llmCalls.filter((t) => t === "turn1").length === 1,
		detail: summary,
	}
}

async function windowFootprint() {
	const dir = freshDir()
	const script = `
		const before = process.memoryUsage().rss
		const { connectWindow } = await import(${JSON.stringify(join(import.meta.dirname, "zoo-client.mjs"))})
		const w = await connectWindow(${JSON.stringify(dir)}, "window-mem", { ZOO_WORKSPACE: ${JSON.stringify(dir)} })
		console.log(JSON.stringify({ bareMb: Math.round(before / 1048576), connectedMb: Math.round(process.memoryUsage().rss / 1048576), daemonPid: w.daemonPid }))
		w.close(); process.exit(0)`
	const out = JSON.parse(execFileSync(process.execPath, ["--no-warnings", "--input-type=module", "-e", script]).toString())
	const daemonMb = rssMb(out.daemonPid)
	killDaemon(dir)
	return {
		name: "D8 memory: one daemon versus one window client",
		pass: true,
		detail: { windowClientAddsMb: out.connectedMb - out.bareMb, idleDaemonMb: daemonMb },
	}
}

async function twoWorkspacesAtOnce() {
	const dir = freshDir()
	const workspaceA = mkdtempSync(join(tmpdir(), "zoo-ws-a-"))
	const workspaceB = mkdtempSync(join(tmpdir(), "zoo-ws-b-"))
	const a = await connectWindow(dir, "window-A", env(dir))
	const b = await connectWindow(dir, "window-B", env(dir))
	const taskA = await openTask([a], workspaceA)
	const taskB = await openTask([b], workspaceB)
	const runTurn = async (window, task) => {
		const turnId = startTurn(window, task.chat, "write hello")
		const ready = await window.waitFor(isAction("chat/toolCallReady", (x) => x.turnId === turnId))
		window.dispatch(task.chat, { type: "chat/toolCallConfirmed", turnId, toolCallId: ready.action.toolCallId, approved: true, confirmed: "user-action" })
		await window.waitFor(isAction("chat/turnComplete", (x) => x.turnId === turnId))
	}
	await Promise.all([runTurn(a, taskA), runTurn(b, taskB)])
	const fileA = readFileSync(join(workspaceA, "hello.txt"), "utf8")
	const fileB = readFileSync(join(workspaceB, "hello.txt"), "utf8")
	a.close()
	b.close()
	killDaemon(dir)
	return {
		name: "D9 two workspaces run turns at the same time in one daemon",
		pass: fileA.includes(taskA.session) && fileB.includes(taskB.session) && !existsSync(join(dir, "hello.txt")),
		detail: { fileA: fileA.trim(), fileB: fileB.trim(), sameDaemon: a.daemonPid === b.daemonPid },
	}
}

function alive(pid) {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

async function stdioMcpPerWorkspace() {
	const dir = freshDir()
	const workspaceA = mkdtempSync(join(tmpdir(), "zoo-ws-a-"))
	const workspaceB = mkdtempSync(join(tmpdir(), "zoo-ws-b-"))
	const probe = join(import.meta.dirname, "mcp-probe-server.mjs")
	const configPath = join(dir, "mcp.json")
	writeFileSync(
		configPath,
		JSON.stringify({
			servers: {
				envprobe: { command: process.execPath, args: [probe], env: { PROBE_TOKEN: "${env:ZOO_TEST_TOKEN}" } },
				sharedprobe: { command: process.execPath, args: [probe], instance: "shared" },
				stubborn: { command: process.execPath, args: [probe, "--ignore-stdin-close"] },
			},
		}),
	)
	const daemonEnv = { ZOO_MCP_CONFIG: configPath, ZOO_DAEMON_ONLY: "leaked-from-daemon" }
	const windowEnv = (name) => ({ PATH: `/zoo-marker-${name}:${process.env.PATH}`, HOME: process.env.HOME, ZOO_TEST_TOKEN: `token-${name}` })
	const a = await connectWindow(dir, "window-A", daemonEnv)
	const b = await connectWindow(dir, "window-B", daemonEnv)
	const c = await connectWindow(dir, "window-C", daemonEnv)
	const session = async (window, workspace, envName, trusted = true) => {
		const channel = `ahp-session:/${randomUUID()}`
		await window.createSession(channel, { workingDirectories: [pathToFileURL(workspace).href], config: { env: windowEnv(envName), trusted } })
		return channel
	}
	const sA = await session(a, workspaceA, "A")
	const sB = await session(b, workspaceA, "B")
	const sC = await session(c, workspaceB, "C")
	const sUntrusted = await session(c, workspaceB, "C", false)
	const call = (window, channel, server) =>
		window.client.request("zoo/mcpCall", { channel: "ahp-root://", session: channel, server, tool: "report" })
	const rA = await call(a, sA, "envprobe")
	const rB = await call(b, sB, "envprobe")
	const rC = await call(c, sC, "envprobe")
	const sharedA = await call(a, sA, "sharedprobe")
	const sharedC = await call(c, sC, "sharedprobe")
	const stubborn = await call(a, sA, "stubborn")
	const untrustedRefused = await call(c, sUntrusted, "envprobe").then(() => false, () => true)
	const firstDaemon = a.daemonPid
	process.kill(firstDaemon, "SIGKILL")
	await sleep(1500)
	const afterKill = { envprobeA: alive(rA.pid), envprobeB: alive(rC.pid), shared: alive(sharedA.pid), stubborn: alive(stubborn.pid) }
	const d = await connectWindow(dir, "window-D", daemonEnv)
	const stubbornAfterRestart = alive(stubborn.pid)
	for (const w of [a, b, c, d]) w.close()
	killDaemon(dir)
	if (alive(stubborn.pid)) process.kill(stubborn.pid, "SIGKILL")
	const checks = {
		sameWorkspaceSharesInstance: rA.pid === rB.pid,
		otherWorkspaceGetsOwnInstance: rC.pid !== rA.pid,
		cwdIsSessionWorkspace: realpathSync(rA.cwd) === realpathSync(workspaceA) && realpathSync(rC.cwd) === realpathSync(workspaceB),
		pathFromStartingWindow: rA.pathHead === "/zoo-marker-A" && rC.pathHead === "/zoo-marker-C",
		envVarFromWindow: rA.token === "token-A" && rC.token === "token-C",
		daemonEnvNotInherited: rA.daemonOnlyVar === null,
		sharedServerIsOneInstance: sharedA.pid === sharedC.pid,
		untrustedSessionRefused: untrustedRefused,
		wellBehavedServersExitWithDaemon: !afterKill.envprobeA && !afterKill.envprobeB && !afterKill.shared,
		stubbornServerSurvivesDaemonKill: afterKill.stubborn,
		stubbornServerReapedOnNextStart: !stubbornAfterRestart,
		newDaemonStarted: d.daemonPid !== firstDaemon,
	}
	return {
		name: "D10 stdio MCP servers per workspace, started with the window's environment",
		pass: Object.values(checks).every(Boolean),
		detail: { checks, windowBSawEnvFrom: { pathHead: rB.pathHead, token: rB.token } },
	}
}

const experiments = [spawnRace, sharedSessionAcrossWindows, () => clientTool(false), () => clientTool(true), daemonCrashMidTool, windowFootprint, twoWorkspacesAtOnce, stdioMcpPerWorkspace]
const only = process.argv[2]
const results = []
for (const [index, experiment] of experiments.entries()) {
	if (only && String(index + 1) !== only) continue
	try {
		results.push(await experiment())
	} catch (error) {
		results.push({ name: `experiment ${index + 1}`, pass: false, error: String(error?.stack ?? error) })
	}
	const last = results.at(-1)
	console.log(`${last.pass ? "PASS" : "FAIL"}  ${last.name}`)
	console.log(JSON.stringify(last.detail ?? last.error, null, 2))
}
writeFileSync(join(import.meta.dirname, "daemon-results.json"), JSON.stringify(results, null, 2))
process.exit(0)
