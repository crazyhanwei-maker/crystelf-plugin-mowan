# 内置 ZCode 运行时——构建与调用说明

> 定版：zai-org/ZCode **v3.14.3**（不追上游；将来升级 = 手动拉新 tag 重新构建）。
> 产物形态：**cjs + node 资产**（esbuild bundle，宿主 Node 直接执行；无 npm install）。
> 硬性要求：**宿主 Node ≥ 22**（上游 esbuild target=node22，运行时模块会预检并给出可区分错误）。**会话库模型/思考档位同步需要 Node ≥ 22.13**（`node:sqlite` 在 22.13 才取消 `--experimental-sqlite`）；22.0–22.12 首轮可用，续接轮次会降级为警告并沿用会话库旧选型。

## 1. 产物目录结构

```
<Path.data>/agent-cli-runtime/zcode/       ← 运行时根（Yunzai 数据目录，优先级更高：不换插件即可更新产物）
resources/zcode-runtime/                   ← 仓库内置副本（随 git 分发，clone 即用；已剔除 zcode.cjs.map 调试映射）
                                            解析优先级：数据目录副本存在则用之，否则回退仓库内置副本
  manifest.json                             ← 版本 + sha256 清单（resolveBundledZcodeCommand 消费）
  runtime/
    zcode.cjs                               ← CLI bundle（入口；zcode.cjs.map 调试映射默认不打包）
    provider/zcode-builtin.json             ← 供应商配置基线（-p 必需）
    THIRD-PARTY-NOTICES.md
  tools/
    rg.exe / rg                             ← pinned ripgrep 14.1.1（可选，仅搜索类工具用）
```

三个文件（zcode.cjs / manifest.json / provider/zcode-builtin.json）任一缺失，`resolveBundledZcodeCommand` 返回 `null`，工作台据此引导构建。

## 2. 构建

```bash
# 宿主需 Node ≥ 22 + pnpm（npm i -g pnpm）+ git + 网络（clone 与依赖安装）
node scripts/build-zcode-runtime.mjs                       # 全流程：clone v3.14.3 → pnpm build → 收集 → manifest
node scripts/build-zcode-runtime.mjs --skip-install        # 复用已装好的依赖
node scripts/build-zcode-runtime.mjs --skip-clone --upstream <已有源码目录> --out <目标目录>
node scripts/build-zcode-runtime.mjs --dist <已构建的 dist> --out <目标目录>   # 跳过构建只收集
```

常用参数：`--tag v3.14.3`（默认）、`--skip-rg`（不下载 ripgrep）、`ZCODE_UPSTREAM_URL` 环境变量换镜像。

构建缓存默认在 `<Path.data>/data/agent-cli-runtime/zcode-build/`，可整目录删除。
Windows 与 Linux 各自在目标平台跑一遍（rg 二进制与 manifest.platform 按平台分开）。

### 198 服务器（Linux）注意

- 构建机与目标机同为 Linux x64 即可直接使用产物；rg 用 musl 静态版，无 glibc 版本问题。
- 上游默认构建目标不含交叉产物需求，无需处理 bfs/ugrep（缺失只降级搜索类工具）。

## 3. 运行时如何调用 ZCode（供理解，无需手工操作）

ZCode 任务有两种执行模式（Agent 设置 →「ZCode 运行时」）：

- **app-server 会话（默认）**：`zcode app-server` 常驻进程 + `session/create|resume|subscribe|send|events|stop`，支持实时工具审批、AskUserQuestion、轮次中停止与完整事件订阅。`session/event` 推送负责低延迟，`session/events` 补拉负责兜底与丢行恢复；推送和补拉按 seq 去重，补拉水位只随补拉结果前进。app-server 协议没有轮次中 steer 方法（运行中 `session/send` 会被上游拒绝），工作台把运行中发送的补充要求持久化排队，本轮成功结束后自动作为下一轮执行；停止会立即中止当前轮并取消子命令。
- **原生目标 / 压缩 / 分叉**：`/goal`、`/compact`、`/fork` 优先走 app-server 的 `session/goal`、`session/compact`、`session/fork`，复用权限、问答、事件和停止链路；方法不支持时回退 CLI。`/rewind` 仍走 CLI，因为 app-server 没有 rewind 方法。
- **事件与标题留档**：每个助手消息保存本轮事件快照，下一轮开始后历史执行记录仍可查看；`session.titleUpdated` 会同步到任务标题，用户手动改过的标题不会被覆盖。ZCode 附件仅支持 PNG/JPEG/WEBP/GIF 图片（单文件 ≤5MB、合计 ≤5MB），图片优先走 app-server 原生 `session/send.attachments`；其他文件类型在创建任务/追加跟进时直接拒绝，避免静默丢弃。
- **CLI 兼容模式**：每次任务启动一次性 `-p` 子进程，行为与旧版一致；`/rewind` 仍走此模式，`/goal`、`/fork` 优先 app-server、方法不支持时回退 CLI。

CLI 模式命令形态：

```
node zcode.cjs -p "<prompt>" --mode plan|edit|yolo --output-format stream-json --cwd <工作区>
     [--disallowedTools ...] [--resume <sessionId>]
```

- 续接轮次追加 `--resume <zcodeSessionId>`，并复用父任务的状态目录（否则上游会话库找不到上下文，报 Session not found）；首回合写下的 zcodeTaskId/zcodeSessionId 在续接成功/失败时均不被覆盖。
- 权限映射（headless 下 CLI 的 `--mode build` 的 ask 无应答面会被全拒，故不用 build 字面值）：

| 规格 permissionMode | CLI 参数 | app-server 模式 | 效果 |
|---|---|---|---|
| `plan`（默认） | `--mode plan --disallowedTools AskUserQuestion WebSearch Agent Task [WebFetch]` | `mode=plan` + 相同 deny 列表 | 只读分析；联网由 allowNetwork 控制 |
| `build` | `--mode edit --disallowedTools AskUserQuestion Bash WebFetch WebSearch` | `mode=edit` + 禁网络；受控终端开启时不硬禁 Bash，改为权限审批 | 可写工作区文件；终端逐次批准 |
| `full`（显式开启） | `--mode yolo --disallowedTools AskUserQuestion` | `mode=yolo` | 完全访问，仅主人 + 二次确认 |

- CLI 模式三个档统一禁 `AskUserQuestion`：headless 没有 permission client，一调用即报 “No permission client configured”；禁用后 Agent 改用文字向用户提问。app-server 模式保留该工具，通过 `interaction/requestUserInput` 回到工作台问答卡。
- app-server 模式在 `build` 档对 Bash 发 `interaction/requestPermission`：工作台展示命令、风险等级与「拒绝 / 允许一次 / 本任务始终允许」；拒绝后工具不会执行，允许后继续本轮回合。权限选项按 `optionId/kind` 精确匹配，未知选项默认拒绝；120 秒未处理会自动拒绝并解除任务等待，避免整轮卡在审批上。
- 「本任务始终允许」写入当前任务的状态库（ZCode app-server 每个任务独立 SQLite）；不会自动扩散到同工作区的其他新任务。
- app-server 不可用（`Method not found`）时自动回退到 CLI 兼容模式，并在任务事件里记录回退原因。
- 运行中发送的补充要求会持久化排队，本轮成功后自动作为下一轮执行；排队项可在工作台编辑、删除或使用上移／下移按钮调序，只有未发送项允许修改。失败、超时、取消或控制台重启中断时，未发送的排队消息会明确标记为 error/canceled，不会静默丢失。
- `session/events` 瞬时失败会短重试（200/600/1200ms）；最终 `session/read` 只回填本轮已出现过的 toolCallId，避免历史轮次工具污染当前消息。`turn.completed` 缺 usage 时用 `tokenCount`/`cacheStats` 兜底。

- 沙箱 env（会话状态按任务隔离）：`ZCODE_DATA_BASE_DIR` 指向共享的 `zcode-state/shared`，用于承载 ZCode 的 `credentials.json`（MCP OAuth / 登录凭证）及上游公共缓存；`ZCODE_STORAGE_DIR` / `ZCODE_SESSION_DB_PATH` / `ZCODE_LOG_DIR` / `HOME` / `USERPROFILE` 全部指向任务目录；`ZCODE_BUILTIN_PROVIDER_CONFIG_FILE` + `ZCODE_PERSONAL_PROVIDER_CONFIG_FILE` 成对指向产物基线与每任务配置。需要会话续接的任务成功后保留状态目录（keepStateOnSuccess），供 app-server `session/resume` 或 CLI `--resume` 复用。
- 能力配置（控制台可选）：`zcodeInstructions` 写入运行时 `HOME/.zcode/AGENTS.md`（不碰真实用户 HOME）；`zcodeMcpServers` 通过 app-server `session/create` 的 `mcpServers` 参数注入，CLI 模式生成工作区 `.mcp.json`，由本次任务登记为创建者并记录创建时内容哈希；同一工作区仍有其他活动会话时保留，最后一个工作区会话结束时只有内容仍等于运行时创建内容才删除。运行期间用户/写档 Agent 写入真实内容（哈希变化）时保留文件并注销登记。文件被外部删除后由后来的会话重建时，注册表只在新文件内容确实等于重建签名时接管登记（同一 workspace+kind 保持一条记录、最后一个会话统一清理），避免拿旧哈希比对失败导致新文件永久残留。工作区已有 `.mcp.json` 时不覆盖、不登记也不删除。
- 并发池：CLI `activeZcodeTasks` 与 app-server `activeAppServerTasks` 上限均由工作台配置 `zcodeMaxConcurrent`（1-3，默认 1）控制，满员新任务抛 `AGENT_ZCODE_TASK_BUSY`。工作台调度器另有总闸门，按同一上限限制「CLI + app-server」合计运行中的 ZCode 任务，避免两套运行时各自放行导致超限。app-server 槽同时按 `stateRoot` 互斥：同一 taskId（续接/分叉/CLI 回退）即使 `zcodeMaxConcurrent >= 2` 也返回 BUSY，避免两个进程同时打开同一 sqlite；不同 `stateRoot` 仍可按上限并发。尚未确认退出的 closing 槽继续占用自己的 `stateRoot` 并计入上限，但当它占满名额时会按需从计数中淘汰最老的 closing 槽（状态目录互斥仍保留），不会让一个始终关不掉的旧进程永久阻断所有其他状态目录。
- API key：不进环境变量、不进日志。每任务生成 `provider_config.json`（写明灵晶 baseApi/apiKey/model），进程确认退出后删除；app-server 关闭未确认退出的任务会保留现场并后台有限重试，重试成功或进程确认退出后才删除，绝不在进程仍可能使用时删掉明文配置。CLI 构建阶段（写入 provider_config/AGENTS.md/owner/工作区阻断文件）任一环节失败时会兜底清理本次创建且未被改写的文件（仅当该 `stateRoot`/工作区没有其他活动会话共享），构建失败不会留下明文配置。进程崩溃残留会在下次工作台启动时同步清扫。失败任务保留会话库/日志供排查；每轮附件是临时文件，任务收尾即删，不随失败状态保留；成功任务按 `keepStateOnSuccess` 保留会话库。
- 工作区预置空 `.env` 阻断上游 CLI 向上查找。只有由本进程创建时才登记为清理对象并记录创建时内容哈希；同一工作区还有其他活动会话（分叉兄弟/CLI 回退/池查询/能力探测）时保留，最后一个工作区会话结束时只有内容仍等于运行时创建内容才删除。运行期间被用户/写档 Agent 改写的 `.env` 会保留并注销登记，避免删除真实配置；文件被删除后由后来会话重建时会更新登记签名（仅在磁盘内容匹配时）。工作区原有 `.env` 不覆盖也不删除。
- 超时/中止：app-server 发 `session/stop` 并关闭连接；CLI 在 Windows 用 `taskkill /T /F`，Linux 用进程组 `SIGKILL`。上游文件写入原子化、SQLite WAL，强杀不留半写文件。app-server 关闭未确认退出时，任务会保留临时配置/状态并做后台有限重试；重试成功、重试耗尽后进程自行退出、或工作台 shutdown flush 检测到进程已退出，都会执行有界且幂等的 finalize 清理（删除 personal provider 配置与 owner；`.env` 按工作区会话注册表留给最后一个会话清理）。重试耗尽且进程仍存活时保留 BUSY 和状态目录，提示手动结束旧进程或重启服务；宿主退出钩子会终止所有活动 app-server 连接（含池内、一次性查询会话连接）、CLI 任务与能力探测子进程（POSIX 进程组 / Windows 进程树）。组长已退出但同组 MCP/工具子进程仍可能存活时：POSIX 只在组长退出后 10 秒窗口内补发进程组 `SIGKILL`（超出窗口后 PID/进程组 ID 可能已被复用，宁可漏杀也不误杀）；Windows 在组长退出后不再按 PID 执行 `taskkill`（同样为避免 PID 复用误杀）。这两条属于已知残留风险。旧轮次的关闭记录会校验轮次归属，迟到的 finalize 不会删除新轮次的临时配置；但进程确认退出时会通知任务层解除 `appServerCloseFailed`（工作台在存在 running/pending/compacting 兄弟任务时忽略该回调，不会误清新轮次）。归属不符且确认该 `stateRoot` 已无其他活动会话时，关闭记录仍会安全回收旧轮次自己的 provider_config/owner（进程已确认退出），避免明文配置永久残留；仍有其他会话时保留。`lib/webConsole/orphanReaper.js` 启动时还会回收 PPID=1、存活超过 60 秒且命令行命中 opencode-ai / 默认 ZCode 运行时目录的孤儿进程（starttime 复查防止 PID 复用误杀，非任务命令行不动）；自定义 `runtimeRoot` 或命令行不匹配的进程不在其覆盖范围，依赖宿主退出钩子与组长存活期间的进程树终止。
- 共享状态目录清理：分叉兄弟任务、CLI 回退、待关闭 app-server 和池查询进程可能共用同一 `stateRoot` 或工作区。运行时维护 `stateRoot` 活动会话注册表（app-server active + pending close + CLI + 能力探测；池查询进程登记自己的池状态根与工作区），finalize 删除 personal provider 配置/owner 前先确认没有其他活动会话；工作区 `.env`/`.mcp.json` 按 workspace + kind 登记创建者和创建时内容哈希，创建者先结束不会误删，文件被删除后由后来会话重建时更新登记签名（仅在磁盘内容匹配时），最后一个工作区会话结束时逐文件比对内容：仍等于运行时创建内容才删除，被改写/不可读时保留并注销登记，工作区原有文件永不登记/删除。能力探测登记为短生命周期只读工作区会话，只登记探测自己的临时状态根并在 `finally` 立即注销，因此不会让任务的 `provider_config` 因“仍有活动会话”永久保留。注册表键使用 `realpath`（存在时，含最近已存在祖先）+ Windows 小写归一，符号链接/大小写差异不会绕过共享判断与状态目录互斥。已知限制：池查询以只读方式打开任务会话库时，只登记工作区而不登记任务的 `stateRoot`（否则任务清理会永久跳过明文配置删除），因此任务状态目录的删除与该只读查询之间没有强互斥；运行状态查询应避免与任务收尾/删除同时进行。

### 3.1 会话目标 / 检查点 / 分叉 / 中途切换

Agent 工作台的 ZCode 会话支持上游的会话级能力，控制台侧统一走「会话控制」弹窗（头部「会话控制」按钮或 `/goal`、`/rewind` 斜杠命令）：

- **会话目标**：`/goal replace <目标>` 设置/替换，`/goal pause|resume|clear` 管理状态。设置目标会触发上游 `continueTargetAfterChange` 自动继续执行；只读档上游只记录目标、不自动执行。上游 headless 的 `/goal` 走命令中心，只输出整段 `{sessionId,response}` JSON，运行时会整段解析兜底；普通轮次里的 `session.updated`（payload.action + target）仍会透传成 `goal` 事件。命令中心响应没有目标摘要时（写档下直接继续执行），控制台按已提交的动作兜底写入状态。
- **检查点**：上游每次文件写入成功后发 `checkpoint.created`，控制台收集完整 `checkpointId`、文件数与创建时间（每任务最多 50 条）。`/rewind latest|<id>` 恢复工作区文件；`/fork latest|<id>` 从检查点创建新会话。
- **分叉**：上游 `/fork` 在事件里返回 `forkedSessionId`（当前进程仍停在父会话），运行时单独回传；控制台用该 ID 新建任务记录，与父任务共享同一 ZCode 状态目录（sqlite 会话库），标题追加「（分叉）」。同一状态目录的父子任务在调度器里互斥，app-server 运行时层也会按 `stateRoot` 拒绝并发（即使 `zcodeMaxConcurrent >= 2`）；分叉结束的 finalize 通过活动会话注册表判断 owner/明文配置是否仍有兄弟会话在用，不会误删父会话文件。
- **中途切换模式/模型/思考强度**：ZCode 的 `--mode` 与模型配置是每次调用参数，控制台在任务记录上更新 `mode/model/modelProviderId/variant`，从下一轮消息开始生效；运行中的轮次不允许切换，避免收尾判定与记录不一致。切换到写入档仍需一次写入风险确认。
- **思考强度真实映射**（不再折叠成 enabled/disabled）：`openai-responses` 写 `reasoning.effort`；OpenAI 兼容 chat/completions（含 grok）写 `reasoning_effort`；Anthropic 写 `thinking.budget_tokens`（按模型最大输出封顶）；`enabled`/默认不注入参数，`disabled` 显式写 `none`/`disabled`。是否支持某个档位由 API 决定，运行时不伪造。
- **会话库选型同步**：上游 `--resume` 会优先恢复会话库里的 `runtime/model_selection`。运行时在每次续接前把任务当前选型写回 `session_entry`（`${sessionId}:runtime-model-selection`），否则切换模型/思考档位只会改 provider 配置，实际仍沿用旧档位。同步是尽力而为：宿主 Node 低于 22.13、`node:sqlite` 不可用或会话库被占用时，本轮任务继续执行，但会发出「未能同步会话模型/思考档位」警告并沿用旧选型。
- 所有维护命令复用普通任务的队列、并发、SSE 事件、取消与审计链路；维护命令不做「空响应/只读写入违规」判定，也不为回退/分叉创建 Git 快照。
- **错误透出**：`turn.failed` 取 cause 链最深层的 message（外层通常只有 “Turn execution failed”）；运行时再读本轮 ZCode 日志，补上真实 `HTTP 状态 / 模型 / 供应商 / request id`，并丢弃 APICallError 堆栈与请求体。`turn.failed` 即使伴随 result 行、进程退出码 0，也按失败收口。

### 3.2 MCP 服务器与动态工作流

- **MCP 结构化编辑**：Agent 设置里的「MCP 服务器」提供列表式增删改（stdio 的 command/args/env，sse/http 的 url/headers），并保留「高级 JSON」编辑。最终仍序列化为原来的 `zcodeMcpServers` JSON，CLI 模式写入工作区 `.mcp.json`；由本任务创建时登记创建者与内容哈希，最后一个工作区会话结束时仅当内容未被改写才清理。工作区已有 `.mcp.json` 时不覆盖也不删除。
- **MCP 真实握手与生命周期**：运行状态页的「检查」和「刷新 MCP」通过 app-server `mcp/list`（connect 模式）启动服务器，完成 `initialize` / `tools/list`，返回真实状态、工具数、失败类型与 OAuth 授权链接，不再只看命令是否存在或 URL 是否可达。MCP 刷新已从整体运行状态查询中拆出，慢连接或 OAuth 不会阻塞工作流/会话结果。运行状态页提供「刷新 MCP / 重连 / 断开」：重连先关闭检查进程再以 connect 模式重建全部 MCP 连接；断开只释放检查进程，不影响已提交任务。点击 OAuth 授权链接后每 5 秒轮询状态（最长 3 分钟），连接成功后自动刷新。
- **MCP OAuth 凭证共享**：状态检查进程与任务 app-server 都把 `ZCODE_DATA_BASE_DIR` 指向 `zcode-state/shared`，ZCode 的 `credentials.json`（MCP OAuth、登录凭证）只存一份；在运行状态页完成的授权可被后续任务直接复用。会话库、日志、附件和 personal provider 配置仍按任务目录隔离。
- **权限规则管理**：运行状态页读取当前任务状态库里的项目权限规则（allow/deny/ask），展示工具名与规则内容，可逐条撤销。新库读 `local_setting` 的 `permission/ruleset`，旧库回退 `permission` 表；撤销需要二次确认，且只允许在任务空闲时操作（执行中/压缩中返回 409），撤销后对应工具会重新请求审批。规则属于当前任务状态库，新任务不继承。
- **压缩并发保护**：手动/自动压缩都计入 ZCode 活跃执行数；手动压缩前若其他 ZCode 任务已占满 `zcodeMaxConcurrent`，或存在共享同一 `zcodeTaskId`（SQLite 状态目录）的活跃任务，直接返回并发/状态目录占用错误，不再绕过调度器。
- **动态工作流**：设置项 `zcodeEnableWorkflow` 显式开启后，CLI 子进程追加 `--enable-workflow`，app-server 会话传 `dynamicWorkflowEnabled=true`。输入区 `+ → 动态工作流` 插入 `/workflow `，`runTask` 对 ZCode 会话放行 `/workflow`、`/init` 这类核心内置提示词命令，不再被控制台斜杠分发层拦截。
- 运行时把 `workflow.run.progress` 事件转成 `workflow` 事件；控制台按 runId 归并状态、节点进度与最近日志（最多 5 个 run、每个 30 条事件），在对话顶部展示工作流卡片。任务取消会杀掉进程树，未收到 `run-settled` 的运行会收口为 canceled/error。
- **运行状态与工作流管理**：`lib/webConsole/zcodeAppServer.js` 使用短生命周期进程池运行 `zcode app-server`（同一 workspace/会话库 45 秒内复用，空闲回收，最多 4 个），查询 `workflows/list`、`workflows/runs`、`session/subagents`、`session/list` 与 `mcp/list`。池查询进程会以只读会话登记到运行时注册表，任务收尾不会删除它仍在使用的 `.env`/`.mcp.json`，池条目关闭时注销。运行状态页展示已保存工作流、无效定义、最近运行历史、产物、子 Agent、持久化会话元数据、Todo、最近消息与 MCP 实时状态。工作流支持读取详情（脚本）、按名称查看运行记录、删除与全局→项目移动；删除/移动需二次确认。恢复/取消运行仍受上游无头模式限制，入口会把 `/dwf resume|cancel <runId>` 填入输入框。
- **工具与事件展示**：ZCode 的 `tool.updated`、`file_edit`、`command_exec`、`permission_request` 会累积成实时工具卡片，展示工具名、目标、输入、输出、耗时和成功/失败状态；任务完成后同一批工具卡进入最终助手消息，并写入「调用工具 / 工具完成」事件记录。工具输入/输出会把嵌套 JSON 还原并缩进，显示行数与字符数，支持复制、下载与大输出展开；超大输出默认只渲染预览，复制/下载仍读取完整缓存内容。执行记录由后端写入 `kind` 字段，支持按级别筛选、关键词搜索、类型标签与逐条复制（移动端保留复制按钮）。
- **检查点 / Diff**：运行状态页汇总当前会话检查点，可直接回退或分叉（走原生检查点接口）；分叉优先使用 app-server `session/fork`（续接父会话后直接返回 forkedSessionId，免 CLI 维护命令），方法不支持时回退 CLI。app-server 没有原生 Diff API，Diff 视图用任务 Git 差异展示，并明确区分「检查点元数据」与「Git 工作区差异」。
- **大工具输出**：超过 2 万字符的输入/输出只渲染预览，点击「展开全部」按需加载完整文本；支持「原始 / 格式化」切换，避免嵌套 JSON 与超长日志撑爆 DOM。
- **兼容降级**：app-server 返回 `Method not found`（-32601）时，对应模块标记为不支持并只隐藏该模块，不再让整页运行状态失败；会话详情可回退到 SQLite 只读查询，任务执行会自动回退到 CLI 兼容模式。
- **供应商预设同步**：模型管理的「同步运行时预设」优先请求 `zai-org/ZCode` main 分支的 `config/provider/zcode-builtin.json`（8 秒超时，走控制台 HTTP 代理），失败回退到内置运行时产物；只补齐缺失模型，合并 models.dev 的上下文/视觉元数据，保留现有模型、顺序与自定义参数。

### 3.3 技能/自定义命令、会话库刷新与压缩附加指令

- **技能与自定义命令**：控制台通过 `zcode skills list --json` / `zcode commands list --json` 探测工作区可见能力（独立临时 HOME，不读宿主 `~/.zcode`），结果按目录缓存 30 秒。探测进程在运行期间登记为短生命周期只读工作区会话（只登记探测自己的临时状态根，结束立即注销），最后一个任务收尾不会删除探测仍在使用的 `.env`/`.mcp.json`。技能插入 `/skill <name> `；自定义命令插入 `/<name> ` 并在下一次提交时放行给 ZCode 的 customCommandPromptResolver。`disableNonInteractive` 的命令在面板中标记为不可用。
- **会话库刷新**：`POST /api/agent-workbench/tasks/:id/zcode-state` 只读会话库，补齐 `session_target` 目标（含 Token 预算/用量/耗时）、`runtime/workspace_checkpoint` 检查点、`turn_usage` 累计 Token/轮次/工具次数。刷新只更新 `zcodeStateRefreshedAt`，不影响任务 `updatedAt` 与列表排序；目标表读取失败（锁冲突/损坏）时保留事件流里的已有目标，不误清空。旧 `GET` 客户端兼容但只读不落库。切换选中会话时自动刷新一次（60 秒节流），会话控制弹窗也有手动「刷新」按钮。会话库不存在/被清理时返回 `refreshed:false`，不影响任务。
- **压缩附加指令**：手动 `/compact [要求]` 会拼成 `/compact <instructions>` 交给上游；自动压缩仍使用默认 `/compact`。
- **AI 用量日志**：ZCode 每轮按 `result.usage` 直接写入 `scene=agent_task:zcode`（单轮值，不做累计差分），成功、失败、超时、取消都记；`completion` 含 reasoning，`total` 按 prompt+completion 计算，避免日志里 completion 大于 total。失败/取消轮 result 没有 usage 时回读会话库最新 `turn_usage` 兜底，`total=0` 自动跳过。OpenCode 按会话累计增量写入 `scene=agent_task:opencode`，失败/取消会尽力回读一次会话用量。已上报基线 `usageReported` 随任务落盘，控制台重启后续聊同一 OpenCode 会话不会重复记账。

### 3.4 Agent 工作台会话存储

- 活动/归档元数据仍分别保存在 `agent-workbench-sessions.json` / `agent-workbench-archived.json`，但主文件不再内嵌 `messages`。
- 消息按任务分片到 `agent-workbench-messages/<taskId>.json`；列表只读元数据，打开详情/导出/搜索时按需加载，启动时不再解析全部历史消息。
- 旧版单文件里的内嵌消息会在启动后自动迁移到分片；删除/淘汰任务时同步删除分片。

## 4. 隔离测试

```bash
node --experimental-vm-modules scripts/check-zcode-runtime.mjs
```

42 项检查：配置生成（协议映射/错误码/自定义供应商/manual 白名单）、沙箱 env（含共享凭证目录隔离边界）、产物定位、假 CLI 全管道（成功事件序列、plan/build 档参数与 AskUserQuestion 禁用、相对路径解析、turn.failed、深层 cause 错误透出、非零退出、.env 保护）、能力配置（AGENTS.md 注入、.mcp.json 不覆盖原则、contextWindow 回传）、续接（--resume 注入与父状态目录复用、选型同步失败降级）、思考强度真实映射（Responses / chat-completions / Anthropic / 自定义档位）、会话控制事件（goal / checkpoint / rewind / forked / 命令中心整段 JSON）、动态工作流（--enable-workflow / workflow.run.progress）、能力探测（skills / commands JSON 解析、单个子命令失败返回部分结果）、并发池（上限 1 拒绝、可配 2 并存、中止、超时强杀）、宿主退出同步终止 CLI 任务进程树、状态目录清理（orphans/all 两种模式）、崩溃残留 provider_config 启动清扫。不读写真实配置。也可经 `npm run check:zcode` 运行。构建阶段失败兜底清理、工作区块签名重建、归属不符时的安全回收与能力探测会话登记等场景由 `lib/webConsole/zcodeAppServerSession.test.mjs` 覆盖（`npm run check:unit` 会执行）。

### 真实冒烟（需要测试 key 与真实产物）

```bash
# 1. 完成构建；2. 在临时工作区跑一次 plan 任务与一次 build 任务（经 Agent 工作台发起）。
# 验收点：事件流可见、文件真实变更、webConsoleAuditLog 有记录、超时可杀、OpenCode 路径回归正常。
```

## 5. 故障排查

| 现象 | 原因与处理 |
|---|---|
| `Select a model before continuing` | personal 配置 decode 失败被静默降级（schemaVersion/providerModelRules/manual 规则必填字段）——运行时模块已按完整形状生成；若手工改过配置文件，用上游 `decodeProviderConfigFile` 校验 |
| json 模式看不到真实失败原因 | 上游 json 模式不打印 Cause，加 `--verbose` 或改用 stream-json 看事件载荷 |
| `AGENT_ZCODE_RUNTIME_MISSING` | 产物未构建或不完整 → 重跑构建脚本；检查 `manifest.json` 是否存在 |
| `AGENT_ZCODE_NODE_UNSUPPORTED` | 宿主 Node < 22 → 升级 Yunzai 宿主 Node |
| 续接轮次提示「未能同步会话模型/思考档位」 | 宿主 Node < 22.13（`node:sqlite` 仍需 `--experimental-sqlite`）或会话库被锁/损坏；任务会继续，但本轮沿用旧选型 → 升级 Node 到 22.13+，或等当前轮结束再切换 |
| `AGENT_ZCODE_TASK_BUSY` | 并发池已满（上限 `zcodeMaxConcurrent` 1-3，默认 1）或同一 `stateRoot`（相同 `zcodeTaskId`）已有运行/关闭中的任务 → 等待旧任务结束；若旧进程始终不退出，确认后手动结束该 PID 再重试 |
| `WEB_CONSOLE_INSTANCE_LOCKED` 且提示 PID 仍存活 | 锁心跳陈旧但同主机 PID 仍存活（常见于容器/PID 复用）。锁记录里的 `/proc` starttime 不一致时会自动按 PID 复用回收；仍无法回收时，确认没有进程使用该目录后手动清理 `web-console.lock` 与 `web-console.lock.reclaim` |
| 启动报 rg 相关错误 | 不应发生（rg 缺失只降级搜索）；确认 `tools/rg` 存在或 PATH 有 rg |
| 模型请求 401/404 | 检查灵晶 baseApi/apiKey；anthropic 协议地址由运行时自动补 `/v1`，openai 地址保持原样 |
| 任务失败后 zcode-state/tasks 残留 | 设计如此（保留状态目录/会话库/日志供排查）；明文 `provider_config.json` 会在进程确认退出后删除，未被清理的残留由下次启动清扫 |
| 登录后回跳中文页面报 `ERR_INVALID_CHAR` | `Location` 头只接受 latin-1。登录回跳统一经 `normalizeWebConsoleRedirectPath` 校验后用 `encodeURI` 编码（保留 `/ ? &` 等分隔符与已有 `%xx`），不接受未编码的非 ASCII/控制字符 |

## 6. 上游升级流程（将来手动）

1. `node scripts/build-zcode-runtime.mjs --tag v<新版本>`（新 tag 重新 clone 构建，旧产物目录被覆盖）。
2. 重跑隔离测试 + 真实冒烟；重点核对 provider_config schema（schemaVersion）与权限档语义是否变化。
3. Apache-2.0：本集成零源码 patch，manifest 记录 commit 即满足合规。
