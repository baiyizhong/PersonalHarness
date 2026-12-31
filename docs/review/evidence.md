# v0.2.5 验证记录

[返回评审](overview.md) · [改造清单](../improvements/backlog.md)

在 macOS、Node.js v24.18.1、提交 `24b2525` 上执行 `pnpm check`，类型检查、smoke 和 69 项测试通过。另在临时目录或内存库中用合成消息和注入的 Provider 执行以下探针，未读写用户会话，未调用付费模型。以下是复现步骤和当次观察，探针没有加入业务或测试代码。未做 Windows 实机、进程强杀、真实网络故障或多机测试。

### E1

**两个连接推进同一会话。** 两次 `createHarness` 指向同一临时 SQLite 文件。A 使用别名发起请求并让 `decide` 返回暂不完成的 Promise。B 用同一会话的 UUID 发起请求并立即完成，随后释放 A。

- B 收到两条用户消息 A、B，尚无 A 的回答。最终历史依次是 A、B、B-answer、A-answer。
- 复现的是单进程双连接交错。跨 CLI 进程的风险来自相同的数据库准入路径，仍需双进程回归。没有观察到 SQLite 文件损坏。
- 对照 [runtime.ts 第 57 行附近](../../packages/core/src/agent/runtime.ts#L57) 和 [runs.ts](../../packages/core/src/storage/runs.ts)。PH-01。

### E2

**审批等待期间的编辑丢失。** 在临时工作区创建内容为 `old` 的文件。让模型提出整文件写入 `proposed`，得到 `waiting_approval` 后用独立文件操作写入 `other edit`，再调用 `approve`。

- 运行返回 `succeeded`，文件最终为 `proposed`。审批参数没有变化，发生变化的是目标文件。
- 验收还需覆盖原本不存在的文件突然出现、原文件被删除、内容未变三种情况。对照 [file.ts](../../packages/core/src/tools/file.ts#L63)。PH-03。

### E3

**纯对话在 Core 恢复入口丢失限制。** 使用 `runtime.run(session, input, { tools: false })`，令 Store 第一次写事件时抛错。此时运行和用户消息已提交。恢复事件方法，读取仍为 `running` 的运行，调用 `continueRun(runId)`，记录 Provider 收到的工具列表长度。

- 观察到 5 个工具。探针没有请求或执行工具。日常 `ph chat` 首次运行有禁用检查，当前 CLI 也没有直接暴露 `continueRun`。
- 说明恢复契约存在缺口，不能据此宣称正常纯对话已执行写入。对照 [runtime.ts](../../packages/core/src/agent/runtime.ts#L70)。PH-04。

### E4

**审批与运行状态分离。** 先生成真实的待审批记录，在批准前将测试实例的 `store.addEvent` 替换为抛错函数。捕获异常，关闭并重开数据库。

| 观察点 | 实际结果 |
|---|---|
| 运行状态 | `waiting_approval` |
| 审批记录 | `approved` |
| 按会话查待审批 | `null` |
| 目标文件 | 未创建 |

这是模拟数据库事件写入失败，未模拟断电。它证明存在部分提交窗口，不能据此推断用户以往的某一次审批需要补执行。对照 [approval.ts](../../packages/core/src/policy/approval.ts#L51) 和 [审批条件更新](../../packages/core/src/storage/approvals.ts#L48)。PH-02。

### E5

**关闭工具结果后用默认设置重开。** 以 `includeToolResults=false` 创建 Store，写入合成工具结果 `testmarker`，检查 JSONL 并关闭。对相同数据库与目录使用默认设置打开、关闭，不追加消息。

- 第一次文件不含标记，第二次出现标记。SQLite 始终保留正文。符合当前[副本设置说明](../sessions-v0.2.5.md)，临时开关无法作为持久隐私承诺。
- [重建条件](../../packages/core/src/storage/transcript.ts#L19) 对整个文件生效，[打开库](../../packages/core/src/storage/store.ts#L24) 会触发已有会话同步。没有证据显示数据被发送给第三方。PH-05。

### E6

**同一会话的请求体增长。** 为每轮插入 1,024 个 ASCII 字符的用户输入和同长度回答。分别在第 1、10、100 轮结束后，用实际 `encodeRequest('test', 0.2, history, [])` 编码完整历史，测量 `Buffer.byteLength(JSON.stringify(body))`。包含系统提示，不含工具定义和下一轮提问。

| 已完成轮数 | 单次序列化请求字节 |
|---:|---:|
| 1 | 2,753 |
| 10 | 21,752 |
| 100 | 211,742 |

这是编码层的体积实验，未计量 Token 或费用。固定每轮长度且每轮都发送完整历史时，单次请求近似线性增长，累计传输量近似二次增长。真实中文、代码、工具定义和缓存计费需另测。[编码器](../../packages/core/src/models/openai-codec.ts#L26) · PH-07。

### E7

**干净副本的开库成本。** 每种规模使用独立数据库，每个会话一条短消息。先生成全部副本，再分别关闭和开启自动 JSONL。用 `performance.now()` 测量连续 7 次 `new Store(...).close()` 的中位数。

| 会话数 | 自动同步关，毫秒 | 自动同步开，毫秒 |
|---:|---:|---:|
| 10 | 0.43 | 0.89 |
| 100 | 1.29 | 6.82 |
| 500 | 0.99 | 17.87 |

只测本机预热后的 Store 构造和关闭，未计 CLI 启动、迁移扫描或模型请求。500 会话的差异可以测到，现有样本不足以给出通用性能阈值或要求立刻引入后台服务。[同步入口](../../packages/core/src/storage/store.ts#L24) · PH-10。
