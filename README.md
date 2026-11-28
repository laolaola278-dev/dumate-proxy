# dumate-proxy

把**百度搭子 DuMate**（qianfan 桌面版，个人积分额度）的登录态逆向成 **OpenAI / Anthropic 兼容**的本地 HTTP 接口。

把**百度搭子 DuMate**（qianfan 桌面版，个人积分额度）的桌面端登录态转成 **OpenAI / Anthropic 兼容**的本地 HTTP 接口。

一个独立进程，任何客户端（Cherry Studio、Open WebUI、LobeChat、LangChain、自家脚本）都能直接接，不需要插件宿主。

| 能力 | 实现 |
| --- | --- |
| 桌面端登录态 | 读 auth.json + .cookie-key，aes-256-gcm 解密（`src/auth.mjs`） |
| 浏览器 Cookie 登录 | DevTools 复制整行 Cookie，面板粘贴后即时校验 |
| Cookie 构造 | 按域过滤 + 特殊值加引号 + csrftoken（单测覆盖空 name 脏条目） |
| gateway token | 单飞缓存 + 401 自愈 + 网络错误重试 |
| 模型清单 | 读激活账号 opencode.json，过滤内部路由，独立快照 |
| 推理档位 | deepseek-v41-flash 四档映射 |
| 接口形态 | `/v1/chat/completions`、`/v1/messages`、`/v1/models` |
| 积分 / 签到 | `/admin/api/quota`、`/admin/api/checkin` |
| 面板 | `/` 单页控制台（账号、积分、模型、请求日志） |

## 快速开始

```powershell
# 1. 自检：路径、解密、模型清单（不联网）
node bin\dumate-proxy.mjs doctor

# 2. 导入本机桌面端登录态（只读复用，不写 DuMate 目录）
node bin\dumate-proxy.mjs login --desktop

# 3. 起服务（默认 127.0.0.1:8799）
node bin\dumate-proxy.mjs serve
```

打开 <http://127.0.0.1:8799/> 就是面板：

![面板](panel.png)

```bash
curl http://127.0.0.1:8799/v1/chat/completions -H "Content-Type: application/json" \
  -d '{"model":"model-text","messages":[{"role":"user","content":"你好"}]}'

curl http://127.0.0.1:8799/v1/chat/completions -H "Content-Type: application/json" \
  -d '{"model":"model-text","stream":true,"messages":[{"role":"user","content":"你好"}]}'

curl http://127.0.0.1:8799/v1/messages -H "content-type: application/json" \
  -d '{"model":"model-text","max_tokens":256,"messages":[{"role":"user","content":"你好"}]}'
```

客户端接入：Base URL 填 `http://127.0.0.1:8799/v1`，API Key 随便填（没设 `DUMATE_PROXY_KEY` 时只校验来源是不是本机），模型选 `model-text`。

## 端点

| 方法 | 路径 | 说明 |
| --- | --- | --- |
| GET | `/health` | 存活探测，不需要密钥 |
| GET | `/v1` | 端点清单（直接把 Base URL 填 `/v1` 打开也能看到） |
| GET | `/` | 单页面板 |
| GET | `/v1/models` | 模型清单（OpenAI 形状，带 `x-dumate-api-id` / 上下文 / 输出上限） |
| POST | `/v1/chat/completions` | 聊天，支持 `stream` |
| POST | `/v1/messages` | Anthropic 兼容层（文本 / 图片 / system；工具调用只做文本化） |
| GET | `/admin/api/status` | 账号、清单来源、token 缓存、运行时长 |
| GET | `/admin/api/models` | 同 /v1/models；POST 触发清单重载 |
| GET | `/admin/api/quota` | 积分总览（剩余 / 总量 / 最近到期包 / 签到天数） |
| POST | `/admin/api/checkin` | 领每日签到积分（outcome: claimed / done / inactive / failed） |
| POST | `/admin/api/login` | `{"desktop":true}` 或 `{"cookie":"..."}` |
| GET | `/admin/api/logs?limit=100` | 环形日志（已脱敏） |
| POST | `/admin/api/accounts/activate` | `{"id":"..."}` 切换当前账号 |
| DELETE | `/admin/api/accounts?id=...` | 删账号 |

多账号：请求头带 `X-Dumate-Account: <id 或 bceAccountId>`；不带就用当前激活账号。

## 模型

模型清单来自**当前激活账号**的
`%APPDATA%\qianfan-desktop-app\qianfan_desk_xdg\<bceAccountId>\config\opencode\opencode.json`
里的 `provider.QianfanPersonalQuota.models`，只取元数据：

- 排除内部任务路由（`model-routing` / `model-ppt-validate` / `model-mm` …）、embedding、reranker、OCR、`llm-mock`、`dumate-image*`
- 保留显示别名（例如 `glm-5` 实际调用 `model-text`），名称里标注 `(API: model-text)`
- 快照落在 `data/catalog.snapshot.json`；源文件被删或卸载客户端后仍能加载
- 三层回退：源文件 → 快照 → 包内 `models.default.json`（带日期的参考清单）

本机 2026-11-28 实测：源文件 43 条注册表 → 过滤后 **28 个对话入口**，含
`model-text`（1000k 上下文 / 384k 输出 / 图片）、`deepseek-v41-flash`（推理 + 图片）、
`glm-53`、`kimi-k3`、`qwen3.8-max`、`doubao-seed-2-0-pro` 等。

### 推理档位

只对 `deepseek-v41-flash` 生效：`reasoning_effort` 取 `none` 时显式关闭思考；
`minimal/low/medium` 归一成 `high`；`high/max` 原样保留。上游只认开关，
四档不代表四种算力预算。

## 登录

三种方式，任选：

1. **桌面端复用（推荐）**：`login --desktop`，读 `auth.json`（aes-256-gcm，iv 12 / tag 16 / ct）+ `.cookie-key`，**只读**，不写 DuMate 任何文件。
2. **浏览器 Cookie**：登录 <https://login.bce.baidu.com/?from=oa_dumate> 后，在 `console.bce.baidu.com` 按 F12 → Network → 任一请求 → Request Headers 里的 **Cookie 整行**，粘贴到面板或 `login --cookie "..."`。关键 cookie（`bce-sessionid`）是 httpOnly，`document.cookie` 拿不到。
3. **手动粘贴**：同上，走 `/admin/api/login`。

## 配置

优先级：默认值 < `config.json` < 环境变量 < 命令行参数。

| 变量 | 默认 | 说明 |
| --- | --- | --- |
| `DUMATE_PROXY_HOST` | `127.0.0.1` | 绑非回环地址时**必须**设 key，否则拒绝启动 |
| `DUMATE_PROXY_PORT` | `8799` | 0 = 随机端口 |
| `DUMATE_PROXY_KEY` | 空 | 客户端密钥；空 = 只接受本机回环 |
| `DUMATE_PROXY_DATA_DIR` | `./data` | 账号、快照、日志 |
| `DUMATE_USER_DATA_DIR` | 按平台 | 覆盖 DuMate 数据目录 |
| `DUMATE_OPENCODE_CONFIG` | 自动定位 | 必须是绝对路径 |
| `DUMATE_CONSOLE_BASE` | `https://console.bce.baidu.com` | 管控面 |
| `DUMATE_GATEWAY_BASE` | `https://dumate-svc.baidu.com/gateway/apis/v1` | 模型网关 |
| `DUMATE_REQUEST_TIMEOUT_MS` | `120000` | 上游超时 |
| `DUMATE_CHECKIN_BUDGET_MS` | `25000` | 单账号签到预算 |
| `DUMATE_DEFAULT_MODEL` | `model-text` | 客户端没传 model 时 |
| `DUMATE_MODEL_PREFIX` | 空 | 例如 `dumate/`，会自动剥掉 |

```json
// config.json
{ "port": 8799, "key": "换成你的", "defaultModel": "model-text" }
```

## 目录

```
bin/dumate-proxy.mjs   CLI：serve / doctor / login / status / models / checkin / config
src/config.mjs         配置与校验
src/paths.mjs          三平台数据目录 + opencode.json 定位
src/auth.mjs           auth.json 解密、Cookie 序列化、csrftoken
src/console.mjs        管控面客户端（3xx/HTML → 登录失效）
src/token.mjs          gateway token 单飞缓存
src/upstream.mjs       只打官方 chat 端点，401 清缓存重试一次
src/models.mjs         模型清单导入 / 快照 / 别名解析
src/reasoning.mjs      deepseek-v41-flash 档位映射
src/usage.mjs          积分总览与签到
src/store.mjs          多账号存储（0600 原子写）
src/convert.mjs        Anthropic ↔ OpenAI 转换
src/server.mjs         路由 / 鉴权 / 流式转发 / 管理 API
src/dashboard.mjs      单页面板
src/log.mjs            环形日志 + 脱敏
```

## 测试

```powershell
node test\run.mjs            # 4 套件 45 个用例，全离线（本机 mock 上游）
node test\run.mjs server     # 只跑端到端套件
```

| 套件 | 覆盖 |
| --- | --- |
| unit | Cookie 拼装 / 域过滤 / csrftoken / 推理档位 / 清单过滤 / 别名 / 落盘 / 脱敏 / 响应翻译 |
| auth | aes-256-gcm 解密、篡改拒绝、profile 优先、缺文件报错 |
| server | health、401、非流式、流式、token 失效自愈、持续 401、Anthropic 双形态、登录/积分/签到 |
| security | 回环限制、密钥比较、上游目标不可改写、日志不含 cookie/token |

## 已验证 / 未验证

**本机实测（2026-11-28，Windows 11，Node 24.14）**

- `doctor`：auth.json 29,189 字节 → 解密 46 条 Cookie，含 `bce-sessionid`；模型 28 条
- 非流式：`model-text` 返回 `链路可用`，570–800ms，usage 62 tokens
- 流式：SSE 4 个 data 帧 + `[DONE]`，拼出 `流式可用`
- 积分：28,288.80 / 41,960（已用 13,671.20），签到累计 19 天

**未验证**

- macOS / Linux 真机（路径按平台约定推导，本机只有 Windows）
- 卸载 DuMate 后的长期续期（快照只保模型清单，不延长登录有效期）
- 企业版 / VPC 覆盖域名（`enterpriseApiBaseUrl`、`vpcSvcUrl` 由登录 H5 下发，本项目未追随）
- 图片输入、tool calling 往返（Anthropic 侧只做文本化）

## 安全

- Cookie 明文等同账号凭据：只写 `data/accounts.json`（0600，原子替换），日志与面板只出脱敏视图
- 上游固定为 `console.bce.baidu.com` + `dumate-svc.baidu.com/gateway/apis/v1/chat/completions`；客户端改 model 也换不了目标
- 所有出站请求 `redirect: "manual"`：不带着 Cookie / token 跟随跳转，3xx 判为登录失效
- 桌面端登录态只读复用，不写 DuMate 数据目录
