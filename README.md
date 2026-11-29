# dumate-proxy

<p align="center">
  <img src="icon.png" width="96" alt="dumate-proxy" />
</p>

<h3 align="center">把百度搭子 DuMate 的个人积分，变成任意客户端都能用的 API</h3>

<p align="center">
  <a href="#快速开始"><img alt="Node" src="https://img.shields.io/badge/node-%E2%89%A520-3ddc97?logo=node.js&logoColor=white" /></a>
  <a href="#测试"><img alt="Tests" src="https://img.shields.io/badge/tests-45%20passing-3ddc97" /></a>
  <a href="https://github.com/laolaola278-dev/dumate-proxy/actions/workflows/test.yml"><img alt="CI" src="https://github.com/laolaola278-dev/dumate-proxy/actions/workflows/test.yml/badge.svg" /></a>
  <img alt="OpenAI" src="https://img.shields.io/badge/OpenAI-compatible-4b7bec" />
  <img alt="Anthropic" src="https://img.shields.io/badge/Anthropic-compatible-d97757" />
  <a href="LICENSE"><img alt="License" src="https://img.shields.io/badge/license-MIT-blue" /></a>
</p>

<p align="center">
  一个零依赖的本地代理：读桌面端登录态 → 换 gateway token → 转成 <b>OpenAI / Anthropic 兼容</b>的 HTTP 接口，带账号、积分、签到和一块面板。
</p>

---

## 它解决什么

DuMate 桌面端把模型额度绑在个人账号上，只有它自己的客户端能用。这个代理把同一条链路搬到本机 HTTP 上：

```mermaid
flowchart LR
  A[auth.json<br/>.cookie-key] -. 只读解密 .-> P
  C[任意客户端<br/>Cherry Studio / Open WebUI / SDK] -->|OpenAI / Anthropic| P[dumate-proxy<br/>127.0.0.1:8799]
  P -->|Cookie → token| K[console.bce.baidu.com]
  P -->|Bearer token| G[dumate-svc.baidu.com<br/>/gateway/apis/v1]
  P -->|积分 / 签到| K
```

- **零依赖**：只用 Node 内置模块，没有 npm install
- **零改客户端**：Base URL 一填就能用，模型名和原生 OpenAI 一样
- **零写回**：桌面端登录态只读复用，不碰 DuMate 任何文件

## 特性

| | |
| --- | --- |
| 🔐 **三种登录** | 桌面端 auth.json 复用（aes-256-gcm 解密）· 浏览器 Cookie 粘贴 · 手动输入 |
| 🧠 **真实模型清单** | 读激活账号的 `opencode.json`，排除内部路由/OCR/向量入口，保留别名（`glm-5 → model-text`） |
| ⚡ **流式优先** | SSE 原样透传，Anthropic `/v1/messages` 也能流式翻译 |
| 🎚 **推理档位** | `none / low / high / max` 映射到 deepseek-v41-flash 的思考开关 |
| 💰 **积分与签到** | `/admin/api/quota` 余额、到期包、签到状态；`/admin/api/checkin` 一键领取 |
| 🖥 **自带面板** | 账号、积分、模型表、请求日志、Cookie 登录，全在一个页面 |
| 🔁 **自愈** | token 单飞缓存，401 自动清缓存重试，网络抖动重试一次 |
| 🧱 **安全默认** | 只绑回环；绑非回环必须设密钥；上游地址不可被客户端改写；日志全脱敏 |

## 截图

<p align="center">
  <img src="panel.png" width="880" alt="控制面板" />
</p>

## 快速开始

### 一键部署（推荐）

```bash
node scripts/deploy.mjs        # 或 npm run deploy
```

一条命令做完 **环境 → 登录 → 模型 → 自检 → 起服务**，七步全绿才算成功，末尾打印一行 `DEPLOY_RESULT` 供脚本判断。只验不起服务用 `node scripts/deploy.mjs --check`。

### 分步（想看清每一步）

```powershell
git clone https://github.com/laolaola278-dev/dumate-proxy.git
cd dumate-proxy

node bin\dumate-proxy.mjs doctor           # 1. 自检：路径、解密、模型清单
node bin\dumate-proxy.mjs login --desktop  # 2. 复用本机桌面端登录态
node bin\dumate-proxy.mjs serve            # 3. 起服务
```

打开 <http://127.0.0.1:8799/> 就是面板。Windows 也可以直接双击 `start.cmd`。

> 完整部署手册（含**给 AI 的一键指令**、常驻自启、排错表、卸载）见 [DEPLOY.md](DEPLOY.md)。

```bash
curl http://127.0.0.1:8799/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"model-text","messages":[{"role":"user","content":"你好"}]}'
```

## 客户端接入

Base URL 填 `http://127.0.0.1:8799/v1`，API Key 留空或随便填（没设 `DUMATE_PROXY_KEY` 时只接受本机请求）。

```python
from openai import OpenAI

client = OpenAI(base_url="http://127.0.0.1:8799/v1", api_key="dumate")
print(client.chat.completions.create(
    model="model-text",
    messages=[{"role": "user", "content": "你好"}],
).choices[0].message.content)
```

```js
import OpenAI from "openai"

const client = new OpenAI({ baseURL: "http://127.0.0.1:8799/v1", apiKey: "dumate" })
const stream = await client.chat.completions.create({
  model: "deepseek-v41-flash",
  stream: true,
  messages: [{ role: "user", content: "你好" }],
})
for await (const chunk of stream) process.stdout.write(chunk.choices[0]?.delta?.content ?? "")
```

Claude 形状的客户端走 `/v1/messages`，其余同 OpenAI。

## 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 存活探测，不需要密钥 |
| GET | `/v1` | 端点清单 |
| GET | `/v1/models` | 模型清单（含上下文、输出上限、是否支持推理/图片） |
| POST | `/v1/chat/completions` | 聊天，支持 `stream` |
| POST | `/v1/messages` | Anthropic 兼容层 |
| GET | `/` | 单页面板 |
| GET | `/admin/api/status` | 账号、清单来源、运行时长 |
| GET | `/admin/api/quota` | 积分总览 |
| POST | `/admin/api/checkin` | 领每日签到积分 |
| POST | `/admin/api/login` | `{"desktop":true}` 或 `{"cookie":"..."}` |
| GET | `/admin/api/logs?limit=100` | 环形日志（已脱敏） |

多账号：请求头带 `X-Dumate-Account: <id|bceAccountId>`，不带就用当前激活账号。

## 模型

清单来自激活账号的 `opencode.json`，只保留对话入口，过滤掉内部任务路由、embedding、reranker、OCR、图像生成。缺失时依次回退到本地快照、包内参考清单。

本机实测：45 条注册表 → **28 个可调用入口**，含 `model-text`（1000k / 384k / 图片）、`deepseek-v41-flash`（推理 + 图片）、`glm-53`、`kimi-k3`、`qwen3.8-max`、`doubao-seed-2-0-pro`。

> `model-text` 是上游推理路由，`max_tokens` 给太小（≤64）会把额度耗在思考上，返回空内容 + `finish_reason=length`。

### 推理档位

只对 `deepseek-v41-flash` 生效：`none` 显式关闭思考；`minimal/low/medium` 归一为 `high`；`high/max` 原样保留。四档不代表四种算力预算。

## 配置

优先级：默认值 < `config.json` < 环境变量 < 命令行参数。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DUMATE_PROXY_HOST` | `127.0.0.1` | 绑非回环地址必须设 key |
| `DUMATE_PROXY_PORT` | `8799` | `0` = 随机端口 |
| `DUMATE_PROXY_KEY` | 空 | 客户端密钥；空 = 只接受本机 |
| `DUMATE_PROXY_DATA_DIR` | `./data` | 账号、快照 |
| `DUMATE_USER_DATA_DIR` | 按平台 | 自定义 DuMate 数据目录 |
| `DUMATE_OPENCODE_CONFIG` | 自动定位 | 必须是绝对路径 |
| `DUMATE_CONSOLE_BASE` | `https://console.bce.baidu.com` | 管控面 |
| `DUMATE_GATEWAY_BASE` | `https://dumate-svc.baidu.com/gateway/apis/v1` | 模型网关 |
| `DUMATE_DEFAULT_MODEL` | `model-text` | 未传 model 时的默认值 |
| `DUMATE_MODEL_PREFIX` | 空 | 例如 `dumate/`，会自动剥掉 |

## 安全

- Cookie 等同账号凭据：只写 `data/accounts.json`（0600，原子替换），服务端对外只给脱敏视图
- 上游固定为官方两个域名，客户端改 `model` 也改不了请求目标
- 所有出站请求 `redirect: "manual"`，不带着 Cookie / token 跟随跳转
- 未设密钥时只接受 `127.0.0.1` / `::1`

## 测试

```bash
node test/run.mjs            # 4 套件 45 用例，全离线（本机 mock 上游）
node test/run.mjs server     # 只跑端到端套件
```

| 套件 | 覆盖 |
| --- | --- |
| unit | Cookie 拼装、域过滤、推理档位、清单过滤、别名、落盘、脱敏、响应翻译 |
| auth | aes-256-gcm 解密、篡改拒绝、profile 优先、缺文件报错 |
| server | health、401、非流式、流式、token 失效自愈、持续 401、Anthropic 双形态、登录/积分/签到 |
| security | 回环限制、密钥比较、上游目标不可改写、日志不含 cookie/token |

## 目录

```text
bin/dumate-proxy.mjs   CLI：serve / doctor / login / status / models / checkin / config
scripts/deploy.mjs     一键部署（环境 → 登录 → 模型 → 自检 → 起服务）
DEPLOY.md              部署手册：给 AI 的指令、常驻、排错、卸载
src/
  config.mjs    配置与校验            paths.mjs     三平台路径定位
  auth.mjs      解密 / Cookie / csrf   console.mjs   管控面客户端
  token.mjs     token 单飞缓存         upstream.mjs  只打官方 chat 端点
  models.mjs    清单 / 快照 / 别名      reasoning.mjs 推理档位
  usage.mjs     积分 / 签到            store.mjs     多账号存储
  convert.mjs   Anthropic 转换         server.mjs    路由 / 鉴权 / 流式
  dashboard.mjs 单页面板               log.mjs       环形日志 + 脱敏
test/           4 个套件 + mock 上游
```

## 已验证 / 未验证

**已验证**（Windows 11 · Node 24）：解密 46 条 Cookie、28 个模型、非流式 570–800ms、流式 SSE、积分与签到、45 用例全过。

**未验证**：macOS / Linux 真机；卸载客户端后的长期续期；企业版 / VPC 覆盖域名；图片输入与工具调用往返。

更细的证据链与协议细节见 [REVERSE-NOTES.md](REVERSE-NOTES.md)。

## License

MIT。图标来自百度搭子客户端安装目录，仅用于标识这个项目对应的服务。
