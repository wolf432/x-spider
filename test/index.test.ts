import { expect, it } from "vite-plus/test";
import { handleRequest } from "../src/index.ts";

const id = "1234567890123456789";
const post = `https://x.com/demo_user/status/${id}`;
const request = (value: string) => new Request(`https://example.com/tweet?url=${encodeURIComponent(value)}`);
const guestEnv = { X_WEB_BEARER_TOKEN: "TEST_ONLY", X_GUEST_TOKEN: "123456" };
const tweet = {
	__typename: "Tweet", rest_id: id,
	legacy: { full_text: "第一行\n第二行 & <测试>", created_at: "Thu Dec 17 22:32:00 +0000 2026", favorite_count: 12, retweet_count: 2, reply_count: 3 },
	core: { user_results: { result: { core: { name: "示例作者", screen_name: "demo_user" }, privacy: { protected: false } } } },
	views: { count: "321" },
};
const payload = (result: unknown = tweet) => ({ data: { tweetResult: { result } } });
const response = (data: unknown) => (async () => Response.json(data)) as typeof fetch;

it("游客通道直接请求 X，解析推文及互动字段", async () => {
	const upstream = (async (input: string, init: RequestInit) => {
		const target = new URL(input);
		expect(target.origin).toBe("https://x.com");
		expect(target.pathname.endsWith("/TweetResultByRestId")).toBe(true);
		expect(JSON.parse(target.searchParams.get("variables")!).tweetId).toBe(id);
		expect(new Headers(init.headers).get("x-guest-token")).toBe("123456");
		expect(new Headers(init.headers).has("Cookie")).toBe(false);
		expect(init.redirect).toBe("manual");
		return Response.json(payload());
	}) as typeof fetch;
	const res = await handleRequest(request(post.replace("x.com", "twitter.com") + "?s=20"), guestEnv, upstream);
	expect(res.status).toBe(200);
	expect(await res.json()).toMatchObject({ id, text: "第一行\n第二行 & <测试>", author_name: "示例作者", likes: 12, views: 321, source: "x_graphql" });
});

it("缺少游客 token 时只初始化一次并使用该会话", async () => {
	let calls = 0;
	const upstream = (async (input: string, init: RequestInit) => {
		calls++;
		if (calls === 1) { expect(input).toContain("api.x.com/1.1/guest/activate.json"); expect(init.method).toBe("POST"); return Response.json({ guest_token: "456" }); }
		expect(new Headers(init.headers).get("x-guest-token")).toBe("456");
		return Response.json(payload());
	}) as typeof fetch;
	const result = await handleRequest(new Request(`https://example.com/tweet?id=${id}`), { ...guestEnv, X_GUEST_TOKEN: undefined }, upstream);
	expect(result.status).toBe(200); expect(calls).toBe(2);
});

it("拒绝非法 URL、缺参、不一致 ID 和错误路由，不访问上游", async () => {
	const fail = (() => { throw new Error("不应调用"); }) as typeof fetch;
	for (const r of [request("https://example.com/a/status/123"), new Request("https://example.com/tweet"), new Request(`https://example.com/tweet?id=555&url=${encodeURIComponent(post)}`)]) expect((await handleRequest(r, guestEnv, fail)).status).toBe(400);
	expect((await handleRequest(new Request("https://example.com/other"), guestEnv, fail)).status).toBe(404);
});

it("没有凭据返回 503，不读取其他项目", async () => {
	const fail = (() => { throw new Error("不应调用"); }) as typeof fetch;
	expect((await handleRequest(request(post), {}, fail)).status).toBe(503);
});

it("限流和权限错误不重试", async () => {
	for (const status of [401, 403, 404, 429, 500]) {
		let calls = 0;
		const upstream = (async () => { calls++; return new Response(null, { status }); }) as typeof fetch;
		expect((await handleRequest(request(post), guestEnv, upstream)).status).toBe(status === 500 ? 502 : status);
		expect(calls).toBe(1);
	}
});

it("游客初始化被拒绝后不自动回退", async () => {
	let calls = 0;
	const upstream = (async () => { calls++; return new Response(null, { status: 429 }); }) as typeof fetch;
	expect((await handleRequest(request(post), { ...guestEnv, X_GUEST_TOKEN: undefined }, upstream)).status).toBe(429);
	expect(calls).toBe(1);
});

it("拒绝错误 ID、受保护账号及受限推文", async () => {
	expect((await handleRequest(request(post), guestEnv, response(payload({ ...tweet, rest_id: "555" })))).status).toBe(502);
	expect((await handleRequest(request(post), guestEnv, response(payload({ ...tweet, core: { user_results: { result: { privacy: { protected: true } } } } })))).status).toBe(403);
	expect((await handleRequest(request(post), guestEnv, response(payload({ __typename: "TweetWithVisibilityResults", tweet })))).status).toBe(403);
	expect((await handleRequest(request(post), guestEnv, response({ errors: [{ extensions: { code: 37 } }] }))).status).toBe(403);
});

it("优先读取上游返回的长推文完整文本", async () => {
	const res = await handleRequest(request(post), guestEnv, response(payload({ ...tweet, note_tweet: { note_tweet_results: { result: { text: "长推文正文" } } } })));
	expect(await res.json()).toMatchObject({ text: "长推文正文" });
});


it("无需访问密钥，诊断参数已删除且不访问上游", async () => {
	const noFetch = (() => { throw new Error("不应调用"); }) as typeof fetch;
	expect((await handleRequest(new Request(`https://example.com/tweet?id=${id}&probe=1`), guestEnv, noFetch)).status).toBe(400);
	expect((await handleRequest(request(post), guestEnv, response(payload()))).status).toBe(200);
});

it("Article 有全文时优先返回文章正文和标题，不把推文摘要作为全文", async () => {
	const result = { ...tweet, legacy: { ...tweet.legacy, full_text: "分享文章 https://example.com" }, article: { article_results: { result: { title: "文章标题", plain_text: "文章全文\n第二段", preview_text: "短摘要" } } } };
	const res = await handleRequest(request(post), guestEnv, response(payload(result)));
	expect(await res.json()).toMatchObject({ content_type: "article", content_complete: true, article_title: "文章标题", text: "文章全文\n第二段", post_text: "分享文章 https://example.com" });
});

it("Article 缺少纯文本时按顺序提取富文本块", async () => {
	const result = { ...tweet, article: { article_results: { result: { title: "文章", content_state: { blocks: [{text:"第一段",type:"unstyled"},{text:"列表项",type:"unordered-list-item"}] } } } } };
	const res = await handleRequest(request(post), guestEnv, response(payload(result)));
	expect(await res.json()).toMatchObject({ content_type: "article", content_complete: true, text: "第一段\n\n- 列表项" });
});

it("上游只有 Article 摘要时明确标记正文不完整", async () => {
	const result = { ...tweet, article: { article_results: { result: { title: "文章", preview_text: "短摘要" } } } };
	const res = await handleRequest(request(post), guestEnv, response(payload(result)));
	expect(await res.json()).toMatchObject({ content_type: "article", content_complete: false, article_title: "文章", text: tweet.legacy.full_text });
});

function fakeCache() {
	const values = new Map<string, string>();
	let writes = 0;
	return {
		values, get writes() { return writes; },
		get: async (key: string) => values.get(key) ?? null,
		put: async (key: string, value: string, options: { expirationTtl: number }) => {
			expect(options.expirationTtl).toBe(172800);
			writes++;
			values.set(key, value);
		},
	};
}

it("KV 缓存 48 小时，ID 与链接同键，缓存命中不访问 X 或续期", async () => {
	const cache = fakeCache();
	const env = { ...guestEnv, TWEET_CACHE: cache };
	const before = Date.now();
	const first = await handleRequest(request(post), env, response(payload()));
	expect(first.headers.get("X-Cache")).toBe("MISS");
	expect(cache.writes).toBe(1);
	const stored = JSON.parse(cache.values.get(`tweet:v2:${id}`)!);
	expect(stored.expiresAt).toBeGreaterThanOrEqual(before + 172800000);
	const noFetch = (() => { throw new Error("不应调用"); }) as typeof fetch;
	const second = await handleRequest(new Request(`https://example.com/tweet?id=${id}`), env, noFetch);
	expect(second.headers.get("X-Cache")).toBe("HIT");
	expect(second.headers.get("Cache-Control")).toBe("no-store");
	expect(await second.json()).toEqual(await first.json());
	expect(cache.writes).toBe(1);
});

it("过期缓存重新读取，不返回旧数据", async () => {
	const cache = fakeCache();
	cache.values.set(`tweet:v2:${id}`, JSON.stringify({ expiresAt: Date.now()-1, data: { id, content_complete: true, text: "旧" } }));
	const res = await handleRequest(request(post), { ...guestEnv, TWEET_CACHE: cache }, response(payload()));
	expect(res.headers.get("X-Cache")).toBe("MISS");
	expect((await res.json() as {text:string}).text).toBe(tweet.legacy.full_text);
});

it("不缓存错误、受保护内容或不完整文章", async () => {
	const cache = fakeCache();
	const env = { ...guestEnv, TWEET_CACHE: cache };
	expect((await handleRequest(request(post), env, (async () => new Response(null, { status: 429 })) as typeof fetch)).status).toBe(429);
	expect((await handleRequest(request(post), env, response(payload({ ...tweet, core: { user_results: { result: { privacy: { protected: true } } } } })))).status).toBe(403);
	const partial = { ...tweet, article: { article_results: { result: { title: "文章" } } } };
	expect((await handleRequest(request(post), env, response(payload(partial)))).headers.get("X-Cache")).toBe("MISS-UNCACHED");
	expect(cache.writes).toBe(0);
});

it("缓存读失败不向 X 放大流量，缓存写失败仍返回已有结果", async () => {
	const readFail = { get: async () => { throw new Error("KV unavailable"); }, put: async () => {} };
	const noFetch = (() => { throw new Error("不应调用"); }) as typeof fetch;
	expect((await handleRequest(request(post), { ...guestEnv, TWEET_CACHE: readFail }, noFetch)).status).toBe(503);
	const writeFail = { get: async () => null, put: async () => { throw new Error("KV unavailable"); } };
	const res = await handleRequest(request(post), { ...guestEnv, TWEET_CACHE: writeFail }, response(payload()));
	expect(res.status).toBe(200);
	expect(res.headers.get("X-Cache")).toBe("MISS-UNCACHED");
});

it("每个实例最多 5 路上游查询，超额立即返回 429，结束后释放", async () => {
	let unblock!: () => void;
	const gate = new Promise<void>(resolve => { unblock = resolve; });
	let calls = 0;
	const upstream = (async () => { calls++; await gate; return Response.json(payload()); }) as typeof fetch;
	const pending = Array.from({length: 5}, () => handleRequest(request(post), guestEnv, upstream));
	try {
		const extra = await handleRequest(request(post), guestEnv, upstream);
		expect(extra.status).toBe(429);
		expect(extra.headers.get("Retry-After")).toBe("2");
		expect(calls).toBe(5);
	} finally { unblock(); await Promise.all(pending); }
	expect((await handleRequest(request(post), guestEnv, upstream)).status).toBe(200);
});

it("同一实例中同一冷缓存 ID 并发时不重复查询", async () => {
	const cache = fakeCache();
	const env = { ...guestEnv, TWEET_CACHE: cache };
	let unblock!: () => void;
	const gate = new Promise<void>(resolve => { unblock = resolve; });
	let calls = 0;
	const upstream = (async () => { calls++; await gate; return Response.json(payload()); }) as typeof fetch;
	const first = handleRequest(request(post), env, upstream);
	try {
		const second = await handleRequest(request(post), env, upstream);
		expect(second.status).toBe(429);
		expect(calls).toBe(1);
	} finally { unblock(); await first; }
	expect((await handleRequest(request(post), env, upstream)).headers.get("X-Cache")).toBe("HIT");
	expect(calls).toBe(1);
});

const refId = "2234567890123456789";
const original = { ...tweet, rest_id: refId, legacy: { ...tweet.legacy, full_text: "原文" } };

it("同一请求返回引用的公开原文和长文，保留转发者自己的内容", async () => {
	let calls = 0;
	const quoted = { ...original, note_tweet: { note_tweet_results: { result: { text: "引用长文" } } } };
	const upstream = (async () => { calls++; return Response.json(payload({ ...tweet, legacy: { ...tweet.legacy, is_quote_status: true, quoted_status_id_str: refId }, quoted_status_result: { result: quoted } })); }) as typeof fetch;
	const res = await handleRequest(request(post), guestEnv, upstream);
	expect(await res.json()).toMatchObject({ text: tweet.legacy.full_text, has_quote: true, quoted_tweet: { id: refId, text: "引用长文" }, has_retweet: false, retweeted_tweet: null });
	expect(calls).toBe(1);
});

it("支持 legacy 中纯转发的原文，只返回一层", async () => {
	const nested = { ...original, quoted_status_result: { result: original } };
	const res = await handleRequest(request(post), guestEnv, response(payload({ ...tweet, legacy: { ...tweet.legacy, retweeted_status_result: { result: nested } } })));
	const data = await res.json() as {retweeted_tweet: Record<string,unknown>};
	expect(data.retweeted_tweet).toMatchObject({ id: refId, text: "原文" });
	expect(data.retweeted_tweet).not.toHaveProperty("quoted_tweet");
});

it("私密、不可用或 ID 不一致的引用只标明存在，不暴露内容", async () => {
	for (const nested of [{ ...original, core: { user_results: { result: { privacy: { protected: true } } } } }, { __typename: "TweetUnavailable" }, { __typename: "TweetWithVisibilityResults", rest_id: refId, tweet: original }, { ...original, rest_id: id }]) {
		const res = await handleRequest(request(post), guestEnv, response(payload({ ...tweet, legacy: { ...tweet.legacy, is_quote_status: true, quoted_status_id_str: refId }, quoted_status_result: { result: nested } })));
		expect(await res.json()).toMatchObject({ has_quote: true, quoted_tweet: null });
	}
});

it("引用原文是不完整的 Article 时不缓存结果", async () => {
	const cache = fakeCache();
	const quoted = { ...original, article: { article_results: { result: { title: "不全" } } } };
	const res = await handleRequest(request(post), { ...guestEnv, TWEET_CACHE: cache }, response(payload({ ...tweet, quoted_status_result: { result: quoted } })));
	expect(res.headers.get("X-Cache")).toBe("MISS-UNCACHED");
	expect(cache.writes).toBe(0);
});
