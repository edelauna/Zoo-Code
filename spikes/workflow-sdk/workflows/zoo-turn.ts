import { appendFileSync, writeFileSync } from "node:fs"
import { join, relative, resolve } from "node:path"
import { createHook } from "workflow"

export interface TurnInput {
	sessionUri: string
	chatUri: string
	turnId: string
	startedAt: string
	workspace: string
	clientToolOwner?: string
}

interface ToolOutcome {
	success: boolean
	message: string
}

interface Decision {
	approved: boolean
	clientId: string
}

interface DaemonHost {
	emit(channel: string, action: Record<string, unknown>): void
	stepStarted(): void
	stepFinished(): void
}

// Steps run in the daemon's own realm, so they reach the AHP host through a process global.
function host(): DaemonHost {
	return (globalThis as Record<symbol, DaemonHost>)[Symbol.for("zoo.daemon.host")]
}

export function confirmToken(chatUri: string, toolCallId: string) {
	return `confirm:${chatUri}:${toolCallId}`
}

export function resultToken(chatUri: string, toolCallId: string) {
	return `result:${chatUri}:${toolCallId}`
}

export async function zooTurn(input: TurnInput) {
	"use workflow"

	const toolCallId = await streamModel(input, 1, undefined)
	let outcome: ToolOutcome
	// Register each hook before announcing the tool call, so a fast client reply always finds it.
	if (input.clientToolOwner) {
		const result = createHook<ToolOutcome>({ token: resultToken(input.chatUri, toolCallId) })
		await result.getConflict()
		await announceToolCall(input, toolCallId, input.clientToolOwner)
		outcome = await result
	} else {
		const confirmation = createHook<Decision>({ token: confirmToken(input.chatUri, toolCallId) })
		await confirmation.getConflict()
		await announceToolCall(input, toolCallId, undefined)
		const decision = await confirmation
		outcome = decision.approved ? await runServerTool(input, toolCallId) : { success: false, message: "denied" }
	}
	await streamModel(input, 2, outcome)
	await completeTurn(input)
	return outcome
}

async function streamModel(input: TurnInput, turn: number, outcome: ToolOutcome | undefined): Promise<string> {
	"use step"

	host().stepStarted()
	try {
		record(input, "llm-calls.log", { turn })
		const words =
			turn === 1
				? ["I", " will", " use", " a", " tool", "."]
				: outcome?.success
					? [" Done", ":", ` ${outcome.message}`, "."]
					: [" The", " tool", " failed", `: ${outcome?.message}`, "."]
		const partId = `${input.turnId}-part${turn}`
		for (const [index, word] of words.entries()) {
			await new Promise((resolve) => setTimeout(resolve, 40))
			host().emit(
				input.chatUri,
				index === 0
					? { type: "chat/responsePart", turnId: input.turnId, part: { kind: "markdown", id: partId, content: word } }
					: { type: "chat/delta", turnId: input.turnId, partId, content: word },
			)
		}
		return `${input.turnId}-call`
	} finally {
		host().stepFinished()
	}
}

async function announceToolCall(input: TurnInput, toolCallId: string, clientOwner: string | undefined) {
	"use step"

	const contributor = clientOwner ? { kind: "client", clientId: clientOwner } : undefined
	const toolName = clientOwner ? "zoo_showDiff" : "write_to_file"
	host().emit(input.chatUri, {
		type: "chat/toolCallStart",
		turnId: input.turnId,
		toolCallId,
		toolName,
		displayName: toolName,
		...(contributor ? { contributor } : {}),
	})
	host().emit(input.chatUri, {
		type: "chat/toolCallReady",
		turnId: input.turnId,
		toolCallId,
		invocationMessage: `${toolName} hello.txt`,
		toolInput: '{"path":"hello.txt"}',
		...(clientOwner ? { confirmed: "not-needed" } : {}),
	})
}

async function runServerTool(input: TurnInput, toolCallId: string): Promise<ToolOutcome> {
	"use step"

	host().stepStarted()
	try {
		record(input, "tool-executions.log", { phase: "start", toolCallId })
		const slowMs = Number(process.env.ZOO_SLOW_TOOL_MS ?? 0)
		if (slowMs > 0) await new Promise((resolve) => setTimeout(resolve, slowMs))
		writeFileSync(insideWorkspace(input.workspace, "hello.txt"), `hello from ${input.sessionUri}\n`)
		record(input, "tool-executions.log", { phase: "done", toolCallId })
		host().emit(input.chatUri, {
			type: "chat/toolCallComplete",
			turnId: input.turnId,
			toolCallId,
			result: { success: true, pastTenseMessage: "Wrote hello.txt" },
		})
		return { success: true, message: "wrote hello.txt" }
	} finally {
		host().stepFinished()
	}
}

async function completeTurn(input: TurnInput) {
	"use step"

	host().emit(input.chatUri, {
		type: "chat/turnComplete",
		turnId: input.turnId,
		duration: Date.now() - Date.parse(input.startedAt),
	})
}

function insideWorkspace(workspace: string, relativePath: string) {
	const target = resolve(workspace, relativePath)
	if (relative(workspace, target).startsWith("..")) throw new Error(`${relativePath} is outside ${workspace}`)
	return target
}

function record(input: TurnInput, file: string, data: Record<string, unknown>) {
	appendFileSync(join(input.workspace, file), JSON.stringify({ pid: process.pid, at: Date.now(), ...data }) + "\n")
}
