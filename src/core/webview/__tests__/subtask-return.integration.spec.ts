import * as fs from "node:fs/promises"
import { readFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import * as vscode from "vscode"
import { RooCodeEventName, historyItemSchema, type HistoryItem } from "@roo-code/types"
import { providerIdentifiers } from "@roo-code/types/provider-identifiers"

import { makeExtensionContext, makeUri } from "../../../test-utils/vscode"
import { ContextProxy } from "../../config/ContextProxy"
import { presentAssistantMessage } from "../../assistant-message/presentAssistantMessage"
import { Task } from "../../task/Task"
import {
	TaskHistoryStore,
	readApiMessages,
	readTaskMessages,
	saveApiMessages,
	saveTaskMessages,
} from "../../task-persistence"
import * as taskMessages from "../../task-persistence/taskMessages"
import { ClineProvider } from "../ClineProvider"
import { WebviewFocusTracker } from "../WebviewFocusTracker"
import { GlobalFileNames } from "../../../shared/globalFileNames"

// Editor services and telemetry are external to the return protocol.
vi.mock("vscode", async (importOriginal) => ({
	...(await importOriginal<typeof import("vscode")>()),
	RelativePattern: class {
		constructor(
			readonly base: string,
			readonly pattern: string,
		) {}
	},
}))
vi.mock("../../../integrations/workspace/WorkspaceTracker", () => ({
	default: class {
		dispose() {}
	},
}))
vi.mock("../../../services/mcp/McpServerManager", () => ({
	McpServerManager: {
		getInstance: vi.fn().mockResolvedValue({ registerClient() {}, unregisterClient() {}, getAllServers: () => [] }),
		unregisterProvider: vi.fn(),
	},
}))
vi.mock("../../../services/skills/SkillsManager", () => ({
	SkillsManager: class {
		async initialize() {}
		async dispose() {}
	},
}))
vi.mock("@roo-code/telemetry", async (importOriginal) => ({
	...(await importOriginal<typeof import("@roo-code/telemetry")>()),
	TelemetryService: {
		instance: {
			setProvider: vi.fn(),
			captureTaskCreated: vi.fn(),
			captureTaskRestarted: vi.fn(),
			captureTaskCompleted: vi.fn(),
			captureEvent: vi.fn(),
			captureTaskAborted: vi.fn(),
		},
	},
}))

function history(id: string, overrides: Partial<HistoryItem> = {}): HistoryItem {
	return { id, number: 1, ts: 1, task: id, tokensIn: 0, tokensOut: 0, totalCost: 0, status: "active", ...overrides }
}

function savedCompletion(storage: string) {
	const read = (id: string, file: string) => readFileSync(path.join(storage, "tasks", id, file), "utf8")
	return {
		child: historyItemSchema.parse(JSON.parse(read("child", GlobalFileNames.historyItem))),
		parent: historyItemSchema.parse(JSON.parse(read("parent", GlobalFileNames.historyItem))),
		ui: read("parent", GlobalFileNames.uiMessages),
		api: read("parent", GlobalFileNames.apiConversationHistory),
	}
}

async function waitForAsk(task: Task, count: number, ask: "tool" | "completion_result") {
	await vi.waitFor(
		() => {
			const asks = task.clineMessages.filter((message) => message.type === "ask")
			expect(asks).toHaveLength(count)
			expect(asks.at(-1)).toMatchObject({ ask })
			expect(asks.at(-1)?.partial).not.toBe(true)
		},
		{ timeout: 5_000 },
	)
}

async function prepareCompletion(task: Task, callId: string) {
	task.currentStreamingContentIndex = 0
	task.didAlreadyUseTool = false
	task.didRejectTool = false
	task.assistantMessageContent = [
		{
			type: "tool_use",
			id: callId,
			name: "attempt_completion",
			params: { result: "9" },
			nativeArgs: { result: "9" },
			partial: false,
		},
	]
	await task["addToApiConversationHistory"]({
		role: "assistant",
		content: [{ type: "tool_use", id: callId, name: "attempt_completion", input: { result: "9" } }],
	})
}

describe("subtask return production contract (#2677)", () => {
	let storage: string
	let provider: ClineProvider
	let child: Task
	let parent: Task | undefined
	let grandchildTask: Task | undefined

	beforeEach(async () => {
		parent = undefined
		grandchildTask = undefined
		storage = await fs.mkdtemp(path.join(os.tmpdir(), "subtask-return-"))
		const context = makeExtensionContext({ globalStorageUri: makeUri(storage) })
		const proxy = new ContextProxy(context)
		await proxy.initialize()
		await proxy.setValue("taskTitleGenerationEnabled", false)
		await proxy.setValue("enableCheckpoints", false)
		await proxy.setValue("apiProvider", providerIdentifiers.anthropic)
		provider = new ClineProvider(
			context,
			vscode.window.createOutputChannel("test"),
			"sidebar",
			proxy,
			new WebviewFocusTracker(),
		)
		await provider["taskHistoryStore"].initialized
		vi.spyOn(provider, "postStateToWebview").mockResolvedValue(undefined)
		vi.spyOn(provider, "postStateToWebviewThrottled").mockResolvedValue(undefined)
		const parentHistory = history("parent", {
			workspace: storage,
			status: "delegated",
			awaitingChildId: "child",
			delegatedToId: "child",
			childIds: ["child"],
		})
		const childHistory = history("child", { parentTaskId: "parent", rootTaskId: "parent" })
		await provider["taskHistoryStore"].upsert(parentHistory)
		await provider["taskHistoryStore"].upsert(childHistory)
		await saveTaskMessages({ taskId: "parent", globalStoragePath: storage, messages: [] })
		await saveApiMessages({
			taskId: "parent",
			globalStoragePath: storage,
			messages: [
				{ role: "assistant", content: [{ type: "tool_use", id: "new-child", name: "new_task", input: {} }] },
			],
		})
		child = new Task({
			provider,
			apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
			historyItem: childHistory,
			startTask: false,
			enableCheckpoints: false,
			workspacePath: storage,
			onCreated: provider["taskCreationCallback"],
		})
		await provider.addClineToStack(child)
		provider.on(RooCodeEventName.TaskCreated, (task) => {
			if (task instanceof Task && task.taskId === "parent") parent = task
		})
		// Stop at the next model request; restore, registry, and scheduling stay real.
		vi.spyOn(Task.prototype, "resumeAfterDelegation").mockResolvedValue(undefined)
		await prepareCompletion(child, "finish-child")
	})

	afterEach(async () => {
		await grandchildTask?.dispose()
		await child?.dispose()
		await parent?.dispose()
		await provider?.dispose()
		vi.restoreAllMocks()
		await fs.rm(storage, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 })
	})

	it("writes the legacy engine through the provider's store", async () => {
		const file = path.join(storage, "tasks", "parent", GlobalFileNames.historyItem)
		const persisted: unknown = JSON.parse(await fs.readFile(file, "utf8"))
		expect(persisted).toMatchObject({ engine: "legacy" })
	})

	it.each(["parent first", "child first", "overlapping requests"] as const)(
		"handles both selected tasks without recreating directories: %s",
		async (order) => {
			if (order === "overlapping requests") {
				let releaseCleanup!: () => void
				let historyDeleted!: () => void
				const cleanupMayStart = new Promise<void>((resolve) => {
					releaseCleanup = resolve
				})
				const parentHistoryDeleted = new Promise<void>((resolve) => {
					historyDeleted = resolve
				})
				const store = provider.taskHistoryStore
				const deleteMany = store.deleteMany.bind(store)
				vi.spyOn(store, "deleteMany").mockImplementationOnce(async (...args) => {
					const result = await deleteMany(...args)
					historyDeleted()
					await cleanupMayStart
					return result
				})
				const deleteSingle = vi.spyOn(store, "delete")
				const parentDeletion = provider.deleteTaskWithId("parent")
				await parentHistoryDeleted
				const childDeletion = provider.deleteTaskWithId(child.taskId)
				try {
					await new Promise<void>((resolve) => setImmediate(resolve))
					expect(deleteSingle).not.toHaveBeenCalled()
				} finally {
					releaseCleanup()
				}
				await expect(Promise.all([parentDeletion, childDeletion])).resolves.toEqual([true, true])
			} else {
				const first = order === "parent first" ? "parent" : child.taskId
				const second = first === "parent" ? child.taskId : "parent"
				await expect(provider.deleteTaskWithId(first)).resolves.toBe(true)
				await expect(provider.deleteTaskWithId(second)).resolves.toBe(true)
			}
			for (const id of ["parent", child.taskId]) {
				await expect(fs.access(path.join(storage, "tasks", id))).rejects.toMatchObject({ code: "ENOENT" })
			}
		},
	)

	it("deletes while a history transition is waiting", async () => {
		let releaseTransition!: () => void
		const transitionGate = new Promise<void>((resolve) => {
			releaseTransition = resolve
		})
		const transition = provider["enqueueHistoryTaskTransition"](() => transitionGate)
		const deletion = provider.deleteTaskWithId("parent", false)
		const completed = vi.fn()
		void deletion.then(completed, completed)

		try {
			await vi.waitFor(() => expect(completed).toHaveBeenCalledWith(true))
		} finally {
			releaseTransition()
			await Promise.allSettled([transition, deletion])
		}
	})

	it("processes the next deletion after a rejected request", async () => {
		const failure = new Error("history deletion failed")
		vi.spyOn(provider.taskHistoryStore, "deleteMany").mockRejectedValueOnce(failure)

		await expect(provider.deleteTaskWithId("parent", false)).rejects.toBe(failure)
		await expect(provider.deleteTaskWithId("parent", false)).resolves.toBe(true)
	})

	it("reports an absent history with retained files as incomplete deletion", async () => {
		const dir = path.join(storage, "tasks", child.taskId)
		const file = path.join(dir, GlobalFileNames.historyItem)
		const messages = path.join(dir, GlobalFileNames.uiMessages)
		await fs.writeFile(messages, "[]")
		await fs.unlink(file)

		await expect(provider.deleteTaskWithId(child.taskId)).resolves.toBe(false)

		expect(await fs.readFile(messages, "utf8")).toBe("[]")
	})

	it("stops an owned live task before deleting its history", async () => {
		const abort = vi.spyOn(child, "abortTask")
		const removeHistory = vi.spyOn(provider.taskHistoryStore, "deleteMany")
		const childDir = path.join(storage, "tasks", child.taskId)

		await provider.deleteTaskWithId(child.taskId)

		expect(provider.getCurrentTask()).toBeUndefined()
		expect(abort).toHaveBeenCalledOnce()
		expect(abort.mock.invocationCallOrder[0]).toBeLessThan(removeHistory.mock.invocationCallOrder[0]!)
		await expect(fs.access(childDir)).rejects.toMatchObject({ code: "ENOENT" })
	})

	it.each(["foreign child", "owned grandchild", "owned branch"] as const)(
		"preserves or deletes a cascade branch based on ownership: %s",
		async (entry) => {
			const grandchild = history("grandchild", { parentTaskId: "child", rootTaskId: "parent" })
			await provider.taskHistoryStore.upsert(grandchild)
			const old = savedCompletion(storage)
			await provider.taskHistoryStore.upsert({ ...old.child, childIds: [grandchild.id] })
			if (entry !== "foreign child") {
				grandchildTask = new Task({
					provider,
					apiConfiguration: { apiProvider: providerIdentifiers.anthropic },
					historyItem: grandchild,
					startTask: false,
					enableCheckpoints: false,
					workspacePath: storage,
					onCreated: provider["taskCreationCallback"],
				})
				await provider.addClineToStack(grandchildTask)
			}
			const current = grandchildTask ?? child
			expect(provider.getCurrentTask()).toBe(current)
			const abort = vi.spyOn(current, "abortTask")
			const childFile = path.join(storage, "tasks", "child", GlobalFileNames.historyItem)
			const persisted = JSON.stringify({
				...old.child,
				childIds: [grandchild.id],
				engine: entry === "owned branch" ? "legacy" : "kernel",
			})
			await fs.writeFile(childFile, persisted)

			const removeHistory = vi.spyOn(provider.taskHistoryStore, "deleteMany")
			await expect(provider.deleteTaskWithId("parent")).resolves.toBe(entry === "owned branch")

			if (entry === "owned branch") {
				expect(abort).toHaveBeenCalledOnce()
				expect(abort.mock.invocationCallOrder[0]).toBeLessThan(removeHistory.mock.invocationCallOrder[0]!)
				for (const taskId of ["parent", "child", grandchild.id]) {
					await expect(fs.access(path.join(storage, "tasks", taskId))).rejects.toMatchObject({
						code: "ENOENT",
					})
				}
				return
			}
			expect(provider.getCurrentTask()).toBe(current)
			expect(abort).not.toHaveBeenCalled()
			expect(await fs.readFile(childFile, "utf8")).toBe(persisted)
			const grandchildFile = path.join(storage, "tasks", grandchild.id, GlobalFileNames.historyItem)
			expect(JSON.parse(await fs.readFile(grandchildFile, "utf8"))).toMatchObject(grandchild)
			await expect(fs.access(path.join(storage, "tasks", "parent"))).rejects.toMatchObject({ code: "ENOENT" })
		},
	)

	it.each(["closed", "changed within cascade", "moved out of focus without closing"] as const)(
		"handles the current task becoming %s before a cascade delete",
		async (change) => {
			const newCurrent =
				change === "closed"
					? undefined
					: ({ taskId: change === "changed within cascade" ? "parent" : "other" } as Task)
			const currentTask = vi.spyOn(provider, "getCurrentTask").mockReturnValue(child)
			vi.spyOn(provider.taskHistoryStore, "canDeleteTask").mockImplementation(async () => {
				if (change === "closed") provider["taskRegistry"].remove(child.taskId)
				currentTask.mockReturnValue(newCurrent)
				return true
			})
			const removeHistory = vi.spyOn(provider.taskHistoryStore, "deleteMany")

			if (change === "closed") {
				await expect(provider.deleteTaskWithId("parent")).resolves.toBe(true)
				expect(removeHistory).toHaveBeenCalledOnce()
				await expect(fs.access(path.join(storage, "tasks", "child"))).rejects.toMatchObject({ code: "ENOENT" })
			} else {
				await expect(provider.deleteTaskWithId("parent")).resolves.toBe(false)
				expect(removeHistory).not.toHaveBeenCalled()
			}
		},
	)

	it("does not publish an isolated completed status while the parent still awaits this child", async () => {
		const completed = vi.fn()
		provider.on(RooCodeEventName.TaskCompleted, completed)
		child.emit(RooCodeEventName.TaskCompleted, child.taskId, child.getTokenUsage(), child.toolUsage)
		await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1))
		expect(savedCompletion(storage).child.status).toBe("active")
		expect(savedCompletion(storage).parent).toMatchObject({ status: "delegated", awaitingChildId: "child" })
	})

	it.each([
		{ failure: "parent messages", approved: true },
		{ failure: "parent messages", approved: false },
		{ failure: "child history", approved: true },
		{ failure: "child history", approved: false },
	])("preserves parent ownership after $failure fails, retry approved=$approved", async ({ failure, approved }) => {
		const completed = vi.fn()
		const delegated = vi.fn()
		const atNotification: ReturnType<typeof savedCompletion>[] = []
		provider.on(RooCodeEventName.TaskCompleted, (...args) => {
			completed(...args)
			atNotification.push(savedCompletion(storage))
		})
		provider.on(RooCodeEventName.TaskDelegationCompleted, (...args) => {
			delegated(...args)
			atNotification.push(savedCompletion(storage))
		})
		if (failure === "parent messages") {
			vi.spyOn(taskMessages, "readTaskMessages").mockRejectedValueOnce(new Error("transient parent read failure"))
		} else {
			vi.spyOn(provider, "getTaskWithId").mockRejectedValueOnce(new Error("transient history read failure"))
		}
		const presenting = presentAssistantMessage(child, {}).then(
			() => undefined,
			(error: unknown) => error,
		)
		let askCount = 1
		if (failure === "parent messages") {
			await waitForAsk(child, askCount++, "tool")
			child.approveAsk()
		}
		await waitForAsk(child, askCount++, "completion_result")
		expect(provider["taskHistoryStore"].get("child")?.status).toBe("active")
		child.approveAsk()
		await waitForAsk(child, askCount, "tool")
		if (approved) child.approveAsk()
		else child.denyAsk()
		expect(await presenting).toBeUndefined()

		const fresh = new TaskHistoryStore(storage, { writer: "legacy" })
		try {
			await fresh.reconcile({ forceRefresh: true })
			if (approved) {
				expect(fresh.get("child")?.status).toBe("completed")
				expect(fresh.get("parent")).toMatchObject({ status: "active", completedByChildId: "child" })
				expect(fresh.get("parent")?.awaitingChildId).toBeUndefined()
				expect(await readTaskMessages({ taskId: "parent", globalStoragePath: storage })).toEqual([
					expect.objectContaining({ say: "subtask_result", text: "9", childTaskId: "child" }),
				])
				expect(await readApiMessages({ taskId: "parent", globalStoragePath: storage })).toContainEqual(
					expect.objectContaining({
						role: "user",
						content: [
							expect.objectContaining({
								type: "tool_result",
								tool_use_id: "new-child",
								content: "Subtask child completed.\n\nResult:\n9",
							}),
						],
					}),
				)
				expect(completed).toHaveBeenCalledTimes(1)
				expect(delegated).toHaveBeenCalledTimes(1)
				expect(atNotification).toHaveLength(2)
				for (const saved of atNotification) {
					expect(saved.child.status).toBe("completed")
					expect(saved.parent).toMatchObject({ status: "active", completedByChildId: "child" })
					expect(saved.parent.awaitingChildId).toBeUndefined()
					expect(saved.ui).toContain('"subtask_result"')
					expect(saved.api).toContain("Subtask child completed.")
				}
				await vi.waitFor(() => expect(parent?.resumeAfterDelegation).toHaveBeenCalledTimes(1))
			} else {
				expect(fresh.get("child")?.status).toBe("active")
				expect(fresh.get("parent")).toMatchObject({ status: "delegated", awaitingChildId: "child" })
				expect(await readTaskMessages({ taskId: "parent", globalStoragePath: storage })).toEqual([])
				expect(completed).not.toHaveBeenCalled()
				expect(delegated).not.toHaveBeenCalled()
				expect(parent).toBeUndefined()
			}
		} finally {
			fresh.dispose()
		}
	})
	it.each(["active", "delegated"] as const)(
		"keeps a child retryable when both handoffs fail and its %s parent still awaits it",
		async (parentStatus) => {
			await provider["taskHistoryStore"].atomicReadAndUpdate("parent", (item) => ({
				...item,
				status: parentStatus,
			}))
			const completed = vi.fn()
			provider.on(RooCodeEventName.TaskCompleted, completed)
			vi.spyOn(taskMessages, "readTaskMessages")
				.mockRejectedValueOnce(new Error("first parent read failure"))
				.mockRejectedValueOnce(new Error("second parent read failure"))
			const presenting = presentAssistantMessage(child, {}).then(
				() => undefined,
				(error: unknown) => error,
			)
			const asks = ["tool", "completion_result", "tool"] as const
			for (const [index, ask] of asks.entries()) {
				await waitForAsk(child, index + 1, ask)
				child.approveAsk()
			}
			expect(await presenting).toBeUndefined()
			await vi.waitFor(() => expect(completed).toHaveBeenCalledTimes(1))
			const saved = savedCompletion(storage)
			expect(saved.child.status).toBe("active")
			expect(saved.parent).toMatchObject({ status: parentStatus, awaitingChildId: "child" })
			expect(saved.ui).toBe("[]")

			await prepareCompletion(child, "finish-child-again")
			const retrying = presentAssistantMessage(child, {}).then(
				() => undefined,
				(error: unknown) => error,
			)
			await waitForAsk(child, 4, "tool")
			child.approveAsk()
			expect(await retrying).toBeUndefined()
			expect(savedCompletion(storage).child.status).toBe("completed")
			expect(savedCompletion(storage).parent.awaitingChildId).toBeUndefined()
			await vi.waitFor(() => expect(parent?.resumeAfterDelegation).toHaveBeenCalledTimes(1))
		},
	)
	it.each(["active", "interrupted", "delegated", "completed"] as const)(
		"validates %s children through the provider before parent writes",
		async (status) => {
			await provider["taskHistoryStore"].atomicReadAndUpdate("child", (item) => ({ ...item, status }))
			const before = savedCompletion(storage)
			const returning = provider.reopenParentFromDelegation({
				parentTaskId: "parent",
				childTaskId: "child",
				completionResultSummary: "result",
			})
			if (status === "active" || status === "interrupted") {
				await expect(returning).resolves.toBe(true)
				expect(savedCompletion(storage).child.status).toBe("completed")
				expect(savedCompletion(storage).parent.awaitingChildId).toBeUndefined()
			} else {
				await expect(returning).rejects.toThrow("Invalid task status transition")
				expect(savedCompletion(storage)).toEqual(before)
			}
		},
	)

	it("rejects a resumed delegated child before changing parent messages", async () => {
		await provider["taskHistoryStore"].upsert(
			history("grandchild", {
				parentTaskId: "child",
				rootTaskId: "parent",
			}),
		)
		await provider["taskHistoryStore"].atomicReadAndUpdate("child", (item) => ({
			...item,
			status: "delegated",
			awaitingChildId: "grandchild",
			delegatedToId: "grandchild",
			childIds: ["grandchild"],
		}))
		const stored = (await provider.getTaskWithId("child")).historyItem
		child = await provider.createTaskWithHistoryItem(stored, { startTask: false })
		await prepareCompletion(child, "delegated-child-finish")
		const reopening = vi.spyOn(provider, "reopenParentFromDelegation")
		const presenting = presentAssistantMessage(child, {}).then(
			() => undefined,
			(error: unknown) => error,
		)
		await waitForAsk(child, 1, "completion_result")
		child.approveAsk()
		await waitForAsk(child, 2, "tool")
		child.approveAsk()
		await presenting
		expect(reopening).toHaveBeenCalledTimes(1)
		await expect(reopening.mock.results[0].value).rejects.toThrow(
			"Invalid task status transition: delegated → completed",
		)
		const saved = savedCompletion(storage)
		expect(saved.child.status).toBe("delegated")
		expect(saved.parent).toMatchObject({ status: "delegated", awaitingChildId: "child" })
		expect(saved.api).not.toContain("Subtask child completed.")
		expect(saved.ui).toBe("[]")
	})
})
