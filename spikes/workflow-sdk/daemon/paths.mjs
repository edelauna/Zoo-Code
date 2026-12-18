import { join } from "node:path"

export function daemonPaths(dir) {
	return {
		dir,
		lock: join(dir, "daemon.lock"),
		registration: join(dir, "daemon.json"),
		actionLog: join(dir, "actions.jsonl"),
		world: join(dir, "world"),
		log: join(dir, "daemon.log"),
	}
}
