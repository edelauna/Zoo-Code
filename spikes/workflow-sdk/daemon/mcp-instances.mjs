// Stdio MCP servers owned by the daemon: one instance per workspace (or one shared), started with the window's environment.
import { existsSync, readFileSync, writeFileSync } from "node:fs"
import { Client } from "@modelcontextprotocol/sdk/client/index.js"
import { DEFAULT_INHERITED_ENV_VARS, StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js"

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms))

function isAlive(pid) {
	try {
		process.kill(pid, 0)
		return true
	} catch {
		return false
	}
}

function expand(value, context) {
	return value
		.replaceAll("${workspaceFolder}", context.workspace)
		.replace(/\$\{env:([^}]+)\}/g, (_, name) => context.env[name] ?? "")
}

// Built from the session's environment, never from the daemon's own process.env.
function serverEnvironment(config, context) {
	const env = {}
	for (const key of DEFAULT_INHERITED_ENV_VARS) if (context.env[key] !== undefined) env[key] = context.env[key]
	for (const [key, value] of Object.entries(config.env ?? {})) env[key] = expand(value, context)
	return env
}

function spawnSpec(config, context) {
	const command = expand(config.command, context)
	const args = (config.args ?? []).map((arg) => expand(arg, context))
	if (process.platform !== "win32" || /^cmd(\.exe)?$/i.test(command)) return { command, args }
	return { command: "cmd.exe", args: ["/c", command, ...args] }
}

export function createMcpInstances({ configPath, pidFile, log }) {
	const servers = configPath && existsSync(configPath) ? JSON.parse(readFileSync(configPath, "utf8")).servers : {}
	const instances = new Map()

	function recordPids() {
		writeFileSync(pidFile, JSON.stringify([...instances.values()].map(({ pid, key }) => ({ pid, key }))))
	}

	async function reapOrphans() {
		if (!existsSync(pidFile)) return []
		const orphans = JSON.parse(readFileSync(pidFile, "utf8")).filter(({ pid }) => isAlive(pid))
		for (const { pid } of orphans) process.kill(pid, "SIGTERM")
		await sleep(1000)
		for (const { pid } of orphans) if (isAlive(pid)) process.kill(pid, "SIGKILL")
		writeFileSync(pidFile, "[]")
		if (orphans.length) log(`reaped ${orphans.length} orphaned MCP server(s): ${orphans.map((o) => o.pid).join(", ")}`)
		return orphans
	}

	async function instanceFor(name, context) {
		const config = servers[name]
		if (!config) throw new Error(`unknown MCP server ${name}`)
		const key = config.instance === "shared" ? `${name}|*` : `${name}|${context.workspace}`
		const existing = instances.get(key)
		if (existing) {
			existing.sessions.add(context.session)
			return existing
		}
		const transport = new StdioClientTransport({
			...spawnSpec(config, context),
			cwd: config.cwd ? expand(config.cwd, context) : context.workspace,
			env: serverEnvironment(config, context),
			stderr: "pipe",
		})
		const client = new Client({ name: "zoo-daemon-spike", version: "0.0.0" })
		await client.connect(transport)
		const instance = { key, client, transport, pid: transport.pid, sessions: new Set([context.session]) }
		instances.set(key, instance)
		recordPids()
		log(`started MCP ${key} as pid ${instance.pid}`)
		return instance
	}

	return {
		reapOrphans,
		async call(name, context, tool) {
			const instance = await instanceFor(name, context)
			const result = await instance.client.callTool({ name: tool, arguments: {} })
			return JSON.parse(result.content[0].text)
		},
		list: () => [...instances.values()].map(({ key, pid, sessions }) => ({ key, pid, sessions: [...sessions] })),
		async closeAll() {
			await Promise.all([...instances.values()].map((instance) => instance.client.close().catch(() => {})))
			instances.clear()
			recordPids()
		},
	}
}
