import { mkdir } from "node:fs/promises"
import { join } from "node:path"
import { BaseBuilder, createBaseBuilderConfig } from "@workflow/builders"

export const outDir = join(import.meta.dirname, ".build")

// Mirrors VitestBuilder in @workflow/vitest: one ESM bundle Node imports directly.
class SpikeBuilder extends BaseBuilder {
	get prebuildsFlowAssets() {
		return false
	}

	constructor() {
		super({
			...createBaseBuilderConfig({ workingDir: import.meta.dirname, dirs: ["workflows"] }),
			buildTarget: "next",
			development: true,
		})
	}

	async build() {
		await mkdir(outDir, { recursive: true })
		const flowOutfile = join(outDir, "combined.mjs")
		const result = await this.createCombinedBundle({
			inputFiles: await this.getInputFiles(),
			stepsOutfile: join(outDir, "__step_registrations.mjs"),
			flowOutfile,
			format: "esm",
			bundleFinalOutput: false,
			externalizeNonSteps: true,
			bundleTransitiveLocalStepDependencies: true,
		})
		await this.createManifest({ workflowBundlePath: flowOutfile, manifestDir: outDir, manifest: result.manifest })
	}
}

if (import.meta.main) {
	const started = Date.now()
	await new SpikeBuilder().build()
	console.log(`built in ${Date.now() - started} ms -> ${outDir}`)
}
