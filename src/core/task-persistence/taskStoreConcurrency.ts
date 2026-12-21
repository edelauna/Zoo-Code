import deepEqual from "fast-deep-equal"
import { attachedMcpToolNamesSchema, historyItemSchema, type HistoryItem, type TaskEngine } from "@roo-code/types"

import { type HistoryItemStatus, VALID_TASK_STATUS_TRANSITIONS } from "./taskLifecycle"

export function recordEngine(item: { engine?: unknown }): unknown {
	return Object.hasOwn(item, "engine") ? item.engine : "legacy"
}

export function recordOrigin(item: Pick<HistoryItem, "origin">): NonNullable<HistoryItem["origin"]> {
	return item.origin ?? "ide"
}

export class OwnershipRejectedError extends Error {
	constructor(
		public readonly taskId: string,
		public readonly diskEngine: unknown,
		public readonly writer: TaskEngine,
	) {
		super(`Task ${taskId} rejected a write from the ${writer} engine`)
		this.name = "OwnershipRejectedError"
	}
}

export class DeltaRejectedError extends Error {
	constructor(
		public readonly taskId: string,
		public readonly diskStatus: HistoryItemStatus,
		public readonly attemptedStatus: HistoryItemStatus,
	) {
		super(`Delta rejected for task ${taskId}: disk status ${diskStatus} rejects transition to ${attemptedStatus}`)
		this.name = "DeltaRejectedError"
	}
}

export function computeHistoryDelta(cached: HistoryItem, incoming: Partial<HistoryItem>): Partial<HistoryItem> {
	const delta = Object.fromEntries(
		Object.entries(incoming).filter(([key, value]) => !deepEqual(value, (cached as Record<string, unknown>)[key])),
	) as Partial<HistoryItem>
	// Keep the attachment generation with its snapshot even when the cache matches.
	if ("attachedMcpToolNames" in incoming || incoming.mcpToolSelectionEpoch !== undefined) {
		delta.mcpToolSelectionEpoch = incoming.mcpToolSelectionEpoch ?? 0
		delta.attachedMcpToolNames = incoming.attachedMcpToolNames
		delta.mcpToolSelectionMessageIndex = incoming.mcpToolSelectionMessageIndex
		delta.mcpToolSelectionCursorEpoch = incoming.mcpToolSelectionCursorEpoch
	}
	return delta
}

export function mergeHistoryDelta(
	existing: unknown,
	incoming: HistoryItem,
	delta: Partial<HistoryItem>,
	writer: TaskEngine,
): HistoryItem {
	if (existing === null || existing === undefined) {
		if (incoming.engine !== undefined && incoming.engine !== writer) {
			throw new OwnershipRejectedError(incoming.id, incoming.engine, writer)
		}
		return incoming
	}
	if (typeof existing !== "object" || !("id" in existing) || existing.id !== incoming.id) {
		throw new OwnershipRejectedError(incoming.id, undefined, writer)
	}
	const disk = existing as HistoryItem
	const diskEngine = recordEngine(disk)
	if (diskEngine !== writer || (Object.hasOwn(delta, "engine") && delta.engine !== disk.engine)) {
		throw new OwnershipRejectedError(disk.id, diskEngine, writer)
	}
	// The first committed record fixes identity, including historical absence.
	// A later save cannot silently move that task to a new routing class.
	for (const field of ["origin", "kind"] as const) {
		if (Object.hasOwn(delta, field) && delta[field] !== disk[field]) {
			throw new Error(`Cannot change task ${disk.id} ${field} after creation`)
		}
	}
	const normalizedDelta = { ...delta }
	if ("status" in delta) {
		const diskStatus: HistoryItemStatus = disk.status ?? "active"
		const attemptedStatus: HistoryItemStatus = delta.status ?? "active"
		if (attemptedStatus !== diskStatus) {
			const validTargets = VALID_TASK_STATUS_TRANSITIONS[diskStatus]
			if (!validTargets.includes(attemptedStatus)) {
				throw new DeltaRejectedError(disk.id, diskStatus, attemptedStatus)
			}
		}
		normalizedDelta.status = attemptedStatus
	}
	const merged = { ...disk, ...normalizedDelta }
	// Replace on a new generation, union within it, and ignore older snapshots.
	const diskEpoch = disk.mcpToolSelectionEpoch ?? 0
	const snapshotEpoch = normalizedDelta.mcpToolSelectionEpoch ?? 0
	const diskNames = attachedMcpToolNamesSchema.parse(disk.attachedMcpToolNames)
	if (snapshotEpoch < diskEpoch) {
		merged.mcpToolSelectionMessageIndex = disk.mcpToolSelectionMessageIndex
		merged.mcpToolSelectionCursorEpoch = disk.mcpToolSelectionCursorEpoch
		merged.mcpToolSelectionEpoch = disk.mcpToolSelectionEpoch
		merged.attachedMcpToolNames = diskNames
	} else if (snapshotEpoch === diskEpoch) {
		mergeCursor(disk, normalizedDelta, merged)
		const snapshotNames = normalizedDelta.attachedMcpToolNames
		merged.attachedMcpToolNames = diskNames
		if (snapshotNames !== undefined) {
			merged.attachedMcpToolNames = diskNames ? [...new Set([...diskNames, ...snapshotNames])] : snapshotNames
		}
	} else {
		merged.mcpToolSelectionMessageIndex = normalizedDelta.mcpToolSelectionMessageIndex
		merged.attachedMcpToolNames = normalizedDelta.attachedMcpToolNames
	}
	if (normalizedDelta.childIds && disk.childIds) {
		merged.childIds = [...new Set([...disk.childIds, ...normalizedDelta.childIds])]
	}
	return merged
}

/** Spec: McpRankCursor Save. A newer cursor generation replaces the index. The same one keeps the maximum. */
function mergeCursor(disk: HistoryItem, snapshot: Partial<HistoryItem>, merged: HistoryItem): void {
	const shape = historyItemSchema.shape
	const diskCursor = shape.mcpToolSelectionMessageIndex.parse(disk.mcpToolSelectionMessageIndex)
	const diskGeneration = shape.mcpToolSelectionCursorEpoch.parse(disk.mcpToolSelectionCursorEpoch) ?? 0
	const snapshotCursor = snapshot.mcpToolSelectionMessageIndex
	const snapshotGeneration = snapshot.mcpToolSelectionCursorEpoch ?? 0
	if (snapshotGeneration < diskGeneration) {
		merged.mcpToolSelectionMessageIndex = diskCursor
		merged.mcpToolSelectionCursorEpoch = diskGeneration
	} else if (snapshotGeneration > diskGeneration || diskCursor === undefined) {
		merged.mcpToolSelectionMessageIndex = snapshotCursor
	} else {
		merged.mcpToolSelectionMessageIndex = Math.max(diskCursor, snapshotCursor ?? -1)
	}
}
