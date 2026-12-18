import { appendFileSync, existsSync, writeFileSync } from "node:fs"
import { join } from "node:path"
import { createHook, getWritable } from "workflow"

import type { ApiStreamChunk } from "../../../src/api/transform/stream"

export interface TaskInput {
	taskId: string
	workspace: string
}

interface ToolCall {
	id: string
	name: string
	arguments: string
}

interface AssistantMessage {
	text: string
	toolCall?: ToolCall
}

export interface Approval {
	approved: boolean
	via: string
}

export async function agentTurn(input: TaskInput) {
	"use workflow"

	const first = await callModel(input, 1)
	if (!first.toolCall) return { final: first.text }

	const approval = await createHook<Approval>({ token: approvalToken(input.taskId, first.toolCall.id) })
	const toolResult = approval.approved ? await runTool(input, first.toolCall) : "denied"
	const second = await callModel(input, 2)
	return { approval, toolResult, final: second.text }
}

export function approvalToken(taskId: string, toolCallId: string) {
	return `approve:${taskId}:${toolCallId}`
}

async function* scriptedApiHandler(turn: number): AsyncGenerator<ApiStreamChunk> {
	const words =
		turn === 1 ? ["I", " will", " create", " hello.txt", "."] : ["Done", ".", " The", " file", " exists", "."]
	for (const word of words) {
		await new Promise((resolve) => setTimeout(resolve, 60))
		yield { type: "text", text: word }
	}
	if (turn === 1) {
		yield { type: "tool_call", id: "call_1", name: "write_to_file", arguments: '{"path":"hello.txt"}' }
	}
}

async function callModel(input: TaskInput, turn: number): Promise<AssistantMessage> {
	"use step"

	record(input, "llm-calls.log", { turn })
	const writer = getWritable<string>({ namespace: "tokens" }).getWriter()
	const message: AssistantMessage = { text: "" }
	for await (const chunk of scriptedApiHandler(turn)) {
		if (chunk.type === "text") {
			message.text += chunk.text
			await writer.write(JSON.stringify({ turn, text: chunk.text, at: Date.now() }))
		}
		if (chunk.type === "tool_call") message.toolCall = { id: chunk.id, name: chunk.name, arguments: chunk.arguments }
	}
	writer.releaseLock()
	record(input, "step-ends.log", { step: "callModel", turn })
	return message
}

async function runTool(input: TaskInput, call: ToolCall): Promise<string> {
	"use step"

	record(input, "tool-executions.log", { phase: "start", call: call.id })
	const crashMarker = join(input.workspace, "crashed-once")
	if (process.env.SPIKE_CRASH_IN_TOOL === "1" && !existsSync(crashMarker)) {
		writeFileSync(crashMarker, String(process.pid))
		process.kill(process.pid, "SIGKILL")
	}
	const slowMs = Number(process.env.SPIKE_SLOW_TOOL_MS ?? 0)
	if (slowMs > 0) await new Promise((resolve) => setTimeout(resolve, slowMs))
	writeFileSync(join(input.workspace, "hello.txt"), "hello\n")
	record(input, "tool-executions.log", { phase: "done", call: call.id })
	return "wrote hello.txt"
}

function record(input: TaskInput, file: string, data: Record<string, unknown>) {
	appendFileSync(join(input.workspace, file), JSON.stringify({ pid: process.pid, at: Date.now(), ...data }) + "\n")
}
