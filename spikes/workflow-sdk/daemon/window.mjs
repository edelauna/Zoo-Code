// A separate process standing in for one VS Code window during the spawn race.
import { ensureDaemon } from "./zoo-client.mjs"

const registration = await ensureDaemon(process.env.ZOO_DAEMON_DIR)
process.stdout.write(JSON.stringify({ window: process.pid, daemon: registration.pid }) + "\n")
