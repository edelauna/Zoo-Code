import { fork } from "node:child_process"
import { existsSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

const hostScript = join(import.meta.dirname, "host.mjs")
const TOOL_CALL_ID = "call_1"

function readLog(dir, file) {
	const path = join(dir, file)
	if (!existsSync(path)) return []
	return readFileSync(path, "utf8").trim().split("\n").filter(Boolean).map((line) => JSON.parse(line))
}

function spawnHost(name, dirs, env = {}) {
	const child = fork(hostScript, {
		env: { ...process.env, SPIKE_DATA_DIR: dirs.data, SPIKE_LOG_DIR: dirs.logs, ...env },
		stdio: ["ignore", "pipe", "pipe", "ipc"],
	})
	const pending = new Map()
	const events = []
	let nextId = 0
	let stderr = ""
	child.stderr.on("data", (data) => {
		stderr += data
		if (process.env.SPIKE_ECHO_STDERR === "1") process.stderr.write(`[${name} +${Date.now()}] ${data}`)
	})
	child.stdout.on("data", (data) => process.env.SPIKE_ECHO_STDERR === "1" && process.stderr.write(`[${name}:out +${Date.now()}] ${data}`))
	const exited = new Promise((resolve) => child.once("exit", (code, signal) => resolve({ code, signal })))
	const ready = new Promise((resolve, reject) => {
		child.on("message", (message) => {
			if (message.event === "ready") return resolve(message.pid)
			if (message.event) return events.push(message)
			const call = pending.get(message.id)
			pending.delete(message.id)
			message.ok ? call.resolve(message.value) : call.reject(new Error(`${name}: ${message.error}`))
		})
		exited.then(({ code, signal }) => {
			reject(new Error(`${name} exited before ready (${code ?? signal}): ${stderr}`))
			for (const call of pending.values()) call.reject(new Error(`${name} exited (${code ?? signal})`))
		})
	})
	const call = (cmd, args = {}) =>
		new Promise((resolve, reject) => {
			const id = nextId++
			pending.set(id, { resolve, reject })
			child.send({ id, cmd, ...args })
		})
	return { name, child, ready, exited, events, call, stop: () => child.kill("SIGTERM"), stderr: () => stderr }
}

function freshDirs() {
	const root = mkdtempSync(join(tmpdir(), "zoo-wf-spike-"))
	return { root, data: join(root, "data"), logs: root }
}

function waitFor(predicate, timeoutMs = 15000) {
	const started = Date.now()
	return new Promise((resolve, reject) => {
		const timer = setInterval(() => {
			if (predicate()) {
				clearInterval(timer)
				resolve()
			} else if (Date.now() - started > timeoutMs) {
				clearInterval(timer)
				reject(new Error("timed out"))
			}
		}, 25)
	})
}

function withTimeout(promise, ms, label) {
	return Promise.race([
		promise,
		new Promise((_, reject) => setTimeout(() => reject(new Error(`${label} timed out after ${ms} ms`)), ms)),
	])
}

function summarize(dirs, hosts) {
	const pidName = Object.fromEntries(hosts.map((host) => [host.child.pid, host.name]))
	const who = (entry) => pidName[entry.pid] ?? entry.pid
	const labelled = (file, label) => readLog(dirs.logs, file).map((e) => ({ at: e.at, what: `${label(e)}@${who(e)}` }))
	const entries = [
		...labelled("handler.log", () => "handler"),
		...labelled("llm-calls.log", (e) => `llm${e.turn}-start`),
		...labelled("step-ends.log", (e) => `llm${e.turn}-end`),
		...labelled("tool-executions.log", (e) => `tool-${e.phase}`),
		...(dirs.marks ?? []),
	].sort((x, y) => x.at - y.at)
	const origin = entries[0]?.at ?? 0
	return {
		root: dirs.root,
		timeline: entries.map((e) => `+${e.at - origin}ms ${e.what}`),
		llmCalls: readLog(dirs.logs, "llm-calls.log").map((e) => `turn${e.turn}@${who(e)}`),
		toolExecutions: readLog(dirs.logs, "tool-executions.log").map((e) => `${e.phase}@${who(e)}`),
		handlerInvocations: Object.entries(
			readLog(dirs.logs, "handler.log").reduce((counts, e) => ({ ...counts, [who(e)]: (counts[who(e)] ?? 0) + 1 }), {}),
		),
	}
}

async function startTask(host, dirs, taskId) {
	const input = { taskId, workspace: dirs.logs }
	const started = await host.call("start", { input })
	if (!started.started) throw new Error(`${host.name} could not take the lease for ${taskId}`)
	const token = `approve:${taskId}:${TOOL_CALL_ID}`
	await host.call("waitHook", { token })
	return { ...started, token }
}

async function happyPathAndStreaming() {
	const dirs = freshDirs()
	const a = spawnHost("A", dirs)
	const bootStarted = Date.now()
	await a.ready
	const bootMs = Date.now() - bootStarted
	const runStarted = Date.now()
	const mark = (what) => (dirs.marks ??= []).push({ at: Date.now(), what: `runner:${what}` })
	mark("start-called")
	const { runId, token } = await startTask(a, dirs, "t-happy")
	mark("hook-registered")
	await a.call("approve", { taskId: "t-happy", token, route: "direct" })
	mark("approved")
	const { value } = await withTimeout(a.call("result", { runId }), 15000, "result")
	mark("result-received")
	const runMs = Date.now() - runStarted
	const cpu = await a.call("cpu")
	await waitFor(() => a.events.filter((e) => e.event === "token").length >= 11, 3000).catch(() => {})
	const turn1Tokens = a.events.filter((e) => e.event === "token" && e.chunk.turn === 1)
	const turn1StepEnd = readLog(dirs.logs, "step-ends.log").find((e) => e.turn === 1)
	const streamedBeforeStepEnd = turn1Tokens.filter((e) => e.receivedAt < turn1StepEnd.at).length
	const lag = turn1Tokens.map((e) => e.receivedAt - e.chunk.at)
	a.stop()
	return {
		name: "E2 happy path + token streaming",
		pass: value.final === "Done. The file exists." && streamedBeforeStepEnd > 0,
		detail: {
			bootMs,
			runMs,
			hostCpuMs: { user: Math.round(cpu.user / 1000), system: Math.round(cpu.system / 1000) },
			result: value,
			turn1TokensReceived: turn1Tokens.length,
			turn1TokensReceivedBeforeStepEnded: streamedBeforeStepEnd,
			tokenLagMs: { min: Math.min(...lag), max: Math.max(...lag) },
			...summarize(dirs, [a]),
		},
	}
}

async function crossWindowApproval(route) {
	const dirs = freshDirs()
	const taskId = `t-approve-${route}`
	const a = spawnHost("A", dirs)
	const b = spawnHost("B", dirs)
	await Promise.all([a.ready, b.ready])
	const { runId, token } = await startTask(a, dirs, taskId)
	const reply = await b.call("approve", { taskId, token, route })
	const { value } = await withTimeout(a.call("result", { runId }), 15000, "result")
	const summary = summarize(dirs, [a, b])
	a.stop()
	b.stop()
	const toolRanOnOwner = summary.toolExecutions.every((e) => e.endsWith("@A"))
	return {
		name: `E3/E4 approval sent from window B, route=${route}`,
		pass: route === "owner" ? toolRanOnOwner : true,
		detail: { reply, approvalVia: value.approval.via, toolRanOnOwner, ...summary },
	}
}

async function crashMidToolThenRecover() {
	const dirs = freshDirs()
	const taskId = "t-crash"
	const a = spawnHost("A", dirs, { SPIKE_CRASH_IN_TOOL: "1" })
	await a.ready
	const { runId, token } = await startTask(a, dirs, taskId)
	await a.call("approve", { taskId, token, route: "direct" }).catch(() => {})
	const aExit = await withTimeout(a.exited, 10000, "A crash")
	const b = spawnHost("B", dirs)
	await b.ready
	const statusBefore = await b.call("status", { runId })
	const recoverStarted = Date.now()
	const recovery = await b.call("recover", { taskId, runId })
	const { value } = await withTimeout(b.call("result", { runId }), 20000, "recovered result")
	const recoverMs = Date.now() - recoverStarted
	const summary = summarize(dirs, [a, b])
	b.stop()
	const turn1Calls = summary.llmCalls.filter((c) => c.startsWith("turn1")).length
	return {
		name: "E5 crash inside tool step, recovery by window B",
		pass: recovery.recovered && value.final === "Done. The file exists." && turn1Calls === 1,
		detail: { aExit, statusBefore, recovery, recoverMs, result: value, ...summary },
	}
}

async function leaseContention() {
	const dirs = freshDirs()
	const taskId = "t-contend"
	const a = spawnHost("A", dirs)
	const b = spawnHost("B", dirs)
	await Promise.all([a.ready, b.ready])
	const { runId, token } = await startTask(a, dirs, taskId)
	const bLease = await b.call("tryLease", { taskId })
	const bRecover = await b.call("recover", { taskId, runId })
	await a.call("approve", { taskId, token, route: "direct" })
	await withTimeout(a.call("result", { runId }), 15000, "result")
	const summary = summarize(dirs, [a, b])
	a.stop()
	b.stop()
	return {
		name: "E6 lease refused while owner is alive",
		pass: !bLease.owned && !bRecover.recovered && summary.toolExecutions.length === 2,
		detail: { bLease, bRecover, ...summary },
	}
}

async function defaultRecoveryHazard() {
	const dirs = freshDirs()
	const taskId = "t-hazard"
	const a = spawnHost("A", dirs, { SPIKE_SLOW_TOOL_MS: "3000" })
	await a.ready
	const { runId, token } = await startTask(a, dirs, taskId)
	await a.call("approve", { taskId, token, route: "direct" })
	await waitFor(() => readLog(dirs.logs, "tool-executions.log").length >= 1)
	const b = spawnHost("B", dirs, { SPIKE_RECOVER_ALL: "1", SPIKE_SLOW_TOOL_MS: "3000" })
	await b.ready
	await withTimeout(a.call("result", { runId }), 20000, "result")
	await new Promise((resolve) => setTimeout(resolve, 4000))
	const summary = summarize(dirs, [a, b])
	a.stop()
	b.stop()
	const toolStarts = summary.toolExecutions.filter((e) => e.startsWith("start")).length
	return {
		name: "E7 default startup recovery while owner is alive (hazard witness)",
		pass: true,
		detail: { toolStarts, doubleExecution: toolStarts > 1, ...summary },
	}
}

async function environment() {
	let sqlite = "unavailable"
	try {
		const { DatabaseSync } = await import("node:sqlite")
		new DatabaseSync(":memory:").close()
		sqlite = "ok"
	} catch (error) {
		sqlite = String(error)
	}
	return { name: "E1 environment", pass: sqlite === "ok", detail: { node: process.version, nodeSqlite: sqlite } }
}

const experiments = [
	environment,
	happyPathAndStreaming,
	() => crossWindowApproval("direct"),
	() => crossWindowApproval("owner"),
	crashMidToolThenRecover,
	leaseContention,
	defaultRecoveryHazard,
]
const only = process.argv[2]
const results = []
for (const [index, experiment] of experiments.entries()) {
	if (only && String(index + 1) !== only) continue
	try {
		results.push(await experiment())
	} catch (error) {
		results.push({ name: experiment.name || `experiment ${index + 1}`, pass: false, error: String(error?.stack ?? error) })
	}
	const last = results.at(-1)
	console.log(`${last.pass ? "PASS" : "FAIL"}  ${last.name}`)
	console.log(JSON.stringify(last.detail ?? last.error, null, 2))
}
writeFileSync(join(import.meta.dirname, "results.json"), JSON.stringify(results, null, 2))
process.exit(0)
