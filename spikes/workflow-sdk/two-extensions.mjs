// E8: two extensions in one extension host process, each with its own world and data directory.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { pathToFileURL } from "node:url"
import { getWorld, setWorld } from "@workflow/core/runtime"
import { createWorld } from "@workflow/world-local"
import { start } from "workflow/api"

import { outDir } from "./build.mjs"

const root = mkdtempSync(join(tmpdir(), "zoo-wf-two-ext-"))
const AGENT_TURN = { workflowId: "workflow//./workflows/agent-turn//agentTurn" }

async function activateExtension(name) {
	const world = createWorld({ dataDir: join(root, name), recoverActiveRuns: false })
	const bundle = import(pathToFileURL(join(outDir, "combined.mjs")).href).then((mod) => mod.POST)
	world.registerHandler("__wkf_workflow_", async (request) => {
		console.log(`handler of ${name} received a delivery`)
		return (await bundle)(request)
	})
	await world.start()
	setWorld(world)
	return world
}

const zoo = await activateExtension("zoo")
const other = await activateExtension("other-extension")

const run = await start(AGENT_TURN, [{ taskId: "t-zoo", workspace: root }])
await new Promise((resolve) => setTimeout(resolve, 1500))
const inZoo = await zoo.runs.get(run.runId).then(() => true, () => false)
const inOther = await other.runs.get(run.runId).then(() => true, () => false)
console.log(
	JSON.stringify(
		{ globalWorldIsOther: getWorld() === other, runStoredInZooDb: inZoo, runStoredInOtherDb: inOther },
		null,
		2,
	),
)
process.exit(0)
