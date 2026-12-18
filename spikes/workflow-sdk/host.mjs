// One simulated extension host. The runner forks several of these on one data directory.
import { createHash } from "node:crypto"
import { appendFileSync, unlinkSync } from "node:fs"
import net from "node:net"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { setWorld } from "@workflow/core/runtime"
import { reenqueueActiveRuns } from "@workflow/world"
import { createWorld } from "@workflow/world-local"
import { getHookByToken, getRun, resumeHook, start } from "workflow/api"

import { outDir } from "./build.mjs"

const AGENT_TURN = { workflowId: "workflow//./workflows/agent-turn//agentTurn" }
const { SPIKE_DATA_DIR, SPIKE_LOG_DIR, SPIKE_RECOVER_ALL } = process.env
const leases = new Map()

const world = createWorld({ dataDir: SPIKE_DATA_DIR, recoverActiveRuns: SPIKE_RECOVER_ALL === "1" })
const bundle = import(pathToFileURL(join(outDir, "combined.mjs")).href).then((mod) => mod.POST)
world.registerHandler("__wkf_workflow_", async (request) => {
	appendFileSync(join(SPIKE_LOG_DIR, "handler.log"), JSON.stringify({ pid: process.pid, at: Date.now() }) + "\n")
	return (await bundle)(request)
})
await world.start()
setWorld(world)

function leasePath(taskId) {
	return join(tmpdir(), `zoo-lease-${createHash("sha256").update(taskId).digest("hex").slice(0, 16)}.sock`)
}

function connect(path) {
	return new Promise((resolve, reject) => {
		const socket = net.connect(path, () => resolve(socket))
		socket.once("error", reject)
	})
}

// The OS closes the listening socket when this process exits, so a dead owner frees the lease.
async function acquireLease(taskId) {
	const path = leasePath(taskId)
	for (let attempt = 0; attempt < 2; attempt++) {
		try {
			const server = net.createServer(serveOwnerRequests)
			await new Promise((resolve, reject) => {
				server.once("error", reject)
				server.listen(path, resolve)
			})
			leases.set(taskId, server)
			return true
		} catch (error) {
			if (error.code !== "EADDRINUSE") throw error
			try {
				;(await connect(path)).end()
				return false
			} catch (connectError) {
				if (connectError.code !== "ECONNREFUSED" && connectError.code !== "ENOENT") throw connectError
				unlinkSync(path)
			}
		}
	}
	return false
}

function serveOwnerRequests(socket) {
	socket.setEncoding("utf8")
	socket.once("data", async (line) => {
		const { token, payload } = JSON.parse(line)
		try {
			await resumeHook(token, payload)
			socket.end(JSON.stringify({ ok: true, ownerPid: process.pid }))
		} catch (error) {
			socket.end(JSON.stringify({ ok: false, error: String(error) }))
		}
	})
}

async function sendToOwner(taskId, token, payload) {
	const socket = await connect(leasePath(taskId))
	socket.setEncoding("utf8")
	socket.write(JSON.stringify({ token, payload }))
	return new Promise((resolve) => socket.once("data", (reply) => resolve(JSON.parse(reply))))
}

async function recoverRun(taskId, runId) {
	if (!(await acquireLease(taskId))) return { recovered: false, reason: "lease held by a live host" }
	await world.releaseOrphanedSteps(runId)
	const run = await world.runs.get(runId, { resolveData: "none" })
	const oneRun = { list: async () => ({ data: [run], hasMore: false, cursor: null }) }
	await reenqueueActiveRuns(oneRun, (queueName, message) => world.queue(queueName, message), "spike", undefined, {
		queueLost: true,
	})
	return { recovered: true }
}

async function streamTokens(run) {
	for await (const chunk of run.getReadable({ namespace: "tokens" })) {
		process.send({ event: "token", chunk: JSON.parse(chunk), receivedAt: Date.now() })
	}
}

async function waitForHook(token) {
	for (let i = 0; i < 200; i++) {
		try {
			return await getHookByToken(token)
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 50))
		}
	}
	throw new Error(`hook ${token} never registered`)
}

const commands = {
	async start({ input }) {
		if (!(await acquireLease(input.taskId))) return { started: false }
		const run = await start(AGENT_TURN, [input])
		if (process.env.SPIKE_NO_STREAM !== "1") void streamTokens(run).catch((error) => process.send({ event: "stream-error", error: String(error) }))
		return { started: true, runId: run.runId }
	},
	tryLease: async ({ taskId }) => ({ owned: await acquireLease(taskId) }),
	waitHook: async ({ token }) => ({ hookId: (await waitForHook(token)).hookId }),
	async approve({ taskId, token, route }) {
		const payload = { approved: true, via: `${route}:${process.pid}` }
		if (route === "owner") return sendToOwner(taskId, token, payload)
		await resumeHook(token, payload)
		return { ok: true }
	},
	recover: ({ taskId, runId }) => recoverRun(taskId, runId),
	result: async ({ runId }) => ({ value: await getRun(runId).returnValue }),
	status: async ({ runId }) => ({ status: await getRun(runId).status }),
	cpu: async () => process.cpuUsage(),
}

process.on("message", async ({ id, cmd, ...args }) => {
	try {
		process.send({ id, ok: true, value: await commands[cmd](args) })
	} catch (error) {
		process.send({ id, ok: false, error: String(error?.stack ?? error) })
	}
})
process.send({ event: "ready", pid: process.pid })
