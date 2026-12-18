import { build } from "esbuild"

const common = { bundle: true, platform: "browser", target: "es2022", sourcemap: true, logLevel: "info" }

await build({ ...common, entryPoints: ["src/extension.ts"], outfile: "dist/extension.js", format: "cjs", external: ["vscode"] })
await build({
	...common,
	entryPoints: ["src/executor.ts"],
	outfile: "dist/executor.js",
	format: "iife",
	alias: { "node:zlib": "./src/zlib-stub.ts" },
})
