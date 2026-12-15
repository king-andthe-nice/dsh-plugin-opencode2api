# dsh-plugin-opencode2api · 本地免费 API

一键把 [opencode2api](https://github.com/jasonxu114514/opencode2api) 装进 DSH：自动下载对应平台的程序、生成配置、启动并常驻，并自动把「本地免费 API」注册成 DSH 的模型商（模型列表从网关动态获取）。装好后本机就有一个专属的、兼容 OpenAI 的免费 API。

## 1.4.4 更新

- **兼容 DSH 0.3**：`engines.dsh` 从 `>=0.2.1-rc.2 <0.3.0-0` 放宽为 `^0.2.1-rc.2 || ^0.3.0-0`，接受 `0.3.0-rc.1` 及后续 0.3.x，仍拒绝 0.4。已在本机 DSH 0.3.0-rc.1 上验证安装。
- **原生面板软降级**：注册 `dshGo.panel` / `dshGo.strip` 前先做能力检测并捕获异常；当前 DSH 没有 dsh-go 原生面板服务时，插件仍提供设置页和 `/api/opencode2api` 接口，不会因面板 API 变化导致整插件加载失败。
- **配置无需迁移**：只改兼容声明和面板注册保护，已有 `pool.json`、`supervisor.json` 和隧道配置原样可用。

## 1.4.2 更新

- **网页后台可重启/结束自身**：新增「重启管理页」和「结束管理页」。重启会拉起一个新的 supervisor 并自动接管正在运行的 API/隧道；结束只停管理页，API 和隧道继续运行。如果 DSH 插件还在运行，结束后的管理页可能约 30 秒后被插件自动拉起。
- **跨平台自重启**：通过独立的 `lib/relaunch.js`（Node，无 shell 依赖）延迟拉起新进程，Windows / macOS / Linux / Android 都能用，不依赖 `setsid`、`start` 或 `cmd`。
- **修复 pid 文件竞态**：旧 supervisor 退出时只有在 `supervisor.pid` 仍指向自己时才删除，避免把刚启动的新 supervisor 的 pid 文件误删。

## 1.4.1 更新

- **网页后台补齐设置**：`http://127.0.0.1:20242` 现在除了监控和启动/停止/重启，还能加入/退出隧道、切换仅本机/局域网、复制 API Key 与后台密码、开关自动重启、开关 WARP 出口、重装程序、查看 API/隧道日志。设置不再只放在插件面板里。
- **跨平台进程识别**：Windows 用 `tasklist`，Linux/Android 用 `/proc/<pid>/comm` 与 `/proc/<pid>/cmdline`，macOS 用 `ps`；不再依赖 Windows 上不存在的 `ps`，修复“显示在线但隧道未运行、PID 一直更换”。
- **停止更可靠**：停止 API/隧道时同时按 pid 文件、监听端口、命令行三路查找并校验进程，Android proot 下也能真正停掉 API，不再只停隧道。
- **自动接管已有进程**：守护进程启动或重启后，会把已在运行的 API/cloudflared 重新登记为当前 PID，不会重复拉起，也不会产生孤儿进程。
- **启动/停止串行化**：控制和 5 秒巡检共用锁，消除并发拉起；启动失败按 5s→10s→20s→…→120s 退避，不再每 5 秒刷一个进程。
- **操作结果如实返回**：停止/启动失败会提示“停止失败/启动失败，请查看日志”，不再一律显示成功。
- **WARP 提示**：如果当前网络无法完成 WARP 出口校验，API 会启动失败；在网页后台关闭「WARP 出口」即可恢复，等网络支持时再打开。

## 1.4.0 更新

- **独立守护进程**：`opencode2api` 与 `cloudflared` 改由常驻的 `supervisor` 管理，使用独立会话（detached）运行。关闭 DSH / dsh-go 后它们继续在后台跑；重新打开 App 不会重启它们，也不会把它们杀掉。
- **手动控制**：面板新增「启动全部 / 停止全部 / 重启全部」「启动/停止/重启 API」「启动/停止/重启 隧道」。停止状态会持久化，App 重启后仍保持停止，直到你再次启动。
- **状态监控**：面板显示守护状态、隧道在线/重连、连接数、隧道域名；也可用浏览器打开 `http://127.0.0.1:20242` 查看状态页并操作。
- **修复反复下载 cloudflared**：旧版魔数校验只读取 4 字节却要求至少 1024 字节，导致已存在的有效程序总被判为无效，反复下载失败、隧道起不来。1.4.0 已修正。
- 守护与手动状态保存在 `dsh-go/opencode2api/supervisor.json`，日志仍在同目录的 `cloudflared.log` / `opencode2api.log`。

> Android 说明：proot 进程仍受系统限制。App 正常退出时守护进程会继续运行；但系统清理后台、强制停止 App 或回收内存时可能一并结束，这是手机系统的限制。Windows / macOS / Linux 上则完全独立于 App。

## 1.3.7 更新

- 修复“cloudflared 下载失败后整台设备消失”：不再先删除旧二进制，改为先写 `cloudflared.new`，校验通过后再替换；下载失败保留旧文件，下次继续用或重试。
- 修复“重启也连不上”：心跳和 20 秒隧道检查定时器现在先启动，再处理 cloudflared。即使下载/启动失败，设备也会继续心跳并显示“隧道启动中/重连中”，不会 3 分钟后直接离线。
- 增加下载与启动的并发锁：20 秒检查、60 秒心跳和手动“立即心跳”不会再同时开多个 cloudflared 下载；慢网下只保留一个下载任务。
- cloudflared 单镜像下载超时从 120 秒放宽到 240 秒，失败后退避重试（30s/60s/120s/180s），不再每 20 秒硬撞一次。
- 心跳现在在隧道未知时上报 `tunnel:false`，避免中转站把没有隧道的设备当成可用设备派请求。

## 1.2.2 更新

- 手机原生面板与桌面设置页对齐：移除「复制接入」「复制后台」，改为「复制地址」「复制 Key」；保留「打开后台」「查看日志」「项目主页」。
- 「打开后台」在 dshGo 原生面板受平台限制：`link` 只接受 https，本地后台是 `http://127.0.0.1:8081`，因此会自动复制地址并提示粘贴到浏览器；桌面 Web UI 仍可直接打开。
- 停止/重启在 Windows 之外补充 `ss` / `netstat` 兜底，Linux/macOS/Android 按端口找进程更可靠。

## 1.2.1 更新

- 修复停止/重启：按端口反查并终止进程（Windows `netstat` + `taskkill`，macOS/Linux/Android 用 `lsof`/`fuser`/`/proc`），不再依赖可能丢失的 pid 文件；启动改为健康检查通过才算成功，并自动接管已有健康实例。
- 手机面板补齐「打开后台」「查看日志」「项目主页」，与桌面设置页功能一致。
- 推荐模型改为 `big-pickle`（`deepseek-v4.1-flash-free` 更易触发上游匿名通道限流）。
- 内置 opencode2api 版本仍固定为 v1.5.1；可用环境变量 `OPENCODE2API_VERSION` 覆盖后重装。

## 适用平台

| 平台 | 架构 | 状态 |
|---|---|---|
| Windows 10/11 | x64 / arm64 | 支持 |
| macOS | Intel / Apple Silicon | 支持 |
| Linux | x64 / arm64 | 支持 |
| Android（DSH Go，proot） | arm64 | 支持 |
| iOS | — | 暂不支持（App 沙箱不能运行外部程序） |

## 安装

最方便的是 npm（已发布，国内镜像已同步）：

```sh
dsh plugin --profile web add dsh-plugin-opencode2api
```

其他方式：

| 方式 | 命令 | 前提 |
|---|---|---|
| GitHub | `dsh plugin --profile web add github:king-andthe-nice/dsh-plugin-opencode2api` | 能访问 GitHub |
| 本地包 | `dsh plugin --profile web add ./dsh-plugin-opencode2api-1.2.2.tgz` | 有 17 KB 的 tgz |
| 局域网 | `dsh plugin --profile web add http://<手机IP>:8000/dsh-plugin-opencode2api-1.2.2.tgz` | 手机先 `python3 -m http.server 8000` |

装好后引擎会自动下载程序（约 5 MB）、生成配置并在 `0.0.0.0:8080` 启动（本机和局域网都能连）。首次下载失败会每 30 秒重试。

Windows / macOS / Linux 装好后，打开 DSH Web UI（默认 `http://127.0.0.1:3080`）→ **设置 → 本地免费 API**，就能看到状态和操作按钮；手机 App 则在「本地API」胶囊/面板里。

## 接入云端设备池（1.3.4）

如果你有一个自己的中转站（例如本项目作者的 oc-proxy），可以把这台设备变成它的一个后端，让中转站把请求分过来。

1. 中转站后台 → **管理 → 设备** → **生成接入码**（15 分钟有效，只能用一次）；
2. 在这台设备上打开插件：
   - 手机：输入框上方「本地API」→ 面板里填前端地址和接入码 → 加入设备池；
   - 桌面：设置 → 本地免费 API → **云端设备池** → 粘入接入码 → 加入设备池（服务器地址已默认填好，需要换服才展开「自定义服务器地址」）；
3. 插件会自动创建 Cloudflare 隧道、下载并启动 cloudflared、每 60 秒上报心跳。

隧道固定走 `--protocol http2 --edge-ip-version 4`：手机网络经常把 QUIC 的 UDP 7844 掐掉，走 QUIC 会一直「握手超时」然后反复重连；换成 TCP 的 http2 稳很多。

插件每 20 秒检查一次隧道真实连接数（cloudflared 的 `/ready`，只认已注册的连接）：进程还在但一条都没连上就会重启，并且带指数退避，不会秒退秒起。心跳会把这个状态一起上报，中转站据此停止往断隧道的设备派请求。

管理端看到设备「在线」后就会把请求分配过来。心跳超过 3 分钟没到会自动标记离线，重新上线自动恢复；长期不用时在管理端点「删除」会同时清理隧道和 DNS。

### 隧道连不上怎么查（Windows 尤其看这里）

1. 看日志：`<DSH_HOME>\dsh-go\opencode2api\cloudflared.log`（默认 `C:\Users\你的用户名\.dsh\...`），搜索 `ERR`、`exit`、`[plugin]`。1.3.7 起出现 `下载到的不是可执行文件` 不会删除旧文件，会保留并重试；也可以手动把正确的 `cloudflared.exe` 放到同目录，重启 DSH 即可。
2. Windows Defender 有时会拦 cloudflared：在「病毒和威胁防护 → 排除项」里把插件数据目录加进去，再重新接入。
3. 1.3.5 起，插件启动 cloudflared 后等 1.5 秒确认进程还活着；秒退会直接显示「隧道启动失败」，不再假装在线。
4. 旧版留下的 `cloudflared.pid` 可能被别的程序复用，导致插件误以为隧道在跑。1.3.5 会核对进程名（Windows 用 `tasklist`，Linux 读 `/proc/<pid>/comm`，macOS 用 `ps`），不是 cloudflared 就忽略并重新启动。
5. 回源地址统一用 `http://127.0.0.1:8080`，避免 Windows 上 `localhost` 先解析到 `::1` 而本地服务只监听 IPv4。

退出：面板里点「退出设备池」，会同时从中转站删除这台设备。

## 使用

装好后插件会自动把本地 API 注册成模型商「本地免费 API」，模型列表从 `/v1/models` 动态获取。直接在 DSH 的模型选择器里选它下面的免费模型即可，不需要手动填 URL 和 Key。

桌面端在 **设置 → 本地免费 API** 里操作；手机端在「本地API」面板里操作。面板会显示「模型商：已自动配置」。如果没配上，点面板里的「自动配置」重试；仍然失败时再手动接入：

1. 打开「本地免费 API」面板。
2. 点「复制地址」得到本机/局域网地址，点「复制 Key」得到 API Key：

   ```text
   本机：http://127.0.0.1:8080/v1
   局域网：http://<你的局域网IP>:8080/v1
   API Key：<随机生成>
   推荐模型：big-pickle
   ```

3. 在 DSH 里添加 OpenAI 兼容服务商，Base URL 填上面的地址，API Key 填生成的 Key。

## 功能（桌面设置页 / 手机面板）

- **启动 / 停止 / 重启 / 重装**：重装会重新下载程序。
- **仅本机 / 开局域网**：切换监听地址（`127.0.0.1` 或 `0.0.0.0`）。
- **复制地址 / 复制 Key / 打开后台**：桌面设置页与手机面板都提供（手机原生面板的「打开后台」受 https 限制，会自动复制地址）。
- **自动配置**：重新把本地 API 注册为模型商「本地免费 API」，并同步最新模型列表。
- **运行日志**：桌面设置页可展开查看最后 40 行；手机面板新增「查看日志」，也可看数据目录里的 `opencode2api.log`。
- 状态实时显示；进程挂掉会自动拉起。

## 界面说明

- **Windows / macOS / Linux（DSH Web UI）**：**设置 → 本地免费 API**，有状态、启动/停止/重启、监听切换、复制地址/Key、自动配置、重装和日志。
- **dsh-go 手机 App**：有「本地API」胶囊、状态条和原生面板。
- dsh-go 原生界面（胶囊/状态条/面板）只存在于手机 App；桌面端用的是 DSH Web UI 的设置页，不是 dsh-go 原生面板。

### Windows 装完看不到界面？

1. 先确认插件已装：DSH Web UI → 插件 → **已安装**，应看到 `dsh-plugin-opencode2api`。
2. 打开 **设置 → 本地免费 API**（1.2.0 起提供桌面设置页）。1.1.0 只有手机原生面板，桌面没有界面。
3. 如果插件市场里标着「本地开发」，说明装的是本地链接；想用 npm 版先移除再装，然后重启 DSH：

   ```powershell
   dsh plugin --profile web remove dsh-plugin-opencode2api
   dsh plugin --profile web add dsh-plugin-opencode2api
   ```

## 自动配置

网关就绪后，插件会：

- 把 `http://127.0.0.1:8080/v1` 注册为 `llm-pi-ai` 的提供方 `opencode2api`，显示名「本地免费 API」；
- 把本地 API Key 写入 DSH 凭据 `OPENCODE2API_API_KEY`（不写进配置文件）；
- 从 `/v1/models` 读取模型，写入上下文窗口、输出上限、图片输入和推理档位；
- 模型列表变化时自动更新，没变化不重复写。

不想自动配置时，在 DSH 的「设置 → 模型」里删掉「本地免费 API」即可；插件不会再加回来，除非模型列表变化或你点「自动配置」。

## 管理后台

浏览器打开 `http://127.0.0.1:8081`（或局域网地址），账号 `admin`，初始密码见桌面设置页（仅本机显示）或 `webui-password.txt`；后台改过后以新密码为准。后台可以改密码、查看请求、管理上游 Key 等。

## 数据目录

```text
$DSH_HOME/dsh-go/opencode2api/      # 默认 ~/.dsh/dsh-go/opencode2api/
├── opencode2api                    # 程序
├── config.json                     # 网关配置（监听、Key、匿名开关等）
├── webui-password.txt              # 后台初始密码（后台改过后会失效）
├── auto-provider.json              # 自动配置状态（模型列表指纹）
└── opencode2api.log                # 运行日志
```

## 配置说明

本插件为了开箱即用，默认开启匿名免费通道，并生成随机 `server_keys` 保护 `/v1/*`。注意：上游 opencode2api 本身默认**关闭**匿名，且明确提示匿名流量可能被大量拦截。想更稳可以：

- 在后台填入自己的 Zen / Go Key（`zen_keys` / `go_keys`），或
- 关闭匿名，只用自己的 Key。

匿名通道由上游提供，可能被限流或拦截，仅供个人轻量使用；请遵守 OpenCode 与各模型服务的条款。

## 卸载

```sh
dsh plugin --profile web remove dsh-plugin-opencode2api
```

卸载不会删除 `$DSH_HOME/dsh-go/opencode2api/`；需要时手动删除该目录。

## 能力与风险

插件会读写本地文件、下载并运行外部程序、访问网络。请只从可信来源安装；公开分发代理免费模型时，请遵守上游服务条款。

## 出处与许可

本插件是 [opencode2api](https://github.com/jasonxu114514/opencode2api) 的**非官方**安装器，与作者无隶属关系。

- opencode2api：**GPL-3.0-or-later**，源码与许可证见[上游仓库](https://github.com/jasonxu114514/opencode2api)。
- 本插件**不打包、不修改** opencode2api；安装时从上游 GitHub Releases 下载官方原版二进制，以独立进程运行。
- 本插件自身代码：**MIT**（见 `LICENSE`）。
- 上游程序按“无担保”提供；匿名通道可能被上游限流或拦截，长期使用建议在后台填入自己的 Zen / Go Key，并遵守 OpenCode 与各模型服务的条款。

详见 [THIRD_PARTY_NOTICES.md](THIRD_PARTY_NOTICES.md)。

## License

MIT
