// Starts the daemon with a long idle timeout and prints the VS Code setting that connects to it.
import { mkdtempSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"

import { ensureDaemon } from "./zoo-client.mjs"

const dir = process.env.ZOO_DAEMON_DIR ?? mkdtempSync(join(tmpdir(), "zoo-daemon-vscode-"))
const registration = await ensureDaemon(dir, { ZOO_IDLE_MS: String(60 * 60 * 1000), ZOO_WORKSPACE: dir })
const setting = {
	"chat.remoteAgentHosts": [
		{ name: "Zoo daemon (spike)", address: `127.0.0.1:${registration.port}`, connectionToken: registration.token },
	],
}
console.log(`daemon pid ${registration.pid}, data in ${dir}`)
console.log(JSON.stringify(setting, null, 2))
console.log(`stop it with: kill ${registration.pid}`)
