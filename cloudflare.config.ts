import { existsSync, readFileSync } from "node:fs";
import { URL } from "node:url";
import { bindings, defineConfig } from "cf/config";
import * as entrypoint from "./src/index.ts" with { type: "cf-worker" };

type LocalConfig = {
	workerName?: string;
	domains?: string[];
	kvNamespaceId?: string;
};

// 账户专属资源配置只保存在本地，不提交到公开仓库。
const localPath = new URL("./cloudflare.local.json", import.meta.url);
const local: LocalConfig = existsSync(localPath)
	? JSON.parse(readFileSync(localPath, "utf8"))
	: {};

export default defineConfig({
	worker: {
		name: local.workerName || "x-spider",
		compatibilityDate: "2026-12-17",
		entrypoint,
		domains: local.domains ?? [],
		workersDev: true,
		env: { TWEET_CACHE: bindings.kv({ id: local.kvNamespaceId || undefined }) },
		observability: { enabled: false },
	},
});
