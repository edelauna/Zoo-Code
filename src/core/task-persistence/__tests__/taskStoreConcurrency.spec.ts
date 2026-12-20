import type { HistoryItem } from "@roo-code/types"

import { DeltaRejectedError, mergeHistoryDelta, OwnershipRejectedError } from "../taskStoreConcurrency"

function item(status: HistoryItem["status"]): HistoryItem {
	return {
		id: "task",
		number: 1,
		ts: 1,
		task: "task",
		tokensIn: 0,
		tokensOut: 0,
		totalCost: 0,
		status,
	}
}

describe("locked delta ownership", () => {
	it.each(["kernel", "future", null, 0, undefined])("rejects a present foreign or invalid engine %s", (engine) => {
		const legacyView = item("active")
		expect(() => mergeHistoryDelta({ ...legacyView, engine }, legacyView, { task: "changed" }, "legacy")).toThrow(
			OwnershipRejectedError,
		)
	})

	it.each([false, 42, {}, { id: "other" }])("refuses an invalid persisted record %j", (disk) => {
		const incoming = item("active")
		expect(() => mergeHistoryDelta(disk, incoming, {}, "legacy")).toThrow(OwnershipRejectedError)
	})

	it("lets a legacy writer update a row with no ownership marker", () => {
		const record = item("active")
		const updated = mergeHistoryDelta(record, record, { task: "changed" }, "legacy")
		expect(updated.task).toBe("changed")
		expect(updated).not.toHaveProperty("engine")
	})

	it("accepts the persisted marker but does not add an explicit legacy marker", () => {
		const oldRecord = item("active")
		const owned = { ...oldRecord, engine: "legacy" } as const
		expect(mergeHistoryDelta(owned, owned, { engine: "legacy", task: "changed" }, "legacy")).toMatchObject({
			engine: "legacy",
			task: "changed",
		})
		expect(() => mergeHistoryDelta(oldRecord, oldRecord, { engine: "legacy" }, "legacy")).toThrow(
			OwnershipRejectedError,
		)
	})

	it("rejects attempts to transfer an owned row or create a foreign row", () => {
		const record = { ...item("active"), engine: "legacy" } as const
		expect(() => mergeHistoryDelta(record, record, { engine: "kernel" }, "legacy")).toThrow(OwnershipRejectedError)
		expect(() => mergeHistoryDelta(null, { ...record, engine: "kernel" }, {}, "legacy")).toThrow(
			OwnershipRejectedError,
		)
	})
})

describe("mergeHistoryDelta", () => {
	it("rejects an explicit undefined status that would revive a completed task", () => {
		const disk = item("completed")
		const incoming = { ...disk, status: undefined, mode: "must-not-commit" }

		expect(() =>
			mergeHistoryDelta(disk, incoming, { id: disk.id, status: undefined, mode: "must-not-commit" }, "legacy"),
		).toThrow(DeltaRejectedError)
		expect(disk.status).toBe("completed")
		expect("mode" in disk).toBe(false)
	})

	it("normalizes a legacy undefined disk status to explicit active", () => {
		const disk = item(undefined)
		const incoming = { ...disk, status: undefined }

		expect(mergeHistoryDelta(disk, incoming, { id: disk.id, status: undefined }, "legacy").status).toBe("active")
	})
})

describe("MCP attachment delta normalization", () => {
	it.each([null, 42, {}, "abc", [42], ["invalid"], ["mcp--catalog--old", 42]])(
		"normalizes malformed on-disk attachments %j before unioning",
		(value) => {
			const disk = { ...item("active"), attachedMcpToolNames: value }
			const incoming = { ...item("active"), attachedMcpToolNames: ["mcp--catalog--new"] }
			expect(mergeHistoryDelta(disk, incoming, incoming, "legacy").attachedMcpToolNames).toEqual(
				Array.isArray(value) && value.includes("mcp--catalog--old")
					? ["mcp--catalog--old", "mcp--catalog--new"]
					: ["mcp--catalog--new"],
			)
		},
	)
})
