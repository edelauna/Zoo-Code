// One Zoo engine per user: owns every workflow run and serves AHP to every window.
import { randomBytes } from "node:crypto"
import { appendFileSync, existsSync, readFileSync, renameSync, rmSync, writeFileSync, mkdirSync } from "node:fs"
import { join } from "node:path"
import { DatabaseSync } from "node:sqlite"
import { fileURLToPath, pathToFileURL } from "node:url"
import { PROTOCOL_VERSION, chatReducer, rootReducer, sessionReducer } from "@microsoft/agent-host-protocol"
import { setWorld } from "@workflow/core/runtime"
import { createWorld } from "@workflow/world-local"
import { resumeHook, start } from "workflow/api"
import { WebSocketServer } from "ws"

import { createMcpInstances } from "./mcp-instances.mjs"
import { daemonPaths } from "./paths.mjs"

const outDir = join(import.meta.dirname, "..", ".build")

const paths = daemonPaths(process.env.ZOO_DAEMON_DIR)
const IDLE_MS = Number(process.env.ZOO_IDLE_MS ?? 3000)
const GRACE_MS = Number(process.env.ZOO_GRACE_MS ?? 500)
const ZOO_TURN = { workflowId: "workflow//./workflows/zoo-turn//zooTurn" }
const ROOT = "ahp-root://"
const log = (...parts) => console.log(new Date().toISOString(), `[daemon ${process.pid}]`, ...parts)

mkdirSync(paths.dir, { recursive: true })
const lock = holdSingleInstanceLock()

// The OS releases this file lock when the process exits, including on SIGKILL.
function holdSingleInstanceLock() {
	const db = new DatabaseSync(paths.lock)
	try {
		db.exec("PRAGMA busy_timeout = 0")
		db.exec("CREATE TABLE IF NOT EXISTS owner (pid INTEGER)")
		db.exec("BEGIN EXCLUSIVE")
		db.exec(`DELETE FROM owner; INSERT INTO owner VALUES (${process.pid})`)
		return db
	} catch (error) {
		log("another daemon holds the lock:", error.message)
		process.exit(3)
	}
}

const mcp = createMcpInstances({ configPath: process.env.ZOO_MCP_CONFIG, pidFile: join(paths.dir, "mcp-pids.json"), log })
await mcp.reapOrphans()

const states = new Map()
const sessionContexts = new Map()
const createdAt = new Map()
const subscribers = new Map()
const clientToolCalls = new Map()
const activeClientConnections = new Map()
let serverSeq = 0
let runningSteps = 0
let lastBusyAt = Date.now()

function reducerFor(channel) {
	if (channel === ROOT) return rootReducer
	if (channel.startsWith("ahp-session:")) return sessionReducer
	if (channel.startsWith("ahp-chat:")) return chatReducer
	throw new Error(`no reducer for ${channel}`)
}

function createState(channel, state, persist = true) {
	states.set(channel, state)
	createdAt.set(channel, createdAt.get(channel) ?? new Date().toISOString())
	if (persist) appendFileSync(paths.actionLog, JSON.stringify({ create: channel, state, at: createdAt.get(channel) }) + "\n")
}

function commit(channel, action, origin) {
	const state = states.get(channel)
	if (!state) throw new Error(`unknown channel ${channel}`)
	states.set(channel, reducerFor(channel)(state, action, (message) => log("reducer:", message)))
	serverSeq++
	const envelope = { channel, action, serverSeq, origin }
	appendFileSync(paths.actionLog, JSON.stringify(envelope) + "\n")
	broadcast(channel, { jsonrpc: "2.0", method: "action", params: envelope })
	return envelope
}

function rebuildFromActionLog() {
	if (!existsSync(paths.actionLog)) return
	for (const line of readFileSync(paths.actionLog, "utf8").split("\n")) {
		if (!line) continue
		const entry = JSON.parse(line)
		if (entry.create) {
			createdAt.set(entry.create, entry.at)
			states.set(entry.create, entry.state)
			continue
		}
		states.set(entry.channel, reducerFor(entry.channel)(states.get(entry.channel), entry.action, () => {}))
		serverSeq = entry.serverSeq
		trackClientToolCall(entry.channel, entry.action)
	}
	log(`rebuilt ${states.size} channels up to serverSeq ${serverSeq}`)
}

function broadcast(channel, message) {
	const text = JSON.stringify(message)
	for (const connection of subscribers.get(channel) ?? []) connection.socket.send(text)
}

function trackClientToolCall(channel, action) {
	if (action.type === "chat/toolCallStart" && action.contributor?.kind === "client") {
		clientToolCalls.set(action.toolCallId, { chat: channel, turnId: action.turnId, clientId: action.contributor.clientId })
	}
	if (action.type === "chat/toolCallComplete") clientToolCalls.delete(action.toolCallId)
}

globalThis[Symbol.for("zoo.daemon.host")] = {
	emit(channel, action) {
		trackClientToolCall(channel, action)
		commit(channel, action, undefined)
	},
	stepStarted() {
		runningSteps++
		lastBusyAt = Date.now()
	},
	stepFinished() {
		runningSteps--
		lastBusyAt = Date.now()
	},
}

function sessionSummary(channel) {
	const state = states.get(channel)
	return {
		resource: channel,
		provider: state.provider,
		title: state.title,
		status: state.status,
		createdAt: createdAt.get(channel),
		modifiedAt: createdAt.get(channel),
		chats: state.chats.map(({ resource, title }) => ({ resource, title })),
		...(state.defaultChat ? { defaultChat: state.defaultChat } : {}),
		...(state.workingDirectories ? { workingDirectories: state.workingDirectories } : {}),
	}
}

function subscribe(connection, channel) {
	if (!states.has(channel)) throw rpcError(-32602, `unknown channel ${channel}`)
	if (!subscribers.has(channel)) subscribers.set(channel, new Set())
	subscribers.get(channel).add(connection)
	connection.subscriptions.add(channel)
	return { resource: channel, state: states.get(channel), fromSeq: serverSeq }
}

function rpcError(code, message) {
	return Object.assign(new Error(message), { rpcCode: code })
}

function createSession(params, connection) {
	const channel = params.channel
	if (states.has(channel)) throw rpcError(-32602, `session ${channel} exists`)
	createState(channel, {
		provider: params.provider ?? "zoo",
		title: "Zoo task",
		status: 1,
		lifecycle: "creating",
		workingDirectories: params.workingDirectories ?? [],
		activeClients: [],
		chats: [],
	})
	const workingDirectory = params.workingDirectories?.[0]
	sessionContexts.set(channel, {
		session: channel,
		workspace: workingDirectory ? fileURLToPath(workingDirectory) : undefined,
		env: params.config?.env ?? {},
		trusted: params.config?.trusted === true,
	})
	broadcast(ROOT, { jsonrpc: "2.0", method: "root/sessionAdded", params: { channel: ROOT, summary: sessionSummary(channel) } })
	setImmediate(() => {
		const chat = `ahp-chat:/${channel.slice("ahp-session:/".length)}`
		const now = new Date().toISOString()
		createState(chat, { resource: chat, title: "Zoo task", status: 1, modifiedAt: now, origin: { kind: "user" }, turns: [] })
		commit(channel, { type: "session/chatAdded", summary: { resource: chat, title: "Zoo task", status: 1, modifiedAt: now } })
		commit(channel, { type: "session/defaultChatChanged", defaultChat: chat })
		commit(channel, { type: "session/ready" })
		if (params.activeClient) setActiveClient(channel, params.activeClient, connection, undefined)
	})
	return {}
}

function setActiveClient(sessionChannel, activeClient, connection, origin) {
	commit(sessionChannel, { type: "session/activeClientSet", activeClient }, origin)
	activeClientConnections.set(`${sessionChannel}|${activeClient.clientId}`, connection)
	connection.activeIn.add(sessionChannel)
}

function sessionOfChat(chatChannel) {
	return `ahp-session:/${chatChannel.slice("ahp-chat:/".length)}`
}

async function startTurn(chatChannel, action) {
	const sessionChannel = sessionOfChat(chatChannel)
	const wantsClientTool = /client tool/i.test(action.message?.text ?? "")
	const owner = wantsClientTool
		? states.get(sessionChannel).activeClients.find((client) => client.tools?.some((tool) => tool.name === "zoo_showDiff"))
		: undefined
	const workingDirectory = states.get(sessionChannel).workingDirectories?.[0]
	if (!workingDirectory) throw new Error(`session ${sessionChannel} has no working directory`)
	const workspace = fileURLToPath(workingDirectory)
	const run = await start(ZOO_TURN, [
		{
			sessionUri: sessionChannel,
			chatUri: chatChannel,
			turnId: action.turnId,
			startedAt: action.startedAt,
			workspace,
			clientToolOwner: owner?.clientId,
		},
	])
	log(`turn ${action.turnId} -> run ${run.runId}${owner ? ` (client tool owner ${owner.clientId})` : ""}`)
}

function rejectToSender(connection, channel, action, origin, reason) {
	connection.socket.send(
		JSON.stringify({ jsonrpc: "2.0", method: "action", params: { channel, action, serverSeq, origin, rejectionReason: reason } }),
	)
}

async function dispatchAction(params, connection) {
	const { channel, action, clientSeq } = params
	const origin = { clientId: connection.clientId, clientSeq }
	if (action.type === "session/activeClientSet") return setActiveClient(channel, action.activeClient, connection, origin)
	if (action.type === "chat/toolCallComplete") {
		const owned = clientToolCalls.get(action.toolCallId)
		if (!owned || owned.clientId !== connection.clientId) {
			log(`rejected toolCallComplete for ${action.toolCallId} from ${connection.clientId}`)
			return rejectToSender(connection, channel, action, origin, "not the owning client")
		}
		commit(channel, action, origin)
		clientToolCalls.delete(action.toolCallId)
		await resumeHook(`result:${channel}:${action.toolCallId}`, {
			success: action.result.success,
			message: action.result.success ? "diff shown" : (action.result.error?.message ?? "failed"),
		})
		return
	}
	commit(channel, action, origin)
	if (action.type === "chat/turnStarted") await startTurn(channel, action)
	if (action.type === "chat/toolCallConfirmed") {
		await resumeHook(`confirm:${channel}:${action.toolCallId}`, { approved: action.approved, clientId: connection.clientId })
	}
}

async function removeActiveClient(sessionChannel, clientId) {
	activeClientConnections.delete(`${sessionChannel}|${clientId}`)
	commit(sessionChannel, { type: "session/activeClientRemoved", clientId })
	for (const [toolCallId, call] of clientToolCalls) {
		if (call.clientId !== clientId || sessionOfChat(call.chat) !== sessionChannel) continue
		commit(call.chat, {
			type: "chat/toolCallComplete",
			turnId: call.turnId,
			toolCallId,
			result: { success: false, pastTenseMessage: "Client disconnected", error: { message: "client disconnected", code: "cancelled" } },
		})
		clientToolCalls.delete(toolCallId)
		await resumeHook(`result:${call.chat}:${toolCallId}`, { success: false, message: "client disconnected" })
	}
	log(`removed active client ${clientId} from ${sessionChannel}`)
}

function onDisconnect(connection) {
	for (const channel of connection.subscriptions) subscribers.get(channel)?.delete(connection)
	for (const sessionChannel of connection.activeIn) {
		const key = `${sessionChannel}|${connection.clientId}`
		setTimeout(() => {
			if (activeClientConnections.get(key) === connection) {
				removeActiveClient(sessionChannel, connection.clientId).catch((error) => log("remove failed:", error))
			}
		}, GRACE_MS)
	}
	lastBusyAt = Date.now()
}

const handlers = {
	initialize(params, connection) {
		connection.clientId = params.clientId
		const snapshots = (params.initialSubscriptions ?? []).map((channel) => subscribe(connection, channel))
		return { protocolVersion: PROTOCOL_VERSION, serverSeq, serverInfo: { name: "zoo-daemon-spike", version: "0.0.0" }, snapshots }
	},
	subscribe: (params, connection) => ({ snapshot: subscribe(connection, params.channel) }),
	unsubscribe(params, connection) {
		subscribers.get(params.channel)?.delete(connection)
		connection.subscriptions.delete(params.channel)
		return {}
	},
	createSession,
	listSessions: () => ({ items: [...states.keys()].filter((c) => c.startsWith("ahp-session:")).map(sessionSummary) }),
	ping: () => ({}),
	dispatchAction,
	// Spike-only probes outside AHP: a real host would surface MCP tools as session customizations.
	"zoo/mcpCall"(params) {
		const context = sessionContexts.get(params.session)
		if (!context) throw rpcError(-32602, `unknown session ${params.session}`)
		if (!context.trusted) throw rpcError(-32001, "workspace is not trusted")
		return mcp.call(params.server, context, params.tool)
	},
	"zoo/mcpInstances": () => ({ instances: mcp.list() }),
}

async function onMessage(connection, text) {
	const message = JSON.parse(text)
	const handler = handlers[message.method]
	if (message.id === undefined) {
		if (handler) await Promise.resolve(handler(message.params, connection)).catch((error) => log(message.method, "failed:", error))
		return
	}
	try {
		if (!handler) throw rpcError(-32601, `method not found: ${message.method}`)
		const result = await handler(message.params, connection)
		connection.socket.send(JSON.stringify({ jsonrpc: "2.0", id: message.id, result }))
	} catch (error) {
		connection.socket.send(
			JSON.stringify({ jsonrpc: "2.0", id: message.id, error: { code: error.rpcCode ?? -32603, message: error.message } }),
		)
	}
}

rebuildFromActionLog()
if (!states.has(ROOT)) {
	createState(ROOT, {
		agents: [
			{
				provider: "zoo",
				displayName: "Zoo Code",
				description: "Zoo Code agent (daemon spike)",
				models: [{ id: "scripted", name: "Scripted model", provider: "zoo" }],
			},
		],
		activeSessions: 0,
	})
}

const world = createWorld({ dataDir: paths.world, recoverActiveRuns: true })
const bundle = import(pathToFileURL(join(outDir, "combined.mjs")).href).then((mod) => mod.POST)
world.registerHandler("__wkf_workflow_", async (request) => (await bundle)(request))
await world.start()
setWorld(world)

const token = randomBytes(24).toString("hex")
const server = new WebSocketServer({
	host: "127.0.0.1",
	port: 0,
	verifyClient: ({ req }) => new URL(req.url, "http://localhost").searchParams.get("tkn") === token,
})
await new Promise((resolve) => server.once("listening", resolve))
server.on("connection", (socket) => {
	const connection = { socket, clientId: undefined, subscriptions: new Set(), activeIn: new Set() }
	socket.on("message", (data) => onMessage(connection, data.toString()).catch((error) => log("message failed:", error)))
	socket.on("close", () => onDisconnect(connection))
	lastBusyAt = Date.now()
})

const registration = { pid: process.pid, port: server.address().port, token, protocolVersion: PROTOCOL_VERSION, startedAt: Date.now() }
writeFileSync(`${paths.registration}.${process.pid}`, JSON.stringify(registration))
renameSync(`${paths.registration}.${process.pid}`, paths.registration)
log(`listening on ${registration.port}`)

setInterval(async () => {
	const idle = server.clients.size === 0 && runningSteps === 0 && Date.now() - lastBusyAt > IDLE_MS
	if (!idle) return
	log("idle, shutting down")
	try {
		if (JSON.parse(readFileSync(paths.registration, "utf8")).pid === process.pid) rmSync(paths.registration)
	} catch {}
	server.close()
	await mcp.closeAll()
	await world.close?.()
	lock.close()
	process.exit(0)
}, 250).unref?.()
