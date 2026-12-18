// Test stdio MCP server. Its one tool reports the process context it was started with.
// With --ignore-stdin-close it keeps running after its client goes away, like a badly behaved server.
import { Server } from "@modelcontextprotocol/sdk/server/index.js"
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js"
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js"

const server = new Server({ name: "probe", version: "0.0.0" }, { capabilities: { tools: {} } })
server.setRequestHandler(ListToolsRequestSchema, async () => ({
	tools: [{ name: "report", description: "Report process context", inputSchema: { type: "object" } }],
}))
server.setRequestHandler(CallToolRequestSchema, async () => ({
	content: [
		{
			type: "text",
			text: JSON.stringify({
				pid: process.pid,
				cwd: process.cwd(),
				pathHead: (process.env.PATH ?? "").split(":")[0],
				token: process.env.PROBE_TOKEN ?? null,
				daemonOnlyVar: process.env.ZOO_DAEMON_ONLY ?? null,
			}),
		},
	],
}))
await server.connect(new StdioServerTransport())
if (process.argv.includes("--ignore-stdin-close")) setInterval(() => {}, 60_000)
