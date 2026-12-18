// What each VS Code window would run: find or start the daemon, then speak AHP to it.
import { spawn } from "node:child_process"
import { openSync, readFileSync } from "node:fs"
import { join } from "node:path"
import { PROTOCOL_VERSION, chatReducer, rootReducer, sessionReducer } from "@microsoft/agent-host-protocol"
import { AhpClient } from "@microsoft/agent-host-protocol/client"
import { WebSocketTransport } from "@microsoft/agent-host-protocol/ws"

import { daemonPaths } from "./paths.mjs"

const daemonScript = join(import.meta.dirname, "daemon.mjs")
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function readRegistration(paths) {
	try {
		return JSON.parse(readFileSync(paths.registration, "utf8"))
	} catch {
		return undefined
	}
}

function isAlive(pid) {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

function spawnDaemon(paths, env) {
	const out = openSync(paths.log, "a")
	// Inside an extension host, process.execPath is VS Code's Electron binary, which runs Node only with ELECTRON_RUN_AS_NODE.
	const runtime = process.env.ZOO_DAEMON_RUNTIME ?? process.execPath
	spawn(runtime, ["--no-warnings", daemonScript], {
		detached: true,
		stdio: ["ignore", out, out],
		env: { ...process.env, ...env, ZOO_DAEMON_DIR: paths.dir, ELECTRON_RUN_AS_NODE: "1" },
	}).unref()
}

export async function ensureDaemon(dir, env = {}) {
	const paths = daemonPaths(dir)
	let spawnedAt = 0
	for (let attempt = 0; attempt < 200; attempt++) {
		const registration = readRegistration(paths)
		if (registration && isAlive(registration.pid)) return registration
		if (Date.now() - spawnedAt > 3000) {
			spawnDaemon(paths, env)
			spawnedAt = Date.now()
		}
		await sleep(50)
	}
	throw new Error("daemon did not start")
}

function reducerFor(channel) {
	if (channel === "ahp-root://") return rootReducer
	return channel.startsWith("ahp-session:") ? sessionReducer : chatReducer
}

export async function connectWindow(dir, clientId, env = {}) {
	const registration = await ensureDaemon(dir, env)
	const transport = await WebSocketTransport.connect(`ws://127.0.0.1:${registration.port}/?tkn=${registration.token}`)
	const client = new AhpClient(transport)
	const states = new Map()
	const events = []
	const listeners = new Set()
	client.connect()
	const init = await client.initialize({ clientId, protocolVersions: [PROTOCOL_VERSION], initialSubscriptions: ["ahp-root://"] })
	for (const snapshot of init.snapshots) states.set(snapshot.resource, snapshot.state)

	async function follow(channel) {
		const { result, subscription } = await client.subscribe(channel)
		states.set(channel, result.snapshot.state)
		void (async () => {
			for await (const event of subscription) {
				if (event.type !== "action") continue
				const envelope = event.params
				events.push({ ...envelope, receivedAt: Date.now() })
				if (!envelope.rejectionReason) {
					states.set(channel, reducerFor(channel)(states.get(channel), envelope.action, () => {}))
				}
				for (const listener of listeners) listener(envelope)
			}
		})()
		return result.snapshot.state
	}

	function waitFor(predicate, timeoutMs = 20000) {
		return new Promise((resolve, reject) => {
			const check = (envelope) => {
				if (!predicate(envelope)) return
				listeners.delete(check)
				clearTimeout(timer)
				resolve(envelope)
			}
			const timer = setTimeout(() => {
				listeners.delete(check)
				reject(new Error(`${clientId}: timed out waiting`))
			}, timeoutMs)
			listeners.add(check)
		})
	}

	return {
		clientId,
		daemonPid: registration.pid,
		client,
		states,
		events,
		follow,
		waitFor,
		dispatch: (channel, action) => client.dispatch(channel, action),
		createSession: (channel, extra = {}) => client.request("createSession", { channel, provider: "zoo", ...extra }),
		listSessions: () => client.request("listSessions", { channel: "ahp-root://" }),
		close: () => transport.close(),
	}
}
