# 六个 Harness 的取舍

[返回评审](overview.md) · [改造清单](../improvements/backlog.md)

Pi、OpenCode、Codex、Hermes Agent 使用本机检出的源码快照，链接固定到对应提交。DeepSeek Harness 使用上游包说明，Claude Code 使用官方产品文档，后两者为可变页面。这里只比较选定机制，没有运行六个项目做性能排名，也不推断闭源内部结构。

## Pi · 在循环里留出上下文处理位置

[Agent Loop](https://github.com/earendil-works/pi/blob/17641b3082a01a55ce03cc9b3096b8aa70a0928a/packages/agent/src/agent-loop.ts#L399-L404) 在转换为模型消息之前允许变换上下文，并传入取消信号。[压缩逻辑](https://github.com/earendil-works/pi/blob/17641b3082a01a55ce03cc9b3096b8aa70a0928a/packages/coding-agent/src/core/compaction/compaction.ts#L433-L478) 有近期保留量和切分点选择。[会话管理](https://github.com/earendil-works/pi/blob/17641b3082a01a55ce03cc9b3096b8aa70a0928a/packages/coding-agent/src/core/session-manager.ts#L1556-L1628) 支持追加记录和切换分支。

PersonalHarness 已把配对逻辑移出循环。下一步可在配对之后放入纯函数，接收窗口与保留约束，返回选中的历史和排除原因。先验证对话组完整性，暂不引入会话树、扩展生命周期或同样的默认 Token 数。对应 PH-07、09。

## DeepSeek Harness（DSH）· 分开处理压力、溢出和手动压缩

[上游 compaction-basic 说明](https://github.com/deepseek-ai/deepseek-harness/blob/master/packages/compaction/compaction-basic/README.md) 区分接近窗口时的主动压缩、确认溢出后的恢复、按需压缩和可选的大工具输出裁剪，并限制连续失败。

PersonalHarness 的 HTTP 层会对 429 退避，其他错误基本只给出状态码。优先让适配器输出可识别的失败类别，先做确定性的工具裁剪。确认输入溢出且新请求确实缩小后才考虑一次重试。普通 400、输出截断、用户取消都不能当作输入超窗。暂不照搬插件装配体系。对应 PH-07、08、11。

## OpenCode · 区分运行协调和请求预算

[RunCoordinator](https://github.com/anomalyco/opencode/blob/415d217bc37d036d50723182dcf48aa2b53aa76a/packages/core/src/session/run-coordinator.ts#L62-L101) 按键管理进程内活跃执行与中断。[请求估算](https://github.com/anomalyco/opencode/blob/415d217bc37d036d50723182dcf48aa2b53aa76a/packages/core/src/session/compaction.ts#L1432-L1445) 计入工具定义，[摘要准备](https://github.com/anomalyco/opencode/blob/415d217bc37d036d50723182dcf48aa2b53aa76a/packages/core/src/session/compaction.ts#L168-L198) 分级缩短输入。

PersonalHarness 每条 CLI 命令可启动新进程，内存互斥不足。借鉴按会话协调的目标，用已有 SQLite 实现准入，避免为此引入常驻服务。预算模型从编码后的整次请求出发，避免只数历史正文。对应 PH-01、07、09。

## Codex · 审批决定和实际执行边界各自验证

[工具编排](https://github.com/openai/codex/blob/607f7efdfbbd2ceb74630589540ce223340c48f0/codex-rs/core/src/tools/orchestrator.rs#L1-L22) 协调审批、沙箱选择及受限执行失败后的处理。[沙箱适配](https://github.com/openai/codex/blob/607f7efdfbbd2ceb74630589540ce223340c48f0/codex-rs/core/src/sandboxing/mod.rs#L23-L61) 区分文件和网络执行上下文。

PersonalHarness 的白名单适用于可信工作区。先补目标版本确认、子进程环境最小化和明确的拒绝原因。命令拒绝后不要自动扩大权限。只有目标场景扩展到不可信仓库时，才评估平台隔离后端或默认禁用命令。对应 PH-03、04、06。

## Claude Code · 让用户看懂上下文和失败

[官方工作机制](https://code.claude.com/docs/en/how-claude-code-works) 说明了上下文占用查询、自动压缩、持久规则及反复压缩无效时的停止行为。早期指令可能在摘要中丢失。

PersonalHarness 可以先给出请求组成和预算缺口。用户必须保留的约束、未决工具调用和审批依据应独立保存，避免依赖自然语言摘要。暂不要求交互式界面，结构化 CLI 输出即可验收。对应 PH-07、11、14。

## Hermes Agent · 将长期资料与当次会话分开

[记忆工具](https://github.com/NousResearch/hermes-agent/blob/c4df02a047d42b328bc49c2165e1048e90a162f0/tools/memory_tool.py#L1-L60) 分开用户资料和代理笔记，设置容量限制，在会话开始时使用快照。

PersonalHarness 已有按工作区隔离的历史。只有明确需要跨会话复用时才增加项目记忆，先做用户主动写入、查看、撤回和来源追踪。暂缓自动提取、全局同步和向量检索，以免把一次性指令当作永久规则。对应 PH-15。
