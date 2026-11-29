# 本地部署手册（人看一遍，AI 直接跑）

这篇文档有两个读者：

- **你**：想知道这东西装在哪、怎么起、出问题看哪。
- **AI**：把下面「给 AI 的指令」整段复制过去，它就能自己完成部署、自检、起服务，不需要你回答任何问题。

---

## 一、给 AI 的指令（复制这段）

> 把整段粘给任意能执行命令的 AI（Codex / Claude Code / Cursor / OpenClaw / 本地 agent），它会自己跑完。

```text
你是部署执行器。任务：在本机把 dumate-proxy 跑起来，直到http://127.0.0.1:[PORT]/v1/models 返回非空列表。

约束
1. 不要向用户提问，缺什么就用默认值；只有「没有任何登录态」时，才停下来要求用户二选一（登录客户端 / 提供 Cookie）。
2. 不要打印任何 Cookie、token、账号 id 原文；日志里出现就截断。
3. 每一步失败都按《故障排查》表处理，最多重试 2 次，仍失败就输出失败步骤与原因，不要假装成功。
4. 不要修改 ~/.config/magpie 或 DuMate 安装目录。
5. 允许的改动范围：当前项目目录，以及项目下的 data/。

步骤
1) 检查 Node：node -v 必须 ≥ 20；否则先装 Node 20+ 再继续。
2) 取代码：git clone https://github.com/laolaola278-dev/dumate-proxy.git && cd dumate-proxy
   （已有目录则 git pull --ff-only）
3) 自检：node scripts/deploy.mjs --check --json
   读最后一行 DEPLOY_RESULT：ok 必须为 true；models 必须 > 0。
4) 起服务（后台）：
   - Windows: Start-Process node -ArgumentList "scripts/deploy.mjs","--port","8799" -WorkingDirectory (Get-Location) -WindowStyle Hidden -RedirectStandardOutput deploy.log -RedirectStandardError deploy.err.log
   - macOS/Linux: nohup node scripts/deploy.mjs --port 8799 > deploy.log 2>&1 &
5) 验收：
   curl -s http://127.0.0.1:8799/health           → {"ok":true,...}
   curl -s http://127.0.0.1:8799/v1/models        → {"object":"list","data":[...]} 且 data 长度 > 0
6) 报告：给出 Base URL（http://127.0.0.1:8799/v1）、模型数量、日志路径、停止方法。

完成判据（全部满足才算成功）
- /health 返回 ok=true
- /v1/models 的 data 非空
- 进程仍在运行（再请求一次 /health 仍 200）

失败处理
- 退出码 2 / 提示「没有可用登录态」→ 让用户二选一：先登录百度搭子客户端后重跑；或提供 console.bce.baidu.com 请求头里的整行 Cookie，用 --cookie "..." 重跑。
- EADDRINUSE → 换 --port 8800 重试。
- 其余按《故障排查》表。
```

---

## 二、30 秒手动部署

```powershell
git clone https://github.com/laolaola278-dev/dumate-proxy.git
cd dumate-proxy

node scripts/deploy.mjs          # 一条命令：环境→登录→模型→自检→起服务
```

看到这段就成功了：

```text
  ✓ 环境     Node v24.x
  ✓ 配置     127.0.0.1:8799 · ...\data · 密钥 未设（仅本机）
  ✓ 登录     桌面端登录态 · *******2745 · 46 条 Cookie
  ✓ 模型     28 个入口 · 来源 desktop
  ✓ 自检     剩余 28788.80 / 42460.00 积分 · 签到 20 天
  ✓ 服务     http://127.0.0.1:8799 · health ok
  ✓ 接口     /v1/models 返回 28 个模型

  就绪    http://127.0.0.1:8799/v1
```

## 三、部署脚本做了什么

| 步骤 | 动作 | 失败会怎样 |
| --- | --- | --- |
| 1 环境 | 校验 Node ≥ 20 | 退出码 1，提示升级 |
| 2 配置 | 合并默认值 / config.json / 环境变量 / 命令行；建 data/ | 端口或 URL 非法直接退出 |
| `--cookie "<整行 Cookie>"` | 无桌面端时用浏览器 Cookie 登录（需含 bce-sessionid） |
| 4 模型 | 读激活账号 opencode.json，回退快照 / 参考清单 | 模型 0 个则退出 |
| 5 自检 | 查积分（失败只警告，不影响部署） | 网络问题不阻断 |
| 6 服务 | 起 HTTP，随后自查 /health 与 /v1/models | 端口占用等会明确报错 |

参数：

| 参数 | 作用 |
| --- | --- |
| `--port 8799` | 端口，默认 8799，`0` = 随机 |
| `--host 127.0.0.1` | 绑定地址；非回环必须配 `--key` |
| `--key abc` | 客户端密钥（`Authorization: Bearer abc`） |
| `--data-dir D:\dp` | 账号与快照存放位置 |
| `--cookie "<整行 Cookie>"` | 无桌面端时用浏览器 Cookie 登录（需含 bce-sessionid） |
| `--check` | 只自检，不起服务 |
| `--json` | 末尾输出一行 `DEPLOY_RESULT {...}`，给机器读 |

## 四、验收（别只看「启动成功」）

```bash
curl -s http://127.0.0.1:8799/health
# {"ok":true,"service":"dumate-proxy","version":"1.0.0","models":28,"loggedIn":true,...}

curl -s http://127.0.0.1:8799/v1/models | head -c 200
# {"object":"list","data":[{"id":"deepseek-v4-flash-0731",...

curl -s http://127.0.0.1:8799/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"model-text","max_tokens":256,"messages":[{"role":"user","content":"只回复四个字：部署完成"}]}'
# {"id":"gd-...","choices":[{"message":{"role":"assistant","content":"部署完成"},...
```

流式再验一次：

```bash
curl -N http://127.0.0.1:8799/v1/chat/completions \
  -H "Content-Type: application/json" \
  -d '{"model":"model-text","stream":true,"max_tokens":256,"messages":[{"role":"user","content":"你好"}]}'
# data: {"choices":[{"delta":{"content":"你"}}]} ... data: [DONE]
```

## 五、常驻运行

**Windows（计划任务，开机自启）**

```powershell
$dir = "C:\path\to\dumate-proxy"
schtasks /Create /TN "dumate-proxy" /SC ONLOGON /RL LIMITED /TR "cmd /c cd /d $dir && node scripts\deploy.mjs --port 8799 >> deploy.log 2>&1" /F
schtasks /Run /TN "dumate-proxy"
```

**Linux（systemd）**

```ini
# /etc/systemd/system/dumate-proxy.service
[Unit]
Description=dumate-proxy
After=network-online.target

[Service]
Type=simple
User=%i
WorkingDirectory=/opt/dumate-proxy
ExecStart=/usr/bin/node scripts/deploy.mjs --port 8799
Restart=on-failure
RestartSec=5

[Install]
WantedBy=multi-user.target
```

```bash
sudo systemctl daemon-reload && sudo systemctl enable --now dumate-proxy
journalctl -u dumate-proxy -f
```

**macOS（launchd）**：`~/Library/LaunchAgents/com.dumate.proxy.plist`，`ProgramArguments` 指向 `node` 与 `scripts/deploy.mjs`，`RunAtLoad=true`，然后 `launchctl load -w`。

## 六、故障排查

| 现象 | 原因 | 处理 |
| --- | --- | --- |
| `--cookie "<整行 Cookie>"` | 无桌面端时用浏览器 Cookie 登录（需含 bce-sessionid） |
| `EADDRINUSE` | 端口被占 | `--port 8800` 换一个 |
| `models` 为 0 | 找不到 `opencode.json` | 设 `DUMATE_OPENCODE_CONFIG=<绝对路径>`，或让客户端重新登录生成配置 |
| `401 authentication_error` | Cookie 过期 | 删 `data/accounts.json`，用 `--desktop` 或新 Cookie 重登 |
| `502 fetch failed` | 出网抖动 | 重试；连续失败检查 DNS / 代理 |
| `invalid_api_key` | 换 token 失败 | 确认 Cookie 里有 `bce-sessionid`；重登一次 |
| 回复为空、`finish_reason=length` | `max_tokens` 太小，思考吃光额度 | 提到 256 以上 |
| 绑定非回环被拒 | 安全策略 | 加 `--key`，或继续用 127.0.0.1 |
| 中文乱码 | 终端编码 | `chcp 65001`（Windows）/ 设 `LANG=zh_CN.UTF-8` |
| 防火墙弹窗 | Windows 首次监听 | 仅本机使用可拒绝，不影响回环访问 |

## 七、升级与卸载

```bash
# 升级
git pull --ff-only
node scripts/deploy.mjs --check      # 先验，再重启服务

# 卸载
# 1) 停进程（Ctrl+C / schtasks /End / systemctl stop）
# 2) 删除 data/（里面是登录态与快照）
# 3) 删除项目目录
```

## 八、安全边界

- 登录态是**账号级凭据**：只落 `data/accounts.json`（0600，原子写），已被 `.gitignore` 排除，不要提交、不要打包分享。
- 默认只绑 `127.0.0.1`；要跨机访问必须 `--key` + 反向代理 TLS，不要把裸端口暴露到公网。
- 上游固定为 `console.bce.baidu.com` 与 `dumate-svc.baidu.com/gateway/apis/v1`，客户端改 `model` 也改不了请求目标。
- 本项目的日志与面板只输出脱敏视图，不含 Cookie 原文。

---

需要更底层的协议细节（密文布局、Cookie 构造、token 交换）看 [REVERSE-NOTES.md](REVERSE-NOTES.md)。
