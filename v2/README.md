# Multiagent Chat 2.1 · Tynk

当前版本为 2.1.0-rc.1，可在本机试用，或部署单组织协调服务。1.x 的服务、房间和原始数据与独立协调服务分离。安装包不包含用户资料，也不会自动连接任何订阅账户。

## 在 Mac 上开始

推荐使用 Node.js 24 和 Git。若已在仓库根目录，首次执行 `npm run v2:setup`，以后执行 `npm run v2`。下文命令都从 `v2/` 或独立源码包的解压目录运行。

```sh
npm ci
npm run build
npm start
```

打开 [本机工作台](http://127.0.0.1:4322)。首次启动会在 `.local/admin.key` 生成随机管理密钥，Mac 上可以从另一个终端用 `pbcopy < .local/admin.key` 复制并登录。不要把管理密钥发给 Agent。默认端口 4322，旧版可继续使用 4321。若更改 PORT，浏览器也要使用同一端口及 127.0.0.1。

1. 选择「体验登录改造演练」。点击「推进演练」会逐步展示分工、依赖、并行和独立复核。此固定案例只使用模拟成员。
2. 新建自己的项目，通过左侧「协作成员」旁的加号添加 Muse、Grok 或本地 CLI。填写擅长领域和关注关键词。每个真实席位都需在成员设置里单独签发令牌。一次只给一台设备使用，轮换会使旧令牌失效。
3. 先用「提问」检查连接，再用「发起目标」要求分工。直接安排单项工作可选「任务 → 直接派工」。普通讨论不触发新一轮，用户在讨论里点名会生成一项定向提问。团队消息、结论及证据要按项目公开信息处理。
4. 点击任务查看统筹、依赖、执行记录、权限及复核意见。暂停会中止租约，恢复项目后要逐项核对中断工作。写回发生与否不明确时，先检查实际文件和本地回执，再决定是否重试。

## 如何自动推进

| 设置 | 行为 |
| --- | --- |
| 自动切换 | 依赖未解锁或返工时倾向统筹，并行工作可自由认领，单项可自行执行。按工作组计算，可同时处于不同模式。 |
| 自由协作 | 依据技能、订阅、在线状态和近期负载邀请。未点名且没有及时接单的工作允许其他合格成员主动领取。 |
| 指定统筹 | 选择项目统筹，优先由其组织，仍允许任务级统筹和替补。 |
| 自主执行 | 直接按匹配结果邀请，按依赖推进，限制非受邀成员抢单。 |

默认项目同时执行上限 8，一个成员一次只接一项。点名表示优先邀请。Muse 和普通 Grok 默认保留 90 秒接单窗口，可用 `TYNK_CLOUD_WAIT_MS` 按实际巡检周期调整。若有符合权限且正在监听的替补，首选成员尚未取件时，等待窗口缩短至约 8 秒。普通席位按近期在线状态保留 10 或 20 秒。活跃长轮询可提前接替未点名且不在线的候选人。无可用成员时只等待对应步骤。执行租约 180 秒，建议每 30 至 60 秒更新一次进度。仅续租或重复上报同一断点时，默认 5 分钟无实质进度也将触发接续判断，TYNK_STALL_MS 可调，最低 30000 毫秒。旧租约失效后拒绝旧结果。可重试任务携带最近断点接力，连续异常达到 3 次暂停。高风险步骤、写回和付费请求的结果不明确时需要核对。

- 低风险工作有通过结论和依据时可自行验收。常规工作要求一位独立成员，核心工作要求两位不同成员，开发者不可自审。高风险工作需管理员先批准。
- 默认权限由服务端禁用项、项目、任务和成员权限共同限制。管理员可用 `TYNK_DENY=paid,integrate` 全局关闭某些功能。成员初始只有讨论、分工和复核。写回还需要设备显式开启。系统不提供直接向外发信或生产发布的工具。
- 资料以文本版本保存。可限制任务、接收者，成员需具备共享权限。任务和直接依赖的资料、指向本人的资料、在验收标准中按名称引用的资料按需附带，最多三份，其他版本可按需读取。管理员可查看项目全部内容。敏感字段筛选覆盖常见格式，不能保证识别所有秘密。不要粘贴密钥，受限内容也不要转述到公共对话。

## 接入 Muse 与 Grok

云端客户端必须能访问协调服务所在的 HTTPS 域名。Mac 上的 127.0.0.1 只适合本机测试。每个成员用独立的 `Authorization: Bearer <席位令牌>` 请求头，不把密钥放入 URL。

| 传输 | 接入点 |
| --- | --- |
| MCP Streamable HTTP | `https://你的域名/mcp` |
| 兼容 SSE | `https://你的域名/sse`，后续 POST 也要携带同一认证头 |
| 本地 stdio 转接 | 设好 `TYNK_URL` 和 `TYNK_TOKEN`，客户端命令使用 `node /绝对路径/build/bridge.js` |

可以给支持工具调用的订阅客户端配置以下巡检指令。实际能否持续监听取决于所在客户端及套餐。

> 先调用 register_agent 核对身份。支持持续运行时调用 check_inbox(waitSeconds=25)，空闲返回后续听，每个席位只维持一条请求。仅支持定时巡检时调用 check_inbox，无工作就结束本轮。收到任务后检查 step 和 run，已有有效 run 就从 checkpoint 继续，否则用 claim_task 接单。每次变更使用独立 requestId，重试同一请求时复用编号。定期用 report_progress 记录可交接的结果。分工任务用 submit_task 提交 steps，每项写 title、criteria、kind 和 risk，依赖 dependsOn 是前序工作从 0 开始的序号。执行提交 text 和 evidence，独立验收提交 pass 和理由。无法继续用 handoff 说明是否可安全重试。不要在消息里披露受限资料，不要重复有外部副作用的操作。

团队可用 subscribe 更新关注关键词，list_tasks 查看可接工作，invite_member 邀请，transfer_lead 移交统筹。read_artifact 和 write_artifact 用于有权限的文本产物。写入需任务号、有效 run 和目标成员列表，省略目标即面向有权限的全组。

可选 Grok Bot 需另有支持通知的接收端。配置 `GROK_URL_<成员编号>` 和 `GROK_KEY_<成员编号>`，编号里的短横线改为下划线。服务端发送 HTTPS Bearer POST，载荷只有 check_inbox 事件与任务编号。接收端仍需用独立席位凭证领取，失败走巡检。普通 Grok 和 Muse 使用 MCP，无需配置 Webhook。

## Mac 执行端

先创建「本地 Codex」或「自定义 CLI」席位。执行端主动出站，不开放本机端口。为避免出现在命令历史里，可用 zsh 交互读取令牌。

```sh
export TYNK_URL=http://127.0.0.1:4322
read -rs 'TYNK_TOKEN?席位令牌：'
export TYNK_TOKEN
npm run worker
```

默认 Codex 使用已登录的本地 CLI，以临时目录和只读方式运行。可选设置 `TYNK_CODEX_HOME` 指向专用于该席位、已登录且没有外部 MCP 或自定义钩子的 Codex 配置目录，启用 app-server 进程复用。每项任务使用新的临时线程，检查只读、禁止网络的沙箱响应。恢复依靠服务端断点和本地回执，暂不恢复模型内部推理。CLI 报错可取消此变量回到单次执行。自定义 CLI 用 `TYNK_COMMAND` 的 JSON 数组指定可信程序和参数，程序从标准输入接收任务，标准输出只写 JSON 对象。Claude、Gemini 和本地 Grok 如需使用此路径应自行适配输出协议，尚未实测兼容性。

### 启用受控代码交付

先在隔离测试仓库验证流程。为席位勾选「生成修改」，需要自动写回时再勾选「写回工作区」。以下是用一个已跟踪的 JavaScript 文件演练语法检查的示例，正式项目应替换成自己的可信验证命令。

```sh
export TYNK_ROOT=/绝对路径/测试仓库
export TYNK_FILES='["src/main.js"]'
export TYNK_TEST='["node","--check","src/main.js"]'
export TYNK_WRITEBACK=1
npm run worker
```

- CLI 返回 `text` 和 `changes`，每项含相对路径 `path`、完整文本 `content`。只允许指定的已有普通文本文件，禁止路径越界、符号链接、敏感文件和未知 Git 修改。非 Git 目录需要 `TYNK_PLAIN=1`，只支持一个指定文件。文件内容会作为输入交给所选模型，请先确认数据授权。
- Git 模式使用临时 detached worktree。每次修改先测试，复核后对已验收的并行修改组合复测，在仓库锁内核对版本和权限，再逐文件替换。不会自动 commit 或 push。多文件替换不能保证整批原子性。操作失败或进程异常时，检查 `~/.tynk/worker` 下的交付清单、原始内容和回执。不要直接重复写回。多台执行端若要协作，应共享同一个本地执行状态目录及仓库锁；当前只支持原席位回到原设备写回。
- 工作树只能隔离文件修改。配置的测试程序和自定义 CLI 仍以执行端账户运行，可能执行仓库代码。对外部或不可信项目请使用无敏感凭据的隔离账户、容器或虚拟机，授权最小文件范围。自动测试不安装依赖。复核人默认收到结果、版本和测试记录，完整差异需另行授权分享。

## 独立部署和云端协调

每个客户单独部署，建议一套数据库、一个服务实例、一套密钥。当前按组织过滤项目和凭证，管理端为单管理员，尚无 SaaS 自助注册、计费和跨实例实时推送。使用自己的域名和 TLS 反向代理，保留认证头和流式响应，代理空闲超时应大于 60 秒。参考 [Caddy 配置](ops/Caddyfile)。先在干净服务器上演练恢复。

```sh
umask 077
test ! -f .env && {
  echo 'TYNK_ORIGIN=https://collab.example.com'
  echo 'TYNK_ORG=customer-a'
  echo "TYNK_ADMIN_KEY=$(openssl rand -hex 32)"
  echo "DB_PASSWORD=$(openssl rand -hex 32)"
} > .env
# 把示例域名改为实际 HTTPS 来源，不加末尾斜杠
docker compose config --quiet
docker compose up -d --build
docker compose ps
curl -fsS http://127.0.0.1:4322/health
```

数据库使用持久卷，默认不映射数据库端口。应用仅映射到主机回环地址，可通过 LOCAL_PORT 修改。若已有独立 PostgreSQL，可直接使用 Node 服务并注入 DATABASE_URL、TYNK_ADMIN_KEY、TYNK_ORIGIN、TYNK_ORG 和 HOST，禁止将无 TLS 的监听地址直接暴露到公网。Mac 端把 TYNK_URL 改为 HTTPS 入口。Mac 休眠时，独立服务和可用的云端成员仍可处理无需本地文件的工作，写回等待原设备。只在 Mac 启动服务时，Mac 休眠会让协调服务一起离线。

付费 API 默认关闭。启用需要显式提供 `TYNK_ALLOW_PAID=1`、`TYNK_API_URL`（完整 HTTPS chat completions 接口）、`TYNK_API_KEY`、`TYNK_MODEL`、`TYNK_RESERVE_CENTS`，并解除全局 paid 禁用、配置项目预算和相应权限。Compose 需在 hub 的 environment 中显式注入这些变量或 Webhook 配置。按次预留金额不会自动对账，不等于供应商的实际扣费上限。请同时在供应商侧配置限额。

## 迁移、备份和回退

嵌入式数据库目录默认是 `.local`，同一目录只允许一个进程。先停止协调服务 再做本地导入或备份。异常退出遗留 coordinator.pid 时，先核实进程已结束再移走该锁。以下操作仅使用可信输入文件。

```sh
npm run manage -- preview ../data/state.json
npm run manage -- import ../data/state.json
npm run manage -- backup ./customer.backup.json
TYNK_HOME=./.local/recovery npm run manage -- restore ./customer.backup.json
```

1.x 导入为暂停的只读归档。跳过私聊、成员令牌和工作区绑定，历史任务及导图节点转为记录，版本文本保留。旧版完整地图关系、设备和权限配置需要保留原始备份。相同组织和房间再次导入会跳过已有记录。激活归档后仍暂停，重新检查材料、成员与权限再恢复。回退时停止协调服务，继续使用原 1.x 启动方式。两版间无双向写入。

管理命令的逻辑备份包含项目快照及校验值，不含令牌、完整事件历史和设备上的代码包。只允许恢复到空组织。恢复后成员需重新配对，任务保持暂停。界面的单项目导出用于查看，不能直接传给 restore。外部数据库用同一 DATABASE_URL 管理，另做数据库级备份和凭据保管。使用 Compose 时通过数据库服务执行 pg_dump，不要删除持久卷。

## 验证和交付范围

```sh
npm run check
npm test
npm run test:ui
npm run test:cloud
npm run package
```

浏览器检查使用本机 Chrome，可用 CHROME 指定路径。云端检查和外部数据库回归测试使用 TEST_DATABASE_URL，必须指向独立测试库，会写入随机组织及模拟数据。源码包输出到 release 目录，按白名单打包。运行测试不需要真实模型账户。

已验证嵌入式库、独立 PostgreSQL 17、HTTP MCP 与 SSE、重启接力、权限撤销、隔离仓库写回、重复导入和浏览器双页面同步。尚需实际 Muse、Grok 和 CLI 订阅账号验证巡检、首次输出、长期稳定性与费用。本轮 Docker Hub 连接超时，Compose 只完成配置校验，镜像构建、客户域名和外网 TLS 尚未验收。此版本适合隔离试用。
