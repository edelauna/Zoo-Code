// Web kernel spike: one leader tab per workspace runs tasks from an IndexedDB journal; other tabs are clients.
import * as vscode from "vscode"
import { type IDBPDatabase, openDB } from "idb"

type Step = "model" | "approval" | "tool-write" | "tool-bash" | "provider-cors"
const STEPS: Step[] = ["model", "approval", "tool-write", "tool-bash", "provider-cors"]

interface JournalEntry {
	taskId: string
	seq: number
	kind: "task-created" | "step-started" | "step-completed" | "approved" | "task-completed"
	step?: Step
	result?: unknown
	tabId: string
	at: number
}

interface TaskRecord {
	taskId: string
	lastSeq: number
	status: "running" | "completed"
}

const tabId = crypto.randomUUID().slice(0, 8)
const log = (event: string, data: Record<string, unknown> = {}) =>
	console.log(`[zoo-spike] ${JSON.stringify({ event, tabId, at: Date.now(), ...data })}`)
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms))

let db: IDBPDatabase
let role: "leader" | "follower" = "follower"
let channel: BroadcastChannel
let executorUrl: string
let workspaceRoot: vscode.Uri
const approvals = new Map<string, () => void>()

export async function activate(context: vscode.ExtensionContext) {
	workspaceRoot = vscode.workspace.workspaceFolders?.[0]?.uri ?? context.globalStorageUri
	const workspaceKey = workspaceRoot.toString()
	executorUrl = vscode.Uri.joinPath(context.extensionUri, "dist/executor.js").toString(true)

	log("activate", { workspaceKey, probes: await probeHost(), secretFromLastSession: await context.secrets.get("spike-secret") })
	log("nested-worker-probe", { probe: await probeNestedWorker() })

	db = await openDB("zoo-spike-journal", 1, {
		upgrade(database) {
			database.createObjectStore("journal", { keyPath: ["taskId", "seq"] })
			database.createObjectStore("tasks", { keyPath: "taskId" })
		},
	})

	channel = new BroadcastChannel(`zoo-spike:${workspaceKey}`)
	channel.onmessage = (event) => onChannelMessage(event.data)

	void navigator.locks.request(`zoo-kernel:${workspaceKey}`, async () => {
		role = "leader"
		log("became-leader")
		await resumeUnfinishedTasks()
		return new Promise(() => {})
	})
	await sleep(200)
	log("role", { role })

	context.subscriptions.push(
		vscode.commands.registerCommand("zooSpike.startTask", () => send({ type: "start-task", from: tabId })),
		vscode.commands.registerCommand("zooSpike.approve", () => send({ type: "approve", from: tabId })),
		vscode.commands.registerCommand("zooSpike.dumpJournal", async () => log("journal", { entries: await db.getAll("journal") })),
		vscode.commands.registerCommand("zooSpike.setSecret", async () => {
			await context.secrets.store("spike-secret", `stored-by-${tabId}`)
			log("secret-stored")
		}),
	)
}

async function probeHost() {
	let estimate: unknown
	try {
		estimate = await navigator.storage.estimate()
	} catch (error) {
		estimate = String(error)
	}
	return {
		origin: self.location?.origin,
		crossOriginIsolated: self.crossOriginIsolated,
		sharedArrayBuffer: typeof SharedArrayBuffer !== "undefined",
		sharedWorker: typeof (globalThis as { SharedWorker?: unknown }).SharedWorker !== "undefined",
		locks: typeof navigator.locks !== "undefined",
		broadcastChannel: typeof BroadcastChannel !== "undefined",
		indexedDB: typeof indexedDB !== "undefined",
		opfs: typeof navigator.storage?.getDirectory === "function",
		persist: typeof (navigator.storage as { persist?: unknown })?.persist === "function",
		estimate,
	}
}

function probeNestedWorker(): Promise<unknown> {
	return new Promise((resolve) => {
		try {
			const worker = new Worker(executorUrl)
			const timer = setTimeout(() => resolve("timeout"), 10000)
			worker.onmessage = (event) => {
				clearTimeout(timer)
				worker.terminate()
				resolve(event.data)
			}
			worker.onerror = (event) => resolve(`error: ${event.message}`)
			worker.postMessage({ type: "probe" })
		} catch (error) {
			resolve(`throws: ${String(error)}`)
		}
	})
}

// A message is delivered to every other tab; the sending tab handles its own message too.
function send(message: Record<string, unknown>) {
	channel.postMessage(message)
	onChannelMessage(message)
}

function onChannelMessage(message: Record<string, unknown>) {
	if (message.type === "event") return log("client-saw", { event: message.event, from: message.from })
	if (role !== "leader") return
	if (message.type === "start-task") void runTask(crypto.randomUUID().slice(0, 8), message.from as string)
	if (message.type === "approve") {
		for (const [taskId, resolve] of approvals) {
			log("approval-received", { taskId, from: message.from })
			resolve()
		}
	}
}

function broadcast(event: Record<string, unknown>) {
	channel.postMessage({ type: "event", from: tabId, event })
}

async function append(taskId: string, entry: Omit<JournalEntry, "taskId" | "seq" | "tabId" | "at">, status?: TaskRecord["status"]) {
	const tx = db.transaction(["journal", "tasks"], "readwrite", { durability: "strict" })
	const tasks = tx.objectStore("tasks")
	const task = ((await tasks.get(taskId)) as TaskRecord | undefined) ?? { taskId, lastSeq: 0, status: "running" }
	const seq = task.lastSeq + 1
	await tx.objectStore("journal").put({ ...entry, taskId, seq, tabId, at: Date.now() })
	await tasks.put({ ...task, lastSeq: seq, status: status ?? task.status })
	await tx.done
	return seq
}

async function journalOf(taskId: string): Promise<JournalEntry[]> {
	return db.getAll("journal", IDBKeyRange.bound([taskId, 0], [taskId, Number.MAX_SAFE_INTEGER]))
}

async function resumeUnfinishedTasks() {
	const tasks = (await db.getAll("tasks")) as TaskRecord[]
	for (const task of tasks.filter((t) => t.status === "running")) {
		log("resume", { taskId: task.taskId })
		void runTask(task.taskId, "resume")
	}
}

async function runTask(taskId: string, requestedBy: string) {
	const history = await journalOf(taskId)
	if (history.length === 0) {
		await append(taskId, { kind: "task-created" })
		log("task-created", { taskId, requestedBy })
	}
	const completed = new Map(history.filter((e) => e.kind === "step-completed").map((e) => [e.step, e.result]))
	const approved = history.some((e) => e.kind === "approved")
	const results: Record<string, unknown> = Object.fromEntries(completed)
	for (const step of STEPS) {
		if (completed.has(step)) {
			log("step-replayed", { taskId, step })
			continue
		}
		if (step === "approval") {
			if (!approved) {
				broadcast({ kind: "awaiting-approval", taskId })
				log("awaiting-approval", { taskId })
				await new Promise<void>((resolve) => approvals.set(taskId, resolve))
				approvals.delete(taskId)
				await append(taskId, { kind: "approved" })
			}
			await append(taskId, { kind: "step-completed", step, result: "approved" })
			continue
		}
		const rerun = history.some((e) => e.kind === "step-started" && e.step === step)
		await append(taskId, { kind: "step-started", step })
		log("step-started", { taskId, step, rerun })
		const result = await runStep(step, taskId, results)
		results[step] = result
		await append(taskId, { kind: "step-completed", step, result })
		log("step-completed", { taskId, step, result })
	}
	await append(taskId, { kind: "task-completed" }, "completed")
	broadcast({ kind: "task-completed", taskId })
	log("task-completed", { taskId })
}

async function runStep(step: Step, taskId: string, results: Record<string, unknown>): Promise<unknown> {
	if (step === "model") {
		let text = ""
		for (const word of ["I", " will", " write", " hello.txt", " then", " grep", " it."]) {
			await sleep(400)
			text += word
			broadcast({ kind: "delta", taskId, content: word })
		}
		return text
	}
	if (step === "tool-write") {
		await sleep(3000)
		const uri = vscode.Uri.joinPath(workspaceRoot, "hello.txt")
		await vscode.workspace.fs.writeFile(uri, new TextEncoder().encode(`hello from task ${taskId}\nhello again\n`))
		return { wrote: uri.toString() }
	}
	if (step === "tool-bash") {
		const content = new TextDecoder().decode(await vscode.workspace.fs.readFile(vscode.Uri.joinPath(workspaceRoot, "hello.txt")))
		return runInExecutor("grep -c hello hello.txt && echo done >> hello.txt && wc -l < hello.txt", { "/work/hello.txt": content }, ["/work/hello.txt"])
	}
	if (step === "provider-cors") return probeProviders()
	return results
}

function runInExecutor(script: string, files: Record<string, string>, readBack: string[]) {
	return new Promise((resolve) => {
		const worker = new Worker(executorUrl)
		const id = crypto.randomUUID()
		const timer = setTimeout(() => {
			worker.terminate()
			resolve({ error: "timeout, worker terminated" })
		}, 15000)
		worker.onmessage = (event) => {
			clearTimeout(timer)
			worker.terminate()
			resolve(event.data)
		}
		worker.postMessage({ id, script, files, readBack })
	})
}

async function probe(name: string, url: string, init: RequestInit) {
	try {
		const response = await fetch(url, init)
		return { name, readable: true, status: response.status }
	} catch (error) {
		return { name, readable: false, error: String(error) }
	}
}

async function probeProviders() {
	const anthropicBody = JSON.stringify({ model: "claude-x", max_tokens: 1, messages: [{ role: "user", content: "hi" }] })
	const anthropicHeaders = { "content-type": "application/json", "x-api-key": "invalid", "anthropic-version": "2023-06-01" }
	return Promise.all([
		probe("anthropic-with-browser-header", "https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: { ...anthropicHeaders, "anthropic-dangerous-direct-browser-access": "true" },
			body: anthropicBody,
		}),
		probe("anthropic-without-browser-header", "https://api.anthropic.com/v1/messages", {
			method: "POST",
			headers: anthropicHeaders,
			body: anthropicBody,
		}),
		probe("openrouter", "https://openrouter.ai/api/v1/models", {}),
		probe("zoo-gateway", "https://www.zoocode.dev/api/gateway/v1/models", { headers: { authorization: "Bearer invalid" } }),
	])
}
