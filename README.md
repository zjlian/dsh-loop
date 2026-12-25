# dsh-loop

为 DeepSeek Harness（DSH）提供类 Claude Code 的 `/loop` 命令：在当前会话里按固定间隔或自调节奏重复执行提示词，并用 `/loop list`、`/loop stop` 管理循环。

## 功能

- 固定间隔：`/loop 5m check the deploy`、`/loop check every 2 hours`
- 自调节奏：`/loop check the deploy`，未完成的可执行工作用 `working` 30–180 秒快速续调；只有外部阻塞或真正空闲才允许更长间隔
- 默认提示词：`/loop`、`/loop 15m` 使用 `loop.md` 或内置维护提示词
- 管理：`/loop list`、`/loop show <id>`、`/loop pause <id>`、`/loop resume <id>`、`/loop stop [id|all]`、`/loop help`
- 基于 DSH 原生 `schedule` 服务持久化任务；固定间隔循环跨 Host 重启保留

## 用法

| 输入 | 行为 |
|---|---|
| `/loop 5m check the deploy` | 每 5 分钟在当前会话执行提示词 |
| `/loop 30s check` | 秒级间隔向上取整到 1 分钟 |
| `/loop 7m check` | 精确按 7 分钟执行（DSH 不强制取整到 cron 步长） |
| `/loop check every 2 hours` | 尾部 `every` 从句 |
| `/loop every 2 hours check` | 开头 `every` 从句 |
| `/loop check the deploy` | 自调节奏：第一次约 1 秒后执行；未完成的可执行工作用 30–180 秒快速续调 |
| `/loop 15m` | 固定 15 分钟，使用默认维护提示词 |
| `/loop` | 自调节奏，使用默认维护提示词 |
| `/loop list` | 列出当前会话的活跃和暂停循环 |
| `/loop show <id>` | 查看循环的完整 ID、状态、模式、下一次时间和提示词 |
| `/loop pause <id>` | 暂停循环但保留任务 |
| `/loop resume <id>` | 恢复已暂停的循环 |
| `/loop stop <id>` | 停止指定循环；`<id>` 可填列表中的 8 位短 ID 或完整 `schedule-...` ID |
| `/loop stop` | 仅当当前会话只有一个活跃循环时停止它 |
| `/loop stop all` | 停止当前会话的所有循环任务 |
| `/loop help` | 显示帮助 |

间隔单位支持 `s`、`m`、`h`、`d`，可写组合如 `1h30m`。最小 1 分钟，最大 30 天。秒数会向上取整到分钟；`m`/`h`/`d` 的整数间隔按精确秒数保存。

## 自调节奏

`/loop <prompt>` 不会固定间隔。它会立即开始第一次迭代，并在调度消息中告诉模型：

- 未完成且还有可执行下一步：不要结束回合，继续干；如果回合必须结束，调用 `loop_wakeup({ schedule_id, state: "working", delay_seconds, reason })`，`delay_seconds` 为 **30–180 秒**（建议 30–60）
- 外部阻塞、当前无法推进：`state: "waiting"`，`delay_seconds` 181–1800 秒，必须在 `reason` 写明具体阻塞（构建、设备、CI、用户回复等）
- 确实没有可执行工作、但还需要继续监控：`state: "idle"`，`delay_seconds` 1801–3600 秒，必须在 `reason` 解释原因
- 循环目标完成或继续无意义：`loop_wakeup({ schedule_id, stop: true })`，不要用长延迟代替结束
- 模型不调用 `loop_wakeup`：本次迭代后循环自动结束

模型在最终回复中说明状态、延迟和原因。`loop_wakeup` 会校验状态与延迟范围，拒绝固定间隔循环、其他会话、缺少状态、非法的等待原因和越界延迟。这样“事情没做完却排 30 分钟/1 小时”的路径会被工具直接挡住。

启动时会自动迁移旧版自调节奏任务：将旧提示词替换为新规则；若旧任务仍在等待且距下次触发超过 30 秒，会缩短为 30 秒后快速继续。

## 默认提示词与 loop.md

未提供提示词时，按以下顺序查找第一个非空的 `loop.md`：

1. `<会话工作目录>/.dsh/loop.md`
2. `<会话工作目录>/.claude/loop.md`
3. `$DSH_HOME/loop.md`
4. `~/.dsh/loop.md`
5. `~/.claude/loop.md`
6. 内置维护提示词

每个文件最多读取 25,000 字节（按 UTF-8 字节截断）。内置维护提示词会继续未完成工作、检查分支/PR 的 CI 与评审、做一次聚焦清理，并在无事可做时简短说明。

注意：当前实现会在**创建循环时**读取 `loop.md`。修改默认提示词后，请重新创建循环以生效。

## 安装

在 DSH 的 Plugins 页面选择本地目录安装，或由 Host 调用 `plugin_manager`：

```text
git clone https://github.com/zjlian/dsh-loop.git
plugin_manager install_bundle target="<absolute path to dsh-loop>"
```

插件需要 DSH `0.3.0-rc.4` 左右的 Host，并依赖已启用的 `commands`、`schedule`、`tools` 服务（当前桌面 profile 默认具备）。安装后新的会话即可在输入框使用 `/loop`。

## 限制与说明

- 固定间隔循环不会像 Claude Code 一样在 30 天后自动过期；它会保留到用户停止或归档/删除会话任务。
- 已结束（`ended`）的动态循环不能恢复；需要重新创建。
- 自调节奏循环依赖模型调用 `loop_wakeup`；模型未调用时按设计结束，不会自动补跑。
- `working` 状态要求延迟不超过 180 秒；长时间延迟必须显式声明 `waiting`（有具体外部阻塞）或 `idle`（无事可干但继续监控），且必须给出原因。
- `/loop stop` 删除的是未来调度；已进入会话队列或正在执行的那一次迭代可能继续完成。
- DSH 的调度任务由 Host 的 `schedule` 服务执行；Host 未运行时不会触发，重启后的补发规则遵循 `schedule` 服务本身。
- `loop.md` 内容在创建循环时快照，不是每次迭代实时读取。
- 斜杠命令本身不会进入模型上下文；固定/自调节奏的调度消息和 `loop_wakeup` 工具调用会进入会话记录。

## 开发与测试

```powershell
cd C:\ws\ebc-camera\repo\dsh-loop-plugin
node --test test/*.test.js
```

测试覆盖命令解析、默认提示词读取、任务创建/列表/暂停/恢复/停止，以及 `loop_wakeup` 的续调与拒绝分支。

## License

MIT
