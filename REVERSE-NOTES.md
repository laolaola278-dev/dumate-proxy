# 逆向笔记：DuMate 登录态 → OpenAI 兼容接口

把 DuMate 桌面端的登录态与模型网关拼成一条可用链路。本文件只记录**证据**与**为什么这么写**，
代码在 `src/`，实机验证结果在 README「已验证 / 未验证」。

## 1. 凭据链（每一跳都实测过）

```
auth.json (cookies 字段, base64)
  └─ aes-256-gcm，iv=12B | tag=16B | ciphertext，key = .cookie-key(32B)
       └─ 明文 Electron cookie 数组 [{name,value,domain,path,httpOnly,secure}]
            ├─ 按目标域过滤 + 值含 : | ; = 空格 时加引号 → Cookie 头
            └─ bce-user-info 的值 → csrftoken 头（POST 必需）
                 └─ GET  /api/dumate/app/token/get        Cookie → gateway token（约 14h）
                      └─ POST dumate-svc.baidu.com/gateway/apis/v1/chat/completions
                           Authorization: Bearer <gateway token>
```

本机 `auth.json` 结构（只记字段名）：顶层 `cookies`、`activeProviderType`、`accountProfiles[]`、`activeProfileId`；
profile 里有 `profileId / bceUserId / bceAccountId / displayName / encryptedCookies`。
**顶层与 profile 各存一份密文**，本项目优先用激活 profile 的 `encryptedCookies`（账号切换时更准）。

实测：29,189 字节 auth.json → 46 条有效 cookie（原始 47 条，其中 1 条 name 为空，必须丢掉，否则拼出 `=value`）。

## 2. 两个必须照抄的细节

| 细节 | 后果 | 实现 |
| --- | --- | --- |
| POST 用「按域过滤 + 特殊值加引号」重建 Cookie，并带 `csrftoken` + `X-Requested-With` + `Origin/Referer` | 少一个就回「登录凭证已过期」 | `auth.mjs: buildCookieHeader/extractCsrfToken` |
| `redirect: "manual"`，3xx 与 HTML 响应都判 `signIn=expired` | 跟随后只能拿到登录页 HTML；用 `redirect:"error"` 会把 401 退化成 502 | `console.mjs / upstream.mjs` |

## 3. 模型注册表

源文件：`<userData>/qianfan_desk_xdg/<bceAccountId>/config/opencode/opencode.json`
→ `provider.QianfanPersonalQuota.models`。

本机 2026-11-28：45 条（43 个唯一 id），过滤后 28 个对话入口。过滤规则：

| 规则 | 例子 | 结果 |
| --- | --- | --- |
| `model-*` 除 `model-text` 外都是内部任务路由 | `model-routing`、`model-ppt-validate`、`model-mm` | 排除 |
| embedding / reranker / ocr / mock / 图像生成 | `qwen3-embedding-4b`、`qianfan-ocr`、`llm-mock`、`dumate-image0.1` | 排除 |
| key ≠ id 且 id 自身也是条目 → 显示别名，**保留** | `glm-5` → `model-text` | 保留，名称标 `(API: model-text)` |
| 缺 `limit.context/output` | `no-limit` | 排除 |
| 输入模态不含 text | 纯图像入口 | 排除 |

有些实现会**丢掉**别名；本项目保留，因为客户端很可能就是按 `glm-5` 这类 key 调用的。

## 4. 模块职责

| 模块 | 职责 | 要点 |
| --- | --- | --- |
| `src/paths.mjs` | 三平台数据目录 / opencode.json / install 信息 | 兼容 `dumate-install.json` 与老版 `install.json` |
| `src/auth.mjs` | 解密、Cookie 序列化、csrftoken | 空 name 的脏条目必须丢弃 |
| `src/console.mjs` | 管控面客户端 | 3xx 与 HTML 都判 `signIn=expired` |
| `src/token.mjs` | gateway token 单飞缓存 | 非登录类错误重试一次 |
| `src/upstream.mjs` | 只打官方 chat 端点 | 401 清缓存重试；目标 URL 不可被客户端改写 |
| `src/models.mjs` | 清单导入 / 快照 / 别名解析 | 别名保留并标注真实 API id |
| `src/reasoning.mjs` | 推理档位映射 | 只作用于 `deepseek-v41-flash` |
| `src/usage.mjs` | 积分与签到 | done / claimed / inactive / failed 四态 |
| `src/store.mjs` | 多账号存储 | 0600 原子写，对外只给视图 |
| `src/server.mjs` | 路由 / 鉴权 / 流式转发 | 密钥、回环、脱敏、上游白名单 |

## 5. 双链域名（phase2 结论，本项目只用前两个）

| 链 | 域名 | 用途 |
| --- | --- | --- |
| 管控面 | `console.bce.baidu.com` | token / 积分 / 签到 / user info |
| 模型网关 | `dumate-svc.baidu.com` + `/gateway/apis/v1/chat/completions` | 聊天 |
| WebSocket 网关 | `wss://dumate-svc.baidu.com` | 本项目不用 |
| 企业版 / VPC | `enterpriseApiBaseUrl` / `vpcSvcUrl`（登录 H5 下发） | 未追随 |
| 图像生成 | `qianfan.baidubce.com` | 未接入 |

## 6. 实测记录

```
doctor          解密 46 条 cookie / 28 个模型 / install E:\project\baidu\DuMate 1.0.91
status          28,288.80 / 41,960 积分，签到累计 19 天
chat 非流式     200  570–800ms  content=链路可用  usage=62
chat 流式       200  SSE 4 帧 + [DONE]  拼出 流式可用
测试            4 套件 45 用例全通过（mock 上游）
```

一次真实冷启动曾出现 `fetch failed`（11s，发生在换 token 那一跳），重试即恢复；因此
`token.mjs` 对非登录类错误加了一次 300ms 重试。

## 7. 边界

- `model-text` 是推理路由：`max_tokens` 给太小（≤64）会把额度耗在思考上，返回空 content + `finish_reason=length`。这是上游特性。
- 渠道声明的 1000k 上下文没有做过百万 token 压测；清单存在 ≠ 账号有权限。
- 快速切换账号时 token 缓存按 cookie 串分键，不会串号；但 `X-Dumate-Account` 指定不存在的账号会 401。
- 本项目不做客户端指纹伪造（`X-Dumate-*` 系列头），实测直连网关不需要；若上游收紧，先补 `User-Agent` 之外的 `X-Dumate-Pc-Version` 一类头。
