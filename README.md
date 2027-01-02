# dsh-loop

为 DeepSeek Harness（DSH）提供两个可独立开关的组件：

- **`dsh-loop`**：与 Claude Code 对齐的 `/loop`。支持固定 cron 间隔、由模型自主选下一次延迟的动态循环、默认自主巡检、`.claude/loop.md`，以及 `ScheduleWakeup` 工具和 30 天过期。当前对齐基准：Claude Code `2.1.358` 的 `/loop` 语义、`ScheduleWakeup` 契约和内置提示词（DSH 不存在的效果按实际改写）。
- **`dsh-loop/context`**：会话级上下文长度与每轮重置。对任何会话生效，不限于 loop；在 DSH 插件页可以和 `/loop` 分开开关。

## 功能

- **固定间隔**：`/loop 5m <prompt>`、`/loop <prompt> every 2 hours`。创建本地时区 cron 任务后立刻执行第一次，后续按 cron 触发
- **动态自调节奏**：`/loop <prompt>` 或不带参数。先立刻执行一次；模型认为还要继续时调用 `ScheduleWakeup`，自己选 `60–3600` 秒的延迟并说明原因
- **默认任务**：不带 prompt 时，先读项目 `.claude/loop.md`，再读 `~/.claude/loop.md`（25,000 字节），否则跑内置自主巡检（Claude 的 "Autonomous loop check"）
- **动态提示词**：固定间隔、动态模式、自主默认、`loop.md`、`ScheduleWakeup` 工具描述都按 Claude Code 语义移植；对 DSH 不存在的 telemetry、终端 noop 折叠，以及 reasoning 可见性、缓存 TTL 等差异，模型可见文案已按实际情况改写
- **工具协议**：`ScheduleWakeup({ delaySeconds, reason, prompt, noop, stop })`，没有自定义 `state`，没有 `schedule_id`
- **30 天过期**：固定循环和动态续约任务从创建起 30 天后自动删除；动态续约复用同一条任务，不会重置 30 天
- **DSH 管理扩展**：`/loop` 本身严格按 Claude 解析，不占用 `list`、`stop` 等词；管理放在独立的 `/loops` 命令
- **旧任务迁移**：加载插件时自动把旧版 `[DSH LOOP · SELF-PACED]` 任务改成新的动态提示词和 `ScheduleWakeup` 协议，保留原来的下一次触发时间与延迟

## `/loop` 用法

| 输入 | 行为 |
|---|---|
| `/loop 5m check the deploy` | cron `*/5 * * * *`，确认后立刻跑一次 `check the deploy` |
| `/loop check the deploy every 2 hours` | 尾部 `every` 时间从句，cron `0 */2 * * *` |
| `/loop 30s check` | 秒向上取整到 1 分钟 |
| `/loop 7m check` | 7 不能整除 60，取最近干净步长 6 分钟并告知 |
| `/loop 90m check` | 90m 不能由小时步长表达，取最近 2 小时并告知 |
| `/loop check the deploy` | 动态模式；立刻跑，然后由模型调用 `ScheduleWakeup` 决定下一跳 |
| `/loop` | 动态模式；默认 `loop.md` 或自主巡检 |
| `/loop 15m` | 固定 cron，每 15 分钟；默认 `loop.md` 或自主巡检 |
| `/loop list`、`/loop stop` 等 | 与 Claude 一样会被当作 **prompt**，不会当作管理子命令 |

间隔仅支持首 token 的 `\d+[smhd]`，或结尾 `every <N><unit>` / `every <N> <unit-word>`。不再支持旧的 `1h30m`、开头 `every 2 hours ...` 等 Claude 不支持的写法。最小 1 分钟，最大 30 天。

固定模式的 cron 只允许干净的分钟/小时步长，因此会像 Claude Code 一样把不能整除的间隔取最近可用值，并在结果里给出 `Rounded interval`。固定模式第一轮用 `schedule.run` 立刻投递，且不移动下一次 cron 时间。

## 动态模式与 `ScheduleWakeup`

`/loop <prompt>` 会把 Claude 的 dynamic-mode 提示词通过一次普通 follow-up 立刻送入当前会话。系统不预建任务：只有模型在回合末尾调用 `ScheduleWakeup`，才会创建/更新一条 `after` 一次性任务；模型不调用就自然结束，与 Claude Code 2.1.319+ 一致。

`ScheduleWakeup` 参数与 Claude Code 相同：

```json
{
  "delaySeconds": 1200,
  "reason": "quiet branch; check CI again in 20 minutes",
  "prompt": "/loop check the deploy",
  "noop": true
}
```

- `delaySeconds` 必填，运行时夹到 `[60, 3600]`，返回 `scheduledFor`、`clampedDelaySeconds`、`wasClamped`
- `reason` 必填，简短说明为什么选这个延迟
- `prompt` 必填：具体任务回传原始 `/loop ...`；自主默认/`loop.md` 模式传 `<<autonomous-loop-dynamic>>`
- `noop` 必填：`true` 表示这一跳没有变化，`false` 表示有值得保留的进展
- `stop: true` 会忽略其他字段，只取消动态 wakeup；**不会取消固定 cron 循环**

动态提示词要求模型：有明确后续就调用 `ScheduleWakeup`，空闲时默认 1200–1800 秒，活跃等待可用更短延迟；任务完成/无法推进/用户要求时 `stop: true`。这正是“PR 安静一个晚上”场景下应继续以长间隔巡检、而不是把“本轮没有新 PR”当成完成的行为。是否停止仍由模型决定，工具不强制把动态循环变成永久守护。

### PTC（`run_code`）会话的 `tools` 遮蔽

当会话使用 `ptc` preset 时，模型直接看到的只有 `run_code`，其余工具通过程序里的 `tools` 命名空间调用（如 `await tools.ScheduleWakeup(...)`）。DSH 的 PTC REPL 会保留每个程序的顶层变量并复制到后续程序；如果某个程序顶层声明了同名变量，例如 `const tools = run('git ls-files tools/')`，裸 `tools` 就会被这个字符串/数组遮蔽，后续 `tools.pwsh`、`tools.ScheduleWakeup` 都会报 `is not a function`。这不是工具被卸载：真正的 SDK 命名空间仍在 `globalThis.tools`，裸 `ScheduleWakeup` 也从来不是全局函数。

恢复方法：在一个新的 `run_code` 程序顶层执行 `const tools = globalThis.tools;`，把 `tools` 重新绑定到 SDK 命名空间；或者直接用 `globalThis.tools.ScheduleWakeup(...)`。此后不要再把 `tools` 用作顶层变量名。本插件的动态循环提示词和 `ScheduleWakeup` 工具描述已包含这一提醒。

## 默认提示词与 `loop.md`

未提供 prompt 时，按 Claude Code 顺序查找第一个非空文件：

1. `<会话工作目录>/.claude/loop.md`
2. `~/.claude/loop.md`
3. 内置 `Autonomous loop check`

每个文件最多读取 25,000 字节。`AGENTS.md`/`CLAUDE.md` 不会被当作 loop 默认提示词。

`loop.md` 只在没有命令行 prompt 时使用：

- 固定循环第一次发送当前内容；后续每一跳用 tick 提示要求重新读取当前 `loop.md`，因此编辑下一轮生效
- 动态循环的初始轮发送当前内容；后续每个动态 tick 都要求模型执行前重新读取当前 `loop.md`，循环中途新建或编辑会在下一跳生效
- 命令行显式给了 prompt 时完全忽略 `loop.md`

## DSH 管理扩展 `/loops`

Claude Code 没有 `/loop list/stop` 子命令，所以本插件把它们放在单独的 `/loops`：

```text
/loops list
/loops show <id>
/loops pause <id>
/loops resume <id>
/loops stop <id>
/loops stop all
/loops stop            # 仅当只有一个 active 循环时
/loops help
```

`<id>` 可用列表中的 8 位短 ID，也可用完整 `schedule-...` ID。管理命令删除的是未来调度；已经进入队列或正在执行的那一轮可能继续完成。

## 上下文长度与每轮重置（`dsh-loop/context`）

新建会话行的右端（工作区、预设控件之后）有两个控件：

| 控件 | 行为 |
|---|---|
| **上下文长度** | 默认灰字虚线，表示使用模型提供商配置的窗口。点击弹出十挡位横向滑条（100K … 1M）；选定后变成蓝色标签显示当前值，右侧带 `×` 可取消恢复默认 |
| **每轮重置** | 复选框。勾选后每个新回合开始前，上一回合整段从模型视图移除；模型只看到系统提示和当前消息，**不会收到“被重置”的提示** |

两者相互独立：只选长度、只勾重置、都选、都不选都可以。都选时**回合内**到达预算仍走 DSH 原生摘要压缩（保证本轮任务靠谱完成），**回合之间**则直接清零。

在会话内可以直接查看当前限制：底部统计行在设置了预算或重置时显示 `上限 100K`（或 `上限 模型默认`）胶囊；点击右侧“上下文已用”胶囊打开的面板里会显示“会话限制”板块，列出上下文上限、压缩触发阈值和每轮重置状态。没有保存过限制的默认会话不显示底部胶囊，但面板里仍会显示模型默认值。

设置按会话保存在插件的 storage domain（`dsh_loop`），Host 重启后保留；不写入普通会话消息，只在使用重置时写入一个**内容为空的 developer 替换节点**（`surfaceOp: replace`）。DSH 对空 developer 消息不产生模型输入，因此模型不会知道发生过重置，也就不会被诱导去磁盘上搜索旧会话历史。对话界面仍保留上一轮（人类可见的 append-origin 历史不受替换影响）。

> 旧版本的会话控件曾用 `/context --json` 命令读取设置，因此一些旧会话顶部会留下几条灰色 `context {...}` 命令记录；当前版本只走 HTTP 路由，新会话不会再产生这类记录。

没有保存过设置的会话使用默认态：上下文长度跟随模型窗口，**每轮重置不勾选**。设置按 session id 隔离，切换会话时控件会重新读取当前会话的值。

也可以用命令控制：

```text
 /context                     查看当前设置
/context budget 300K         设置预算（100K … 1M 的十挡位写法，也可写任意正整数 token 数；off 恢复默认）
/context reset on            开启每轮重置（off 关闭）
 /context --json             机器可读输出，供 UI 使用
```

预算的触发点是预算的 90%：判断时使用 DSH token meter 的 `measure(session, header).totalTokens` 对**下一次请求**做完整计价（model switch 时传入即将生效的 header），而不是只看到上一次请求的 provider 样本，因此当前回合新增工具结果后也能及时触发。右侧上下文胶囊显示的是投影占用，正常请求下与这个值接近，但不是同一个字段。到达阈值后调用 DSH 自己的 `compactRegion` 做摘要压缩，比模型窗口的默认阈值更早；压缩区间与 DSH 自动压缩一致：未读的工具结果、其调用消息以及尾部 checkpoint 留在新的摘要之后，不会把当前步骤刚拿到的工具输出概括掉。压缩器从 Agent 实际使用的 preset 组解析（`agentPresets.serviceFor(agent, 'compaction')`），不是从根插件上下文取。它不会缩小模型实际能接受的窗口；单条超大的工具结果仍可能超过预算，由 DSH 的溢出恢复兜底。

## 30 天过期

插件加载时、以及任何 `schedule/changed` 之后（包括本插件之外的 Schedule 面板或其他会话写入）都会重算最近过期时间；到期任务用 `schedule.edit(action: "delete")` 删除。DSH `schedule` 本身没有过期字段，这个生命周期由插件维护；Host 进程需在运行才能执行清理。

循环任务通过标题前缀 `Loop · `（旧版任务通过提示词前缀 `[DSH LOOP · SELF-PACED]`）识别。这个前缀是本插件的保留命名空间：手动创建的调度任务若刻意使用同一前缀，也会被当作循环管理、续期或过期。

## 安装

在 DSH 的 Plugins 页面选择本地目录安装，或由 Host 调用 `plugin_manager`：

```text
git clone https://github.com/zjlian/dsh-loop.git
plugin_manager install_bundle target="<absolute path to dsh-loop>"
```

`dsh-loop` 依赖已启用的 `commands`、`schedule`、`tools` 服务；`dsh-loop/context` 依赖 `commands`、`storageDomain`、`tokenMeter`。预算压缩器通过 Agent 的 preset 组解析（`agentPresets.serviceFor(agent, 'compaction')`）；没有压缩器时重置策略和控件仍然可用，只是预算不会触发压缩。安装或更新后调用 `set_plugin` 重载即可生效。

## 兼容性

`engines.dsh` 声明为 `^0.4.1-alpha.1`（以当前运行版本为下限），不锁定具体发布版本。插件依赖 DSH 0.4.x 的公共 Host 扩展点（`commands`、`schedule`、`tools`、`storageDomain`、`tokenMeter`）、Agent 的 `followup`，以及通过 `agentPresets.serviceFor(agent, 'compaction')` 解析的 preset 压缩器；`webServer` 与 `agentPresets` 按可选服务读取，缺失时控件或预算压缩会降级。不导入 DSH 内部包；如果未来的 DSH 破坏了这些插件 API，再按升级指南适配。

## 与 Claude Code 的边界

这是 DSH 上的可运行移植，不是把 Claude Code 私有运行时打包进来。以下 Claude Code 能力在 DSH 当前没有一一对应工具，因此提示词按 DSH 可用能力做了最小改写：

- **Monitor / TaskList / TaskStop**：事件驱动 monitor 和任务表管理没有接入；动态循环仍通过 `ScheduleWakeup` 的延迟续约。提示词不再要求调用不存在的 Monitor。
- **PushNotification**：停止时只写普通可见结果，不推送通知。
- **Cloud scheduled task (`/schedule`) / AskUserQuestion 云任务引导**：DSH 没有 Anthropic 云 routine；长间隔或“每天”措辞不会弹云任务选择，只会按本地 DSH 调度处理。
- **Skill 工具名**：DSH 的对应工具是小写 `skill`，但提示词保留 Claude 的 “Skill tool” 概念描述。
- **`ScheduleWakeup` 工具描述里的缓存说明**：保留 Claude Code 默认 5 分钟 TTL 的延迟建议，并注明 DSH 路由的缓存策略可能不同；延迟档位仍按 Claude 语义执行。
- **`noop` 的终端折叠**：`noop` 必填且已进入协议，DSH 当前聊天视图没有 Claude Code 的连续 noop tick 折叠渲染；提示词不再声称会折叠，静默巡检的消息仍可能各自可见。
- **`reason` 的遥测与展示**：`reason` 按 Claude 契约做必填校验；DSH 没有对应的遥测或独立展示面，它保留在工具调用记录中（展开工具调用可见），不会单独渲染给用户。工具描述已按此如实说明。
- **固定 cron 的 jitter/精确触发**：由 DSH `schedule` 服务负责，和 Claude Code 的内部调度器不会逐毫秒一致。

除上述 DSH 能力缺口和工具/提示词中已标注的如实改写外，CLI 输入、模式选择、立即执行、续约工具、默认提示词和过期语义均按 Claude Code 对齐。

## 开发与测试

```powershell
git clone https://github.com/zjlian/dsh-loop.git
cd dsh-loop
npm run build   # 重新生成 client.js（改 src/client/*.js 后需要）
npm test
```

测试覆盖 Claude 解析与 cron 取整、`loop.md` 查找与截断及动态工作目录、固定立即执行/tick 提示、首次投递失败或 `schedule.run` 返回 `schedule_execution_pending`/`schedule_not_found` 时保留完整提示词、动态初始提示、PTC 会话的 `tools` 遮蔽提醒、`ScheduleWakeup` 创建/复用/夹取/停止/校验、子代理会话拦截、`/loops` 管理、旧任务迁移、30 天过期和 `schedule/changed` 续期监听，以及上下文组件的预算解析、`/context` 命令、表面区间选择（工具调用配对平衡、保留未读工具结果与尾部 checkpoint、读取 `readEvents` 快照）、`agent/pre-step` 集成（重置多区间、预算压缩器解析与未触发/缺失降级）、模型不可见的空 developer 重置替换（保留系统提示更新）与幂等、旧可见标记的清理、按下一次请求预测成本并带切换后模型 header 触发预算、从 preset 组解析压缩器、owner-only 路由与 JSON content-type、会话删除后的设置清理、storage domain 卸载等待和遗留 domain 自愈。另有测试校验 `client.js` 与客户端片段的新鲜度。

浏览器半边是纯 JS 片段（`src/client/*.js`）由 `scripts/build-client.mjs` 拼成 Module Loader 格式的 `client.js`，不依赖打包器；React 从页面的模块表取得。

### 改了 `client.js` 之后怎么让它生效

启用、停用插件行走的是 DSH 的 Loader 条目协调，**会实时同步到页面**，不需要刷新；本插件关闭再打开后控件能重新出现，修复的是 Host 侧 storage domain 的释放顺序（卸载必须等待 `close()`，否则重新启用会撞上 `already-open` 并一直返回 503）。

但“源代码文件变了之后，自动替换已加载的 Browser 模块”的 `rebuilt` 帧走的是 Web 组合的 pluginEvents 流，桌面版不保证送达。改了 `client.js` 之后：

1. `npm run build` 重新生成 `client.js`
2. **刷新页面**（Ctrl+R / F5），让页面重新拉 boot graph 和新的 bundle
3. 如果刷新后仍是旧模块，再重启 DSH

插件行的关闭和重新打开本身不需要刷新，也不需要重启 DSH。

## License

MIT
