import { bindings, defineConfig } from "cf/config";

export default defineConfig({
	worker: {
		name: "lotus-wisdom-mcp",
		compatibilityDate: "2025-04-01",
		compatibilityFlags: [
			"nodejs_compat",
		],
		entrypoint: "src/index.ts",
		workersDev: true,
		domains: ["lotus-wisdom.linxule.com"],
		observability: {
			enabled: true,
		},
		env: {
			ANALYTICS: bindings.analyticsEngineDataset({
				name: "lotus_wisdom_usage",
			}),
		},
	},
});
