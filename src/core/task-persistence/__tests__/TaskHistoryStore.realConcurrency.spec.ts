import * as fs from "fs/promises"
import * as os from "os"
import * as path from "path"

import type { HistoryItem, TaskEngine } from "@roo-code/types"
import type { MockInstance } from "vitest"

import { TaskHistoryStore } from "../TaskHistoryStore"
import { OwnershipRejectedError } from "../taskStoreConcurrency"

// Wrap the real fs/promises so a test can pause inside the per-file lock
// while every call still runs against the real filesystem.
vi.mock("fs/promises", async () => {
	const actual = await vi.importActual<typeof import("fs/promises")>("fs/promises")
	return { ...actual, readFile: vi.fn(actual.readFile) }
})

type WriteTaskFile = (
	item: HistoryItem,
	delta?: Partial<HistoryItem>,
	creationEngine?: TaskEngine,
) => Promise<HistoryItem>

interface WriteBarrier {
	arrivals(): number
	dispose(): void
}

function synchronizeNextWrites(stores: TaskHistoryStore[], timeoutMs = 2_000): WriteBarrier {
	let arrivals = 0
	let release!: () => void
	let rejectBarrier!: (error: Error) => void
	let settled = false
	let timer: ReturnType<typeof setTimeout> | undefined
	const barrier = new Promise<void>((resolve, reject) => {
		rejectBarrier = reject
		release = () => {
			if (settled) return
			settled = true
			if (timer) clearTimeout(timer)
			resolve()
		}
		timer = setTimeout(() => {
			if (settled) return
			settled = true
			reject(new Error(`Only ${arrivals}/${stores.length} stores reached writeTaskFile within ${timeoutMs}ms`))
		}, timeoutMs)
	})
	void barrier.catch(() => {})

	for (const store of stores) {
		const value: unknown = Reflect.get(store, "writeTaskFile")
		if (typeof value !== "function") throw new Error("TaskHistoryStore.writeTaskFile is unavailable")
		const original = value.bind(store) as WriteTaskFile
		Reflect.set(
			store,
			"writeTaskFile",
			async (historyItem: HistoryItem, delta?: Partial<HistoryItem>, creationEngine?: TaskEngine) => {
				arrivals++
				if (arrivals === stores.length) release()
				await barrier
				return original(historyItem, delta, creationEngine)
			},
		)
	}

	return {
		arrivals: () => arrivals,
		dispose: () => {
			if (settled) return
			settled = true
			if (timer) clearTimeout(timer)
			rejectBarrier(new Error("Write barrier disposed before all stores arrived"))
		},
	}
}

function item(id: string): HistoryItem {
	return {
		id,
		number: 1,
		ts: 1,
		task: id,
		tokensIn: 0,
		tokensOut: 0,
		totalCost: 0,
		status: "active",
		childIds: [],
	}
}

function createAction(actionId: string, message: string) {
	return {
		kind: "create_subtask" as const,
		actionId,
		approvalText: "{}",
		mode: "code",
		message,
		todos: [],
	}
}

describe("TaskHistoryStore real cross-host locking", () => {
	it.each(["legacy", "kernel"] as const)("keeps the %s stamp after creation and updates", async (writer) => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-writer-"))
		const store = new TaskHistoryStore(storagePath, { writer })
		try {
			await store.initialize()
			const record = item("new-owner")
			await store.upsert({ ...record, engine: undefined })
			expect(store.get(record.id)?.engine).toBe(writer)
			await store.upsert({ ...record, task: "Changed" })
			expect(store.get(record.id)).toMatchObject({ engine: writer, task: "Changed" })
		} finally {
			store.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("rejects a foreign marker on creation", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-explicit-owner-"))
		const store = new TaskHistoryStore(storagePath, { writer: "legacy" })
		try {
			await expect(store.upsert({ ...item("explicit-owner"), engine: "kernel" })).rejects.toBeInstanceOf(
				OwnershipRejectedError,
			)
			expect(store.get("explicit-owner")).toBeUndefined()
		} finally {
			store.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("keeps an existing legacy record unmarked on a cold-cache update", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-unmarked-"))
		const store = new TaskHistoryStore(storagePath, { writer: "legacy" })
		try {
			await store.initialize()
			const record = item("unmarked-owner")
			const directory = path.join(storagePath, "tasks", record.id)
			await fs.mkdir(directory, { recursive: true })
			const file = path.join(directory, "history_item.json")
			await fs.writeFile(file, JSON.stringify(record))
			await expect(store.upsert({ ...record, engine: "kernel" })).rejects.toBeInstanceOf(OwnershipRejectedError)
			await store.upsert({ ...record, task: "Changed" })
			expect(store.get(record.id)?.engine).toBeUndefined()
			expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ ...record, task: "Changed" })
		} finally {
			store.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("rejects a stale foreign upsert and refreshes its cache", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-existing-owner-"))
		const legacy = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const kernel = new TaskHistoryStore(storagePath, { writer: "kernel" })
		try {
			await Promise.all([legacy.initialize(), kernel.initialize()])
			const record = item("owned")
			await kernel.upsert(record)
			await expect(legacy.upsert({ ...record, engine: "legacy" })).rejects.toBeInstanceOf(OwnershipRejectedError)
			expect(legacy.get(record.id)?.engine).toBe("kernel")
			await expect(legacy.upsert({ ...record, engine: undefined, task: "Updated" })).rejects.toBeInstanceOf(
				OwnershipRejectedError,
			)
			expect(legacy.get(record.id)).toMatchObject({ engine: "kernel", task: record.task })
		} finally {
			legacy.dispose()
			kernel.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("keeps the cached engine when an upsert recreates a missing record", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-recreate-owner-"))
		const store = new TaskHistoryStore(storagePath, { writer: "kernel" })
		try {
			await store.initialize()
			const record = item("recreated-owner")
			await store.upsert(record)
			const file = path.join(storagePath, "tasks", record.id, "history_item.json")
			await fs.unlink(file)

			await store.upsert({ ...record, engine: "legacy" })
			expect(JSON.parse(await fs.readFile(file, "utf8"))).toMatchObject({ engine: "kernel" })
			await fs.unlink(file)

			await store.upsert({ ...record, engine: undefined })
			expect(JSON.parse(await fs.readFile(file, "utf8"))).toMatchObject({ engine: "kernel" })
		} finally {
			store.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it.each([
		{ operation: "upsert", write: (store: TaskHistoryStore, task: HistoryItem) => store.upsert(task) },
		{
			operation: "atomicReadAndUpdate",
			write: (store: TaskHistoryStore, task: HistoryItem) => store.atomicReadAndUpdate(task.id, () => task),
		},
		{
			operation: "upsertCore with transition bypass",
			write: (store: TaskHistoryStore, task: HistoryItem) =>
				store["upsertCore"](task, { skipTransitionCheck: true }),
		},
	])("checks the persisted engine during $operation", async ({ write }) => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-guard-"))
		const store = new TaskHistoryStore(storagePath, { writer: "legacy" })
		try {
			await store.initialize()
			const task = item("ownership-guard")
			await store.upsert(task)
			await write(store, { ...task, task: "Allowed" })
			const pathOnDisk = path.join(storagePath, "tasks", task.id, "history_item.json")
			expect(JSON.parse(await fs.readFile(pathOnDisk, "utf8"))).toMatchObject({ task: "Allowed" })
			const foreign = { ...task, engine: "kernel", task: "Owned by peer" }
			const persisted = JSON.stringify(foreign)
			await fs.writeFile(pathOnDisk, persisted)

			await expect(write(store, { ...task, task: "Rejected" })).rejects.toBeInstanceOf(OwnershipRejectedError)
			expect(await fs.readFile(pathOnDisk, "utf8")).toBe(persisted)
			expect(store.get(task.id)).toEqual(foreign)
		} finally {
			store.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("lets the legacy writer recreate an unmarked cached record without stamping it", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-own-recreate-"))
		const store = new TaskHistoryStore(storagePath, { writer: "legacy" })
		try {
			const record = item("legacy-recreate")
			const directory = path.join(storagePath, "tasks", record.id)
			await fs.mkdir(directory, { recursive: true })
			const file = path.join(directory, "history_item.json")
			await fs.writeFile(file, JSON.stringify(record))
			await store.initialize()
			await fs.unlink(file)
			await store.upsert({ ...record, task: "Updated" })
			expect(JSON.parse(await fs.readFile(file, "utf8"))).toEqual({ ...record, task: "Updated" })
		} finally {
			store.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("rejects recreation of a cached legacy record by a kernel writer", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-foreign-recreate-"))
		const store = new TaskHistoryStore(storagePath, { writer: "kernel" })
		try {
			const record = item("legacy-recreate")
			const directory = path.join(storagePath, "tasks", record.id)
			await fs.mkdir(directory, { recursive: true })
			const file = path.join(directory, "history_item.json")
			await fs.writeFile(file, JSON.stringify(record))
			await store.initialize()
			expect(store.get(record.id)?.id).toBe(record.id)
			await fs.unlink(file)
			await expect(store.upsert(record)).rejects.toBeInstanceOf(OwnershipRejectedError)
			await expect(store.upsert(record)).rejects.toBeInstanceOf(OwnershipRejectedError)
			await expect(fs.readFile(file)).rejects.toMatchObject({ code: "ENOENT" })
			expect(store.get(record.id)).toEqual(record)
		} finally {
			store.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("preserves invalid disk ownership data and rejects the write", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-invalid-owner-"))
		const store = new TaskHistoryStore(storagePath, { writer: "legacy" })
		try {
			const record = item("invalid-owner")
			await store.upsert(record)
			const file = path.join(storagePath, "tasks", record.id, "history_item.json")
			for (const disk of [{ ...record, engine: null }, { engine: "kernel" }]) {
				const persisted = JSON.stringify(disk)
				await fs.writeFile(file, persisted)
				await expect(store.upsert(record)).rejects.toBeInstanceOf(OwnershipRejectedError)
				expect(await fs.readFile(file, "utf8")).toBe(persisted)
			}
		} finally {
			store.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("rejects an explicit owner removal by the current writer", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-remove-owner-"))
		const store = new TaskHistoryStore(storagePath, { writer: "legacy" })
		try {
			const record = item("keep-owner")
			await store.upsert(record)
			await expect(store.upsert({ ...record, engine: undefined })).rejects.toBeInstanceOf(OwnershipRejectedError)
			expect(store.get(record.id)?.engine).toBe("legacy")
		} finally {
			store.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("keeps the winning owner when two cold caches create the same record", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-writer-race-"))
		const legacy = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const kernel = new TaskHistoryStore(storagePath, { writer: "kernel" })
		const barrier = synchronizeNextWrites([legacy, kernel])
		try {
			await Promise.all([legacy.initialize(), kernel.initialize()])
			const record = item("shared-owner")
			const results = await Promise.allSettled([legacy.upsert(record), kernel.upsert(record)])
			expect(results.filter(({ status }) => status === "fulfilled")).toHaveLength(1)
			const rejection = results.find(({ status }) => status === "rejected")
			expect(rejection).toMatchObject({ status: "rejected", reason: expect.any(OwnershipRejectedError) })
			const disk: unknown = JSON.parse(
				await fs.readFile(path.join(storagePath, "tasks", record.id, "history_item.json"), "utf8"),
			)
			expect(disk).toMatchObject({ engine: expect.stringMatching(/^(legacy|kernel)$/) })
			expect(disk).toMatchObject({ engine: legacy.get(record.id)?.engine })
			expect(disk).toMatchObject({ engine: kernel.get(record.id)?.engine })
		} finally {
			barrier.dispose()
			legacy.dispose()
			kernel.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it.each([
		{ foreign: "first", engine: "kernel" },
		{ foreign: "second", engine: "kernel" },
		{ foreign: "second", engine: "future-engine" },
	])("changes neither record when the $foreign owner is $engine", async ({ foreign, engine }) => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-foreign-pair-"))
		const store = new TaskHistoryStore(storagePath, { writer: "legacy" })
		try {
			await store.initialize()
			await store.upsert(item("first"))
			await store.upsert(item("second"))
			const foreignFile = path.join(storagePath, "tasks", foreign, "history_item.json")
			await fs.writeFile(foreignFile, JSON.stringify({ ...item(foreign), engine }))
			const update = vi.fn((task: HistoryItem) => ({ ...task, task: "Changed" }))
			await expect(store.atomicUpdatePair("first", "second", update, update)).rejects.toBeInstanceOf(
				OwnershipRejectedError,
			)
			expect(update).not.toHaveBeenCalled()
			expect(store.get(foreign)?.engine).toBe(engine)
			for (const id of ["first", "second"]) {
				const file = path.join(storagePath, "tasks", id, "history_item.json")
				expect(JSON.parse(await fs.readFile(file, "utf8"))).toMatchObject({ task: id })
			}
		} finally {
			store.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it.each(["missing", "unreadable"])("rejects a pair before writing if peer history is %s", async (state) => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-pair-unavailable-"))
		const store = new TaskHistoryStore(storagePath, { writer: "legacy" })
		try {
			await store.initialize()
			await store.upsert(item("first"))
			await store.upsert(item("second"))
			const firstFile = path.join(storagePath, "tasks", "first", "history_item.json")
			const secondFile = path.join(storagePath, "tasks", "second", "history_item.json")
			const originalFirst = await fs.readFile(firstFile, "utf8")
			if (state === "missing") await fs.unlink(secondFile)
			else await fs.writeFile(secondFile, "{")

			await expect(
				store.atomicUpdatePair(
					"first",
					"second",
					(record) => ({ ...record, task: "updated first" }),
					(record) => ({ ...record, task: "updated second" }),
				),
			).rejects.toThrow("second missing or unreadable on disk")
			expect(await fs.readFile(firstFile, "utf8")).toBe(originalFirst)
			if (state === "missing") await expect(fs.access(secondFile)).rejects.toMatchObject({ code: "ENOENT" })
			else expect(await fs.readFile(secondFile, "utf8")).toBe("{")
		} finally {
			store.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("keeps and rolls forward an eligible partial pair after a late ownership change", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-pair-owner-cut-"))
		const store = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const fresh = new TaskHistoryStore(storagePath, { writer: "legacy" })
		try {
			await store.initialize()
			const parent = { ...item("parent"), status: "delegated" as const, awaitingChildId: "child" }
			const child = {
				...item("child"),
				parentTaskId: parent.id,
				pendingAction: createAction("awaited", "finish"),
			}
			await store.upsert(parent)
			await store.upsert(child)
			const parentFile = path.join(storagePath, "tasks", parent.id, "history_item.json")
			const baseWrite = store["writeTaskFile"].bind(store)
			const writeWithOwnerChange: WriteTaskFile = async (record, delta, creationEngine) => {
				const saved = await baseWrite(record, delta, creationEngine)
				if (record.id === child.id) {
					await fs.writeFile(parentFile, JSON.stringify({ ...parent, engine: "kernel" }))
				}
				return saved
			}
			store["writeTaskFile"] = writeWithOwnerChange

			await expect(
				store.atomicUpdatePair(
					child.id,
					parent.id,
					(record) => ({ ...record, status: "completed", pendingAction: undefined }),
					(record) => ({ ...record, status: "active", awaitingChildId: undefined }),
				),
			).rejects.toBeInstanceOf(OwnershipRejectedError)
			expect(store.get(child.id)).toMatchObject({ status: "completed" })
			expect(store.get(child.id)?.pendingAction).toBeUndefined()
			expect(JSON.parse(await fs.readFile(parentFile, "utf8"))).toMatchObject({
				status: "delegated",
				engine: "kernel",
				awaitingChildId: "child",
			})

			expect(store.get(parent.id)?.engine).toBe("kernel")
			// The rejected write leaves the child committed and the foreign parent unchanged.
			// Restore legacy ownership to exercise ADR-0005 roll-forward. Startup
			// reconciliation of an ownership mismatch is tracked in #18.
			await fs.writeFile(parentFile, JSON.stringify({ ...parent, engine: "legacy" }))
			await fresh.initialize()
			expect(fresh.get(parent.id)).toMatchObject({ status: "active", completedByChildId: child.id })
			expect(fresh.get(parent.id)?.awaitingChildId).toBeUndefined()
			expect(fresh.get(child.id)).toMatchObject({ status: "completed" })
			expect(fresh.get(child.id)?.pendingAction).toBeUndefined()
		} finally {
			store.dispose()
			fresh.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("preserves a recovered record instead of overwriting it during legacy migration", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-migrate-"))
		const store = new TaskHistoryStore(storagePath, { writer: "legacy" })
		try {
			const legacy = item("migrated")
			const committed = { ...legacy, task: "committed newer task", totalCost: 7 }
			const taskDir = path.join(storagePath, "tasks", legacy.id)
			await fs.mkdir(taskDir, { recursive: true })
			await fs.writeFile(path.join(taskDir, ".history_item.json.bak_1.tmp"), JSON.stringify(committed))
			await store.migrateFromGlobalState([legacy])
			expect(store.get(legacy.id)).toEqual(committed)
			expect(JSON.parse(await fs.readFile(path.join(taskDir, "history_item.json"), "utf8"))).toEqual(committed)
		} finally {
			store.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("preserves independent stale-cache deltas through the real per-file lock", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-real-lock-"))
		const storeA = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const storeB = new TaskHistoryStore(storagePath, { writer: "legacy" })
		let writeBarrier: WriteBarrier | undefined

		try {
			await storeA.initialize()
			await storeA.upsert(item("shared-task"))
			await storeB.initialize()
			writeBarrier = synchronizeNextWrites([storeA, storeB])

			await Promise.all([
				storeA.atomicReadAndUpdate("shared-task", (current) => ({ ...current, mode: "architect" })),
				storeB.atomicReadAndUpdate("shared-task", (current) => ({ ...current, totalCost: 42 })),
			])

			expect(writeBarrier.arrivals()).toBe(2)
			await storeA.invalidate("shared-task")
			expect(storeA.get("shared-task")).toMatchObject({ mode: "architect", totalCost: 42 })
		} finally {
			writeBarrier?.dispose()
			storeA.dispose()
			storeB.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("reports a bounded error when one store never reaches the write barrier", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-missed-barrier-"))
		const storeA = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const storeB = new TaskHistoryStore(storagePath, { writer: "legacy" })
		let writeBarrier: WriteBarrier | undefined

		try {
			await storeA.initialize()
			await storeA.upsert(item("shared-task"))
			await storeB.initialize()
			writeBarrier = synchronizeNextWrites([storeA, storeB], 50)

			await expect(
				storeA.atomicReadAndUpdate("shared-task", (current) => ({ ...current, mode: "architect" })),
			).rejects.toThrow("Only 1/2 stores reached writeTaskFile within 50ms")
			expect(writeBarrier.arrivals()).toBe(1)
		} finally {
			writeBarrier?.dispose()
			storeA.dispose()
			storeB.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("preserves a replacement pending action when a stale store settles the prior action", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-stale-settlement-"))
		const storeA = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const storeB = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const actionA = createAction("action-a", "action A")
		const actionB = { ...actionA, actionId: "action-b", message: "action B" }

		try {
			await storeA.initialize()
			await storeA.upsert({ ...item("shared-task"), pendingAction: actionA })
			await storeB.initialize()

			await storeB.atomicReadAndUpdate("shared-task", (current) => ({ ...current, pendingAction: actionB }))
			expect(storeA.get("shared-task")?.pendingAction).toEqual(actionA)

			const authoritative = await storeA.clearPendingActionIfMatching("shared-task", actionA.actionId)
			expect(authoritative.pendingAction).toEqual(actionB)
			expect(storeA.get("shared-task")?.pendingAction).toEqual(actionB)
			await storeB.invalidate("shared-task")

			expect(storeB.get("shared-task")?.pendingAction).toEqual(actionB)
		} finally {
			storeA.dispose()
			storeB.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("clears a matching create_subtask action from disk and refreshes the cache", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-compare-clear-"))
		const storeA = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const storeB = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const actionA = createAction("action-a", "action A")

		try {
			await storeA.initialize()
			await storeA.upsert({ ...item("shared-task"), pendingAction: actionA })
			await storeB.initialize()

			const authoritative = await storeA.clearPendingActionIfMatching("shared-task", actionA.actionId)

			expect(authoritative.pendingAction).toBeUndefined()
			expect(storeA.get("shared-task")?.pendingAction).toBeUndefined()
			await storeB.invalidate("shared-task")
			expect(storeB.get("shared-task")?.pendingAction).toBeUndefined()
			expect(storeB.get("shared-task")).toMatchObject({ id: "shared-task", status: "active" })
		} finally {
			storeA.dispose()
			storeB.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("preserves a matching create_subtask action on a completed record", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-completed-settlement-"))
		const store = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const pendingAction = createAction("action-a", "action A")
		const completed: HistoryItem = { ...item("shared-task"), status: "completed", pendingAction }
		const filePath = path.join(storagePath, "tasks", completed.id, "history_item.json")

		try {
			await store.initialize()
			await store.upsert(completed)

			const beforeDisk = JSON.parse(await fs.readFile(filePath, "utf8")) as HistoryItem
			const persisted = { ...completed, engine: "legacy" }
			expect({ cache: store.get(completed.id), disk: beforeDisk }).toEqual({ cache: persisted, disk: persisted })

			const returned = await store.clearPendingActionIfMatching(completed.id, pendingAction.actionId)
			const afterDisk = JSON.parse(await fs.readFile(filePath, "utf8")) as HistoryItem

			expect({ returned, disk: afterDisk, cache: store.get(completed.id) }).toEqual({
				returned: persisted,
				disk: persisted,
				cache: persisted,
			})
		} finally {
			store.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("clears a matching action from disk even when the calling store cache is stale", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-disk-compare-clear-"))
		const storeA = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const storeB = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const actionA = createAction("action-a", "action A")

		try {
			await storeA.initialize()
			await storeA.upsert(item("shared-task"))
			await storeB.initialize()

			await storeB.atomicReadAndUpdate("shared-task", (current) => ({ ...current, pendingAction: actionA }))

			const authoritative = await storeA.clearPendingActionIfMatching("shared-task", actionA.actionId)

			expect(authoritative.pendingAction).toBeUndefined()
			await storeB.invalidate("shared-task")
			expect(storeB.get("shared-task")?.pendingAction).toBeUndefined()
		} finally {
			storeA.dispose()
			storeB.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("preserves a different-kind pending action with the same action ID", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-different-kind-"))
		const storeA = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const finishAction = {
			kind: "finish_subtask" as const,
			actionId: "action-a",
			approvalText: "{}",
			parentTaskId: "parent-1",
			result: "done",
		}

		try {
			await storeA.initialize()
			await storeA.upsert({ ...item("shared-task"), pendingAction: finishAction })

			const authoritative = await storeA.clearPendingActionIfMatching("shared-task", finishAction.actionId)

			expect(authoritative.pendingAction).toEqual(finishAction)
			expect(storeA.get("shared-task")?.pendingAction).toEqual(finishAction)
		} finally {
			storeA.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("preserves the record when no pending action is persisted", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-no-action-"))
		const storeA = new TaskHistoryStore(storagePath, { writer: "legacy" })

		try {
			await storeA.initialize()
			await storeA.upsert(item("shared-task"))

			const authoritative = await storeA.clearPendingActionIfMatching("shared-task", "action-a")

			expect(authoritative.pendingAction).toBeUndefined()
			expect(authoritative).toMatchObject({ id: "shared-task", status: "active" })
		} finally {
			storeA.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("does not recreate a task deleted by another host before settlement", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-deleted-settlement-"))
		const storeA = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const storeB = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const actionA = createAction("action-a", "action A")

		try {
			await storeA.initialize()
			await storeA.upsert({ ...item("shared-task"), pendingAction: actionA })
			await storeB.initialize()

			await storeB.delete("shared-task")
			expect(storeA.get("shared-task")?.pendingAction).toEqual(actionA)

			await expect(storeA.clearPendingActionIfMatching("shared-task", actionA.actionId)).rejects.toThrow(
				"task shared-task not found",
			)
			expect(storeA.get("shared-task")).toBeUndefined()
			await storeB.invalidate("shared-task")
			expect(storeB.get("shared-task")).toBeUndefined()
		} finally {
			storeA.dispose()
			storeB.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("serializes deletion after settlement reads disk without recreating the record", async () => {
		// The read barrier and delete helper must use the same resolved file path.
		const storagePath = await fs.realpath(
			await fs.mkdtemp(path.join(os.tmpdir(), "task-history-delete-during-settlement-")),
		)
		const storeA = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const storeB = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const action = createAction("action-a", "action A")
		const filePath = path.join(storagePath, "tasks", "shared-task", "history_item.json")
		const actualFs = await vi.importActual<typeof import("fs/promises")>("fs/promises")
		let signalReadComplete!: () => void
		const readComplete = new Promise<void>((resolve) => {
			signalReadComplete = resolve
		})
		let releaseSettlement!: () => void
		const settlementCanContinue = new Promise<void>((resolve) => {
			releaseSettlement = resolve
		})

		try {
			await storeA.initialize()
			await storeA.upsert({ ...item("shared-task"), pendingAction: action })
			await storeB.initialize()

			// Pause settlement inside its locked disk read, then start a
			// deletion from another store so it targets the settlement's
			// read-to-commit window.
			vi.mocked(fs.readFile).mockImplementation(async (...args: Parameters<typeof fs.readFile>) => {
				const result = await actualFs.readFile(...args)
				if (args[0] === filePath) {
					signalReadComplete()
					await settlementCanContinue
				}
				return result
			})

			const settlement = storeA.clearPendingActionIfMatching("shared-task", action.actionId)
			await readComplete
			const deletion = storeB.delete("shared-task")
			let deletionSettled = false
			void deletion.finally(() => {
				deletionSettled = true
			})
			await new Promise((resolve) => setTimeout(resolve, 25))
			// The deletion must stay blocked while settlement holds the
			// per-file lock across its read-to-commit window.
			expect(deletionSettled).toBe(false)

			releaseSettlement()
			await expect(settlement).resolves.toMatchObject({ id: "shared-task", pendingAction: undefined })
			await deletion

			// The settlement committed first and the locked deletion
			// removed the file afterwards, so the record stays deleted
			// instead of being resurrected.
			await expect(fs.access(filePath)).rejects.toMatchObject({ code: "ENOENT" })
			await expect(storeA.clearPendingActionIfMatching("shared-task", action.actionId)).rejects.toThrow(
				"task shared-task not found",
			)
			expect(storeA.get("shared-task")).toBeUndefined()
			expect(storeB.get("shared-task")).toBeUndefined()
		} finally {
			vi.mocked(fs.readFile).mockImplementation(actualFs.readFile)
			storeA.dispose()
			storeB.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	it("rejects settlement for a task absent from the cache without creating it", async () => {
		const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-cache-miss-settlement-"))
		const store = new TaskHistoryStore(storagePath, { writer: "legacy" })
		const filePath = path.join(storagePath, "tasks", "missing-task", "history_item.json")

		try {
			await store.initialize()

			await expect(store.clearPendingActionIfMatching("missing-task", "action-a")).rejects.toThrow(
				"task missing-task not found in cache",
			)
			expect(store.get("missing-task")).toBeUndefined()
			await expect(fs.access(filePath)).rejects.toMatchObject({ code: "ENOENT" })
		} finally {
			store.dispose()
			await fs.rm(storagePath, { recursive: true, force: true })
		}
	})

	describe("setAutoTitleIfAbsent", () => {
		let warn: MockInstance<typeof console.warn>
		beforeEach(() => {
			warn = vi.spyOn(console, "warn").mockImplementation(() => {})
		})
		afterEach(() => {
			warn.mockRestore()
		})

		async function withTwoStores(
			run: (a: TaskHistoryStore, b: TaskHistoryStore, storagePath: string) => Promise<void>,
		) {
			const storagePath = await fs.mkdtemp(path.join(os.tmpdir(), "task-history-auto-title-"))
			const storeA = new TaskHistoryStore(storagePath, { writer: "legacy" })
			const storeB = new TaskHistoryStore(storagePath, { writer: "legacy" })
			try {
				await storeA.initialize()
				await storeA.upsert(item("shared-task"))
				await storeB.initialize()
				await run(storeA, storeB, storagePath)
			} finally {
				storeA.dispose()
				storeB.dispose()
				await fs.rm(storagePath, { recursive: true, force: true })
			}
		}

		const taskFile = (storagePath: string) => path.join(storagePath, "tasks", "shared-task", "history_item.json")

		it("writes the title and trims it", async () => {
			await withTwoStores(async (storeA, storeB, storagePath) => {
				const result = await storeA.setAutoTitleIfAbsent("shared-task", "  Fix login bug  ")
				expect(result.applied).toBe(true)
				expect(result.item?.autoTitle).toBe("Fix login bug")
				expect(JSON.parse(await fs.readFile(taskFile(storagePath), "utf8")).autoTitle).toBe("Fix login bug")
				await storeB.invalidate("shared-task")
				expect(storeB.get("shared-task")?.autoTitle).toBe("Fix login bug")
			})
		})

		it("keeps a title written by another host and refreshes the stale cache", async () => {
			await withTwoStores(async (storeA, storeB) => {
				await storeB.setAutoTitleIfAbsent("shared-task", "First title")
				expect(storeA.get("shared-task")?.autoTitle).toBeUndefined()

				const result = await storeA.setAutoTitleIfAbsent("shared-task", "Second title")
				expect(result.applied).toBe(false)
				expect(result.item?.autoTitle).toBe("First title")
				expect(storeA.get("shared-task")?.autoTitle).toBe("First title")
			})
		})

		it("does not recreate a task deleted by another host", async () => {
			await withTwoStores(async (storeA, storeB, storagePath) => {
				await storeB.delete("shared-task")
				expect(storeA.get("shared-task")).toBeDefined()

				const result = await storeA.setAutoTitleIfAbsent("shared-task", "Late title")
				expect(result).toEqual({ applied: false })
				expect(storeA.get("shared-task")).toBeUndefined()
				await expect(fs.access(taskFile(storagePath))).rejects.toMatchObject({ code: "ENOENT" })
				// A deleted task is an expected outcome, not a read failure.
				expect(warn).not.toHaveBeenCalled()
			})
		})

		it("does not recreate a task deleted after the early disk read", async () => {
			await withTwoStores(async (storeA, storeB, storagePath) => {
				const stale = storeA.get("shared-task")
				if (!stale) throw new Error("test setup failed")
				const original = storeA["readTaskFileForAutoTitle"].bind(storeA)
				let reads = 0
				// The early read sees the record from before the delete; the merge and the re-read see the real disk.
				storeA["readTaskFileForAutoTitle"] = async (id) =>
					reads++ === 0 ? { kind: "found", item: stale } : original(id)

				await storeB.delete("shared-task")

				const result = await storeA.setAutoTitleIfAbsent("shared-task", "Late title")
				expect(reads).toBe(2)
				expect(result.applied).toBe(false)
				expect(storeA.get("shared-task")).toBeUndefined()
				await expect(fs.access(taskFile(storagePath))).rejects.toMatchObject({ code: "ENOENT" })
			})
		})

		const ioError = () => Object.assign(new Error("EIO: i/o error, read"), { code: "EIO" })
		// Each case corrupts the read and returns the file content that must remain on disk.
		const unreadableCases: Array<{ name: string; corrupt(storagePath: string, before: string): Promise<string> }> =
			[
				{
					name: "a read error",
					corrupt: async (_storagePath, before) => {
						vi.mocked(fs.readFile).mockRejectedValueOnce(ioError())
						return before
					},
				},
				{
					name: "unparsable JSON",
					corrupt: async (storagePath) => {
						await fs.writeFile(taskFile(storagePath), "{ torn")
						return "{ torn"
					},
				},
				{
					name: "a record with a different id",
					corrupt: async (storagePath) => {
						const other = JSON.stringify(item("other-task"))
						await fs.writeFile(taskFile(storagePath), other)
						return other
					},
				},
			]

		it.each(unreadableCases)("keeps the cache, writes nothing and logs on $name", async ({ corrupt }) => {
			await withTwoStores(async (storeA, _storeB, storagePath) => {
				const cached = storeA.get("shared-task")
				const expectedOnDisk = await corrupt(storagePath, await fs.readFile(taskFile(storagePath), "utf8"))

				const result = await storeA.setAutoTitleIfAbsent("shared-task", "Title")
				expect(result.applied).toBe(false)
				expect(storeA.get("shared-task")).toEqual(cached)
				expect(await fs.readFile(taskFile(storagePath), "utf8")).toBe(expectedOnDisk)
				expect(warn).toHaveBeenCalledExactlyOnceWith(
					"[TaskHistoryStore] Failed to read task shared-task for auto title:",
					expect.anything(),
				)
			})
		})

		it("does not let a stale save overwrite a peer update after a read error", async () => {
			await withTwoStores(async (storeA, storeB) => {
				await storeA.upsert({ ...item("shared-task"), mode: "code" })
				const stale = storeA.get("shared-task")!
				await storeB.invalidate("shared-task")
				await storeB.upsert({ ...storeB.get("shared-task")!, mode: "architect" })

				vi.mocked(fs.readFile).mockRejectedValueOnce(ioError())
				await storeA.setAutoTitleIfAbsent("shared-task", "Title")
				await storeA.upsert({ ...stale, tokensOut: 5 })

				await storeB.invalidate("shared-task")
				expect(storeB.get("shared-task")).toMatchObject({ mode: "architect", tokensOut: 5 })
			})
		})

		it.each([
			{ name: "writes the title", peerTitle: undefined, expectedTitle: "Title" },
			{ name: "skips a peer's title", peerTitle: "Peer title", expectedTitle: "Peer title" },
		])("does not let a stale save overwrite a peer update after it $name", async ({ peerTitle, expectedTitle }) => {
			await withTwoStores(async (storeA, storeB) => {
				await storeA.upsert({ ...item("shared-task"), mode: "code" })
				const stale = storeA.get("shared-task")!
				await storeB.invalidate("shared-task")
				await storeB.upsert({ ...storeB.get("shared-task")!, mode: "architect" })
				if (peerTitle) await storeB.setAutoTitleIfAbsent("shared-task", peerTitle)

				const result = await storeA.setAutoTitleIfAbsent("shared-task", "Title")
				expect(result.applied).toBe(!peerTitle)
				expect(storeA.get("shared-task")).toMatchObject({ mode: "code", autoTitle: expectedTitle })
				await storeA.upsert({ ...stale, tokensOut: 5 })

				await storeB.invalidate("shared-task")
				expect(storeB.get("shared-task")).toMatchObject({
					mode: "architect",
					tokensOut: 5,
					autoTitle: expectedTitle,
				})
			})
		})

		it.each(["", "   \n\t"])("rejects a blank title %j", async (blank) => {
			await withTwoStores(async (storeA, _storeB, storagePath) => {
				const result = await storeA.setAutoTitleIfAbsent("shared-task", blank)
				expect(result.applied).toBe(false)
				expect(JSON.parse(await fs.readFile(taskFile(storagePath), "utf8")).autoTitle).toBeUndefined()
			})
		})

		it("does not revert a concurrent manual title when writing the auto title", async () => {
			await withTwoStores(async (storeA, storeB) => {
				await storeB.atomicReadAndUpdate("shared-task", (current) => ({ ...current, title: "Manual" }))

				const result = await storeA.setAutoTitleIfAbsent("shared-task", "Generated")
				expect(result.item).toMatchObject({ title: "Manual", autoTitle: "Generated" })
			})
		})
	})
})
