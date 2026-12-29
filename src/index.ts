import { features, fieldToggles } from "./graphql-config";

/** 只使用游客会话，不读取旧项目凭据。 */
interface TweetCache {
	get(key: string): Promise<string | null>;
	put(key: string, value: string, options: { expirationTtl: number }): Promise<void>;
}

interface XEnv {
	TWEET_CACHE?: TweetCache;
	X_WEB_BEARER_TOKEN?: string;
	X_GUEST_TOKEN?: string;
	X_QUERY_ID?: string;
}

const idPattern = /^[1-9][0-9]{1,19}$/;
const queryIdPattern = /^[A-Za-z0-9_-]{8,100}$/;
const defaultQueryId = "LkId5Akr61BS6BmOIcffRg"; // 原项目当前单推文操作 ID；上游变更时可配置。
const headers = { "Cache-Control": "no-store" };
const cacheTtl = 48 * 60 * 60;
const maxUpstream = 5;
// 只限制当前 Worker 实例，不把跨请求的 IO 或 Promise 放入全局变量。
let activeUpstream = 0;
const activeKeys = new Set<string>();

function acquire(key?: string): (() => void) | null {
	if (activeUpstream >= maxUpstream || (key && activeKeys.has(key))) return null;
	activeUpstream++;
	if (key) activeKeys.add(key);
	return () => {
		activeUpstream--;
		if (key) activeKeys.delete(key);
	};
}

function busy(): Response {
	return Response.json({ error: "查询繁忙，请稍后重试" }, { status: 429, headers: { ...headers, "Retry-After": "2" } });
}

function cacheResponse(data: Record<string, unknown>, state: string): Response {
	return Response.json(data, { headers: { ...headers, "X-Cache": state } });
}

function postId(value: string | null): string | null {
	if (!value) return null;
	if (idPattern.test(value)) return value;
	try {
		const url = new URL(value);
		if (url.protocol !== "https:" || url.username || url.password || url.port ||
			!["x.com", "www.x.com", "twitter.com", "www.twitter.com"].includes(url.hostname)) return null;
		const match = /^\/(?:[A-Za-z0-9_]{1,15}|i\/web)\/status\/([1-9][0-9]{1,19})\/?$/.exec(url.pathname);
		return match?.[1] ?? null;
	} catch { return null; }
}

function error(message: string, status: number): Response {
	return Response.json({ error: message }, { status, headers });
}

function object(value: unknown): Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : {};
}
function string(value: unknown): string | null { return typeof value === "string" ? value : null; }
function number(value: unknown): number | null {
	const n = typeof value === "string" && /^[0-9]+$/.test(value) ? Number(value) : value;
	return typeof n === "number" && Number.isSafeInteger(n) && n >= 0 ? n : null;
}

function upstreamError(status: number): Response {
	if (status === 401) return error("X 认证失败，请检查授权凭据", 401);
	if (status === 403) return error("X 拒绝访问", 403);
	if (status === 404) return error("推文不存在或不可用", 404);
	if (status === 429) return error("X 请求受限，请稍后重试", 429);
	return error("X 接口暂时不可用", 502);
}

/** 只读取指定的公开推文，不返回受保护账号内容或上游原始响应。 */
function parseTweet(data: unknown, id: string): Response {
	const root = object(data);
	const errors = Array.isArray(root.errors) ? root.errors : [];
	if (errors.length) {
		if (errors.some(item => object(object(item).extensions).code === 37 || object(item).code === 37)) return error("推文访问受限", 403);
		return error("X GraphQL 返回错误", 502);
	}
	const result = object(object(object(root.data).tweetResult).result);
	const parsed = formatTweet(result, id);
	return parsed instanceof Response ? parsed : Response.json(parsed, { headers });
}

/** 引用/转发只解析同一响应中的一层公开原文，不再发起上游请求。 */
function nestedTweet(result: Record<string, unknown>, legacy: Record<string, unknown>, field: string, expectedId?: unknown): Record<string, unknown> | null {
	const nested = object(object(result[field]).result ?? object(legacy[field]).result);
	const id = string(nested.rest_id);
	if (!id || !idPattern.test(id) || (typeof expectedId === "string" && expectedId !== id)) return null;
	const parsed = formatTweet(nested, id, false);
	return parsed instanceof Response ? null : parsed;
}

function formatTweet(result: Record<string, unknown>, id: string, includeReferences = true): Record<string, unknown> | Response {
	if (result.__typename === "TweetUnavailable" || !Object.keys(result).length) return error("推文不存在或不可用", 404);
	// 可见性包装可能包含额外访问限制，本实验仅处理普通公开 Tweet。
	if (result.__typename !== "Tweet") return error("该推文不是可公开读取的普通推文", 403);
	if (result.rest_id !== id) return error("X 返回了不对应的推文", 502);
	const legacy = object(result.legacy);
	const author = object(object(object(result.core).user_results).result);
	const authorLegacy = object(author.legacy);
	const authorCore = object(author.core);
	const privacy = object(author.privacy);
	// 无法确认公开状态时保守拒绝。
	if ((privacy.protected ?? authorLegacy.protected) !== false) return error("无法确认推文为公开内容", 403);
	const screenName = string(authorCore.screen_name) ?? string(authorLegacy.screen_name);
	const authorName = string(authorCore.name) ?? string(authorLegacy.name);
	const note = object(object(object(result.note_tweet).note_tweet_results).result);
	const noteText = string(note.text);
	const postText = noteText ?? string(legacy.full_text);
	// X Article 和 Note Tweet 是不同的对象；摘要不能当作 Article 正文。
	const article = object(object(object(result.article).article_results).result);
	const isArticle = Object.keys(article).length > 0;
	const articleTitle = string(article.title);
	let articleText = string(article.plain_text);
	if (!articleText?.trim()) {
		const blocks = object(article.content_state).blocks;
		articleText = Array.isArray(blocks) ? blocks.flatMap(value => {
			const block = object(value);
			const body = string(block.text);
			if (!body?.trim()) return [];
			return [block.type === "unordered-list-item" ? `- ${body}` : body];
		}).join("\n\n") || null : null;
	}
	const text = isArticle && articleText ? articleText : postText;
	if (!screenName || !/^[A-Za-z0-9_]{1,15}$/.test(screenName) || !authorName || text === null) return error("X 返回的数据不完整", 502);
	const media = object(legacy.extended_entities).media;
	const quoted = includeReferences ? nestedTweet(result, legacy, "quoted_status_result", legacy.quoted_status_id_str) : null;
	const retweeted = includeReferences ? nestedTweet(result, legacy, "retweeted_status_result", legacy.retweeted_status_id_str) : null;
	const hasQuote = legacy.is_quote_status === true || Boolean(legacy.quoted_status_id_str || result.quoted_status_result || legacy.quoted_status_result);
	const hasRetweet = Boolean(legacy.retweeted_status_id_str || result.retweeted_status_result || legacy.retweeted_status_result);
	return {
		id,
		url: `https://x.com/${screenName}/status/${id}`,
		author_name: authorName,
		author_url: `https://x.com/${screenName}`,
		author_screen_name: screenName,
		text,
		content_type: isArticle ? "article" : noteText !== null ? "note" : "tweet",
		content_complete: isArticle ? articleText !== null : true,
		...(isArticle ? { article_title: articleTitle, post_text: postText } : {}),
		created_at: string(legacy.created_at),
		likes: number(legacy.favorite_count),
		reposts: number(legacy.retweet_count),
		replies: number(legacy.reply_count),
		quotes: number(legacy.quote_count),
		views: number(object(result.views).count),
		bookmarks: number(legacy.bookmark_count),
		media: Array.isArray(media) ? media.map(item => ({ type: string(object(item).type), url: string(object(item).media_url_https) })) : [],
		source: "x_graphql",
		...(includeReferences ? { has_quote: hasQuote, quoted_tweet: quoted, has_retweet: hasRetweet, retweeted_tweet: retweeted } : {}),
	};
}

/** GET /tweet?id=... 或 GET /tweet?url=...；不接受调用者提供的任意上游 URL 或认证头。 */
export async function handleRequest(request: Request, env: XEnv, upstreamFetch: typeof fetch = fetch): Promise<Response> {
	const url = new URL(request.url);
	if (url.pathname !== "/tweet") return error("接口不存在", 404);
	if (request.method !== "GET") return error("仅支持 GET 请求", 405);
	if ([...url.searchParams.keys()].some(key => key !== "id" && key !== "url")) return error("仅支持 id 或 url 查询参数", 400);
	const id = postId(url.searchParams.get("id"));
	const fromUrl = postId(url.searchParams.get("url"));
	if ((url.searchParams.has("id") && !id) || (url.searchParams.has("url") && !fromUrl) || (id && fromUrl && id !== fromUrl) || (!id && !fromUrl)) return error("请提供有效的推文 ID 或 X 链接", 400);
	const target = (id ?? fromUrl)!;
	const bearer = env.X_WEB_BEARER_TOKEN?.trim();
	const queryId = env.X_QUERY_ID || defaultQueryId;
	if (!bearer || /[\r\n]/.test(bearer) || !queryIdPattern.test(queryId)) return error("缺少授权 Bearer Token 或操作 ID 配置", 503);
	// 只缓存已确认公开的完整结果。
	const cache = env.TWEET_CACHE;
	const cacheKey = `tweet:v2:${target}`;
	if (cache) {
		let raw: string | null;
		try { raw = await cache.get(cacheKey); }
		catch { return error("缓存暂时不可用，请稍后重试", 503); }
		if (raw) {
			try {
				const entry = object(JSON.parse(raw));
				const data = object(entry.data);
				if (typeof entry.expiresAt === "number" && entry.expiresAt > Date.now() &&
					data.id === target && data.content_complete === true && typeof data.text === "string") {
					return cacheResponse(data, "HIT");
				}
			} catch { /* 无效或过期缓存按未命中处理。 */ }
		}
	}
	const release = acquire(cache ? cacheKey : undefined);
	if (!release) return busy();
	try {
		const upstreamHeaders = new Headers({ Accept: "application/json", Authorization: `Bearer ${bearer}` });
		let guest = env.X_GUEST_TOKEN?.trim();
		if (!guest) {
			// 仅一次会话初始化；如上游拒绝，不重试。
			const activated = await upstreamFetch("https://api.x.com/1.1/guest/activate.json", {
				method: "POST", headers: upstreamHeaders, redirect: "manual", signal: AbortSignal.timeout(8000),
			});
			if (!activated.ok) return upstreamError(activated.status);
			guest = string(object(await activated.json()).guest_token) ?? undefined;
		}
		if (!guest || !/^[0-9]+$/.test(guest)) return error("游客会话不可用", 503);
		upstreamHeaders.set("x-guest-token", guest);
		const endpoint = new URL(`https://x.com/i/api/graphql/${queryId}/TweetResultByRestId`);
		endpoint.searchParams.set("variables", JSON.stringify({ tweetId: target, withCommunity: true, includePromotedContent: false, withVoice: true }));
		endpoint.searchParams.set("features", JSON.stringify(features));
		endpoint.searchParams.set("fieldToggles", JSON.stringify(fieldToggles));
		const response = await upstreamFetch(endpoint.toString(), { headers: upstreamHeaders, redirect: "manual", signal: AbortSignal.timeout(8000) });
		if (!response.ok) return upstreamError(response.status);
		const parsed = parseTweet(await response.json(), target);
		if (!parsed.ok || !cache) return parsed;
		const data = object(await parsed.json());
		const quoted = object(data.quoted_tweet);
		const retweeted = object(data.retweeted_tweet);
		if (data.content_complete !== true ||
			(Object.keys(quoted).length > 0 && quoted.content_complete !== true) ||
			(Object.keys(retweeted).length > 0 && retweeted.content_complete !== true)) return cacheResponse(data, "MISS-UNCACHED");
		try {
			await cache.put(cacheKey, JSON.stringify({ expiresAt: Date.now() + cacheTtl * 1000, data }), { expirationTtl: cacheTtl });
			return cacheResponse(data, "MISS");
		} catch {
			// 存储限额或冲突不应导致真实查询结果丢失。
			return cacheResponse(data, "MISS-UNCACHED");
		}
	} catch {
		// 不输出完整异常、Bearer 或上游正文。
		return error("X 请求失败、超时或返回无效 JSON", 502);
	} finally {
		release();
	}
}

export default {
	fetch(request: Request, env: XEnv): Promise<Response> {
		return handleRequest(request, env);
	},
} satisfies ExportedHandler<XEnv>;
