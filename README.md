# x-spider

专为 Cloudflare Workers 部署的轻量 X 公开内容读取服务。TypeScript + Workers 原生 fetch，按指定推文 ID 或链接查询，不依赖 FxTwitter、数据库、队列或浏览器。

## 当前能力

- 普通推文、Note Tweet、X Article 正文与媒体链接。
- 支持同一次响应中的一层公开引用/转发原文，不额外请求。
- 游客模式，调用方无需 Cookie 或 API Key，仅接受公开内容；不读取受保护账号、受限推文。
- 48 小时 Cloudflare KV 缓存，ID 与链接共用同一键；缓存命中不续期。不缓存失败、限流或不完整文章。
- 每个 Worker 实例最多 5 路上游查询；并发超限返回 429。KV 最终一致，跨实例不是严格全局限流。
- 公开匿名接口仅适合低负载实验。实际对外提供服务前，需要核对 X 的服务条款、数据授权及滥用保护。X 内部接口可能变更或限制，不保证持续可用。

## 本地运行

需要 Node.js 22.19+ 或 24.11+、Cloudflare CLI（cf）。

```bash
npm install
cp -n .dev.vars.example .dev.vars
# 在 .dev.vars 写入自己获授权的网页客户端 Bearer（不要提交真实值）
npm run dev
```

`X_GUEST_TOKEN` 和 `X_QUERY_ID` 可选。未配置游客会话时 Worker 仅尝试一次初始化，不重试或绕过上游限制。

## API

```bash
# 传推文 ID，替换为实际公开推文 ID
curl 'http://127.0.0.1:5173/tweet?id=1234567890123456789'
# 传完整链接
curl --get 'http://127.0.0.1:5173/tweet' --data-urlencode 'url=https://x.com/example/status/1234567890123456789'
```

本地端口以启动输出为准。响应返回 ID、作者、正文、类型、时间、互动数据和媒体；`content_complete` 表示是否取得可用正文。`quoted_tweet` / `retweeted_tweet` 为一层公开原文，未提供或受限为 null。成功缓存头为 `X-Cache: HIT` 或 `MISS`，`MISS-UNCACHED` 为未写入。响应头 `Cache-Control: no-store` 防止客户端自行缓存。缓存期间互动数据及公开状态可能变化。

## Cloudflare 部署

账户专属配置通过 `cloudflare.local.json`（已 gitignore）指定。示例：

```bash
cp -n cloudflare.local.example.json cloudflare.local.json
cp -n .dev.vars.example .dev.vars
# 编辑 cloudflare.local.json：workerName、可选 domains、已有 KV namespace ID
# 编辑 .dev.vars：配置获授权的 X_WEB_BEARER_TOKEN
npm test -- --run
npm run typecheck
npm run build
cf deploy --prebuilt --secrets-file .dev.vars
```

如不配置既有 KV ID，cf 默认可在部署时创建 KV 命名空间。如果已配置 namespace ID，可添加 `--no-provision` 避免自动创建。自定义域名需为本人 Cloudflare 账户中已激活且未被占用的域名。不要将真实凭据、账户专属配置或本地缓存提交到 Git。项目不包含现成的线上账户凭据。

## 验证

```bash
npm test -- --run
npm run typecheck
npm run build
```

离线测试覆盖普通/长文、引用/转发、访问限制、缓存过期和并发保护。当前 22 项测试通过。
