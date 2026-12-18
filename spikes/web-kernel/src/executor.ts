// Nested worker: runs one shell script over the files it is given and returns the output and changed files.
import { Bash } from "just-bash/browser"

interface RunRequest {
	id: string
	script: string
	files: Record<string, string>
	readBack: string[]
}

self.onmessage = async (event: MessageEvent) => {
	if (event.data?.type === "probe") {
		self.postMessage({
			type: "probe",
			origin: self.location.origin,
			crossOriginIsolated: self.crossOriginIsolated,
			sharedArrayBuffer: typeof SharedArrayBuffer !== "undefined",
			indexedDB: typeof indexedDB !== "undefined",
			locks: typeof navigator.locks !== "undefined",
		})
		return
	}
	const request = event.data as RunRequest
	try {
		const bash = new Bash({ files: request.files, cwd: "/work" })
		const result = await bash.exec(request.script)
		const files: Record<string, string> = {}
		for (const path of request.readBack) files[path] = (await bash.exec(`cat ${path}`)).stdout
		self.postMessage({ id: request.id, ok: true, stdout: result.stdout, stderr: result.stderr, exitCode: result.exitCode, files })
	} catch (error) {
		self.postMessage({ id: request.id, ok: false, error: String(error) })
	}
}
