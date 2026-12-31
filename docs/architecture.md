# PersonalHarness v0.2.5 架构

[v0.2.5 技术评审](review/overview.md) 记录当前行为、复现证据和建议改造。下文描述已有实现。

## 调用关系

```text
ph → CLI → createHarness → HarnessRuntime
                           ├─ run / approve → drive → agentLoop
                           │                          ├─ Provider.decide
                           │                          └─ dispatchBatch → Policy / Tool.execute
                           ├─ openApproval / resolveApproval
                           └─ runJournal → Store → SQLite
```

- [CLI](../packages/cli/src/main.ts) 解析参数、读取环境、输出 JSON 并关闭连接。
- [Core](../packages/core/src/index.ts) 的公共入口是 `@personal-harness/core`。调用方通过 `createHarness` 指定数据库和工作区，并在使用后调用 `close()`。
- 工作区包为私有包，当前采用 pnpm 本地符号链接和 Node 的原生类型擦除。发布 npm 包或单文件分发需要另行生成 JavaScript 产物。

## 源码导航

从 [CLI 入口](../packages/cli/src/main.ts) 进入 [createHarness](../packages/core/src/index.ts)，沿着 `HarnessRuntime.run → drive → agentLoop` 阅读一次模型决策。遇到工具调用时转到 `dispatchBatch`，遇到审批时从 `HarnessRuntime.approve` 继续。

```text
packages/
├── cli/src/
│   ├── data.ts                   路径选择与迁移入口
│   ├── projects.ts               项目标识、元数据、目录迁移
│   ├── archive.ts                JSONL 导入与会话导出
│   ├── approval.ts               会话名查找、摘要与终端确认
│   └── main.ts
└── core/src/
    ├── index.ts                  软件包公开入口与对象装配
    ├── agent/                    运行生命周期、循环、工具调度、消息配对
    │   ├── runtime.ts
    │   ├── loop.ts
    │   ├── executor.ts
    │   ├── messages.ts
    │   ├── pending.ts            检查待审批项与清理过期批次
    │   ├── journal.ts
    │   ├── events.ts
    │   └── types.ts
    ├── config/                   参数合并与服务选择
    │   ├── settings.ts
    │   └── loader.ts
    ├── models/
    │   ├── provider.ts           模型决策与用量契约
    │   ├── openai.ts             OpenAI 兼容适配器
    │   ├── openai-codec.ts       请求编码和响应解析
    │   ├── http.ts               HTTP 请求与超时
    │   └── retry.ts              限流重试策略
    ├── prompts/system.ts         普通决策和预算收尾的系统提示词
    ├── policy/                   权限判断与审批状态
    │   ├── types.ts
    │   ├── engine.ts
    │   └── approval.ts
    ├── tools/                    工具注册、参数校验和内置实现
    │   ├── types.ts
    │   ├── registry.ts
    │   ├── validation.ts
    │   ├── file.ts
    │   ├── calculator.ts
    │   └── command.ts
    ├── storage/
    │   ├── store.ts              公开接口与连接生命周期
    │   ├── snapshot.ts           SQLite 快照校验与发布
    │   ├── database.ts           SQLite 初始化及兼容迁移
    │   ├── sessions.ts           会话列表与更新时间
    │   ├── runs.ts               运行状态与待审批进度
    │   ├── messages.ts           消息写入与历史查询
    │   ├── events.ts             事件写入与读取
    │   └── approvals.ts          待审批查询与条件更新
    ├── shared.ts                 时间与错误格式化
    └── ids.ts                    ID 生成
```

### 修改入口

- 增加内置工具时，在 `tools/` 定义返回 `Tool` 的工厂，在 [registerBuiltins](../packages/core/src/tools/registry.ts) 中注册。工具声明风险和审批要求，[PolicyEngine](../packages/core/src/policy/engine.ts) 决定是否放行。审批和执行记录由调度层统一处理。
- 调整 Agent 行为提示时修改 [systemPrompt](../packages/core/src/prompts/system.ts)。即使模型忽略提示，[循环](../packages/core/src/agent/loop.ts) 仍负责执行预算约束。
- 增加模型协议时，在 `models/` 实现 `Provider`，在 [loader.ts](../packages/core/src/config/loader.ts) 接入服务选择。在 [settings.ts](../packages/core/src/config/settings.ts) 定义可配置的运行参数。
- CLI 只从 `@personal-harness/core` 导入公开接口。Core 内部直接引用所属模块，避免通过顶层 `index.ts` 反向导入。

### 从一次模型请求看各层职责

[OpenAICompatibleModel](../packages/core/src/models/openai.ts) 用 [encodeRequest](../packages/core/src/models/openai-codec.ts) 将消息和工具定义转换成请求体。[postJson](../packages/core/src/models/http.ts) 只序列化一次，同一决策的所有尝试共享超时期限。遇到非成功响应时，[retryDelayMs](../packages/core/src/models/retry.ts) 只为 HTTP 429 计算等待时间。返回 0 表示立即重试，返回 `undefined` 表示停止。成功后由 `decodeResponse` 解析决策和 Token 用量。重试不会重新执行工具。

### 从一次审批看数据写入

[Store](../packages/core/src/storage/store.ts) 为所有查询模块提供同一条 SQLite 连接。[database.ts](../packages/core/src/storage/database.ts) 打开数据库并补齐旧库缺失的列。[approvals.ts](../packages/core/src/storage/approvals.ts) 只允许更新仍处于 pending 的审批记录。[runs.ts](../packages/core/src/storage/runs.ts) 保存运行进度。审批是否过期、参数是否匹配由 [policy/approval.ts](../packages/core/src/policy/approval.ts) 判断。

可以单独运行 `node --test test/models.test.ts test/storage.test.ts`，检查协议往返、限流策略和数据库重开后的记录。测试使用临时目录，无需 API 密钥。

[数据管理](data-v0.2.4.md) 由 CLI 选择工作区和存储位置，Core 负责 SQLite 快照、导入事务与读写。[v0.2.5 会话存储](sessions-v0.2.5.md) 在 SQLite 提交消息后，通过 `storage/transcript.ts` 生成可重建的 JSONL。

## 核心契约

各模块维护自己的类型，调用方通过 [Core 入口](../packages/core/src/index.ts) 统一导入。

| 契约 | 责任 |
|---|---|
| [Provider / Decision](../packages/core/src/models/provider.ts) | 根据消息和工具定义返回最终回答、单个工具请求或有序的一批请求 |
| [ToolSpec / Tool](../packages/core/src/tools/types.ts) | 定义工具 ID、参数、风险、审批要求和执行函数。传给模型的定义不含执行函数 |
| [Registry](../packages/core/src/tools/types.ts) / [Policy](../packages/core/src/policy/types.ts) | 查找工具并判断放行、拒绝或需要审批 |
| [Session / Message](../packages/core/src/agent/types.ts) | 会话摘要和按顺序保存的消息，工具请求与返回通过 toolCallId 配对 |
| [RunResult](../packages/core/src/agent/types.ts) | 描述一次运行的状态、步骤、调用次数、错误和待审批信息 |
| [HarnessEvent / EventPayloads](../packages/core/src/agent/events.ts) | 用事件类型区分载荷，保留 v0.1 的 payloadJson 字段 |

以下示例使用[用户配置的模型](../README.md#数据与模型)，运行时可能产生 API 费用。也可以用 `model` 参数显式传入自定义 Provider。

```ts
import { createHarness } from '@personal-harness/core';

const app = createHarness({
    workspace: './workspace',
    dbFile: './data/demo.db',
    maxSteps: 8,
    maxToolCalls: 12,
});
try {
    const result = await app.runtime.run('demo', '计算 7*6');
    console.log(result.answer, app.store.getEvents(result.runId));
} finally {
    app.close();
}
```

## Agent Loop

[四组可运行实验](agent-loop-v0.2.1.md)分别演示了错误反馈、结果配对、预算收尾和批量调度。

[Runtime](../packages/core/src/agent/runtime.ts) 持有任务状态。新任务和获批后的续跑通过 `drive` 进入[循环](../packages/core/src/agent/loop.ts)。调用者可以给 `createHarness` 设置 `maxSteps`、`maxToolCalls` 和 `approvalTtlMs`。

1. `beginStep` 取会话历史并修复发送给模型的旧消息缺口。`onResponse` 保存本次决策及用量。
2. 单次工具请求和批量请求都转换为有序列表。确认调用 ID 在本批内唯一后，`recordCalls` 保存一条助手消息。
3. [执行器](../packages/core/src/agent/executor.ts) 按顺序检查工具预算、参数和权限。普通只读失败及参数错误会作为工具反馈返回。访问限制、策略拒绝及写入失败会终止当前运行，并为未执行的调用记录 `SKIPPED`。
4. 正常回答进入 `succeeded`。达到最后一次模型决策或耗尽工具预算时，只请求文字总结。即使模型仍请求工具，本轮也不会调度。预算收尾标记为 `incomplete`，原因保存在 `error` 和 `RUN_FINISHED.reason`。

### Agent 内部的职责边界

| 模块 | 做出的决定 | 交给其他模块的工作 |
| --- | --- | --- |
| [Runtime](../packages/core/src/agent/runtime.ts) | 创建、暂停、恢复和结束任务，合并审批前后的预算上限 | 调用 Loop 推进任务，调用审批模块核验授权 |
| [Loop](../packages/core/src/agent/loop.ts) | 先恢复工具批次还是请求模型，何时只允许总结 | 通过 dispatch 交给执行器，借助回调读写决策记录 |
| [Executor](../packages/core/src/agent/executor.ts) | 逐项检查余量、参数和权限，执行工具，判断错误能否恢复 | 通过 Journal 记录调用计数、策略判断和结果 |
| [Journal](../packages/core/src/agent/journal.ts) | 把模型步骤、工具结果和跳过原因转换成消息和事件 | 交给 Store 保存，运行和审批状态由各自模块维护 |

以同一批两次写入为例。第一次暂停时，A 已占一个名额，B 尚未计数。批准 A 后，Runtime 将已核验的 A 与剩余队列 [B] 分开交给 Loop。Loop 在请求模型前检查恢复预算。若工具上限恰好为 1，A 仍可执行，B 会被跳过。若还有名额，B 重新走权限判断，需要第二次审批。

[执行器测试](../test/executor.test.ts) 可以脱离数据库检查这段顺序。执行工具时抛出的错误可以转为工具结果。保存结果时抛出的错误会向调用方传播并中止批次，因为工具可能已经产生实际写入，此时自动重试有重复写入的风险。

## 审批与续跑

[CLI](../packages/cli/src/approval.ts) 先查出当前审批，交互时保留其 ID。提交决定时核心会复核审批 ID，避免在用户阅读参数期间把决定用于同一运行的下一笔写入。使用会话名直接批准时会处理命令启动时查到的当前申请，切勿循环自动批准。

[待审批检查](../packages/core/src/agent/pending.ts) 在新输入入库前收尾过期批次，记录 `EXPIRED` 和后续的 `SKIPPED`。查询 `pending` 和 `sessions` 也触发此操作，无需后台定时器。有效审批继续阻止新输入。纯对话使用 `runtime.run(sessionId, input, { tools: false })`，仅作用于本次调用，不会持久改变会话策略。

[审批模块](../packages/core/src/policy/approval.ts) 记录待审批工具、工作区、调用 ID 和参数摘要。同一会话有待审批任务时，先用 `ph pending` 核对，再用 `ph approve` 处理。批准只针对当前调用。每次遇到新的写入都需要重新核对。拒绝和过期进入 `cancelled`，不会主动向模型重试。

[消息模块](../packages/core/src/agent/messages.ts) 从当前运行最后一条助手请求中减去已完成的有序结果，得到当前审批项和剩余调用。批准时复核工作区、工具、调用 ID 和参数。等待审批前已经计入工具预算，批准时不重复计数。

执行器在首次调度和审批续跑时都会检查当前工具的参数结构，并等待同步或异步的 `validate` 完成。续跑时，`validate` 收到已批准参数的副本，执行工具仍使用原参数。复核失败会终止运行，当前调用记录为 `INVALID_ARGUMENTS`，本批剩余调用记录为 `SKIPPED`。

[SQLite 存储](../packages/core/src/storage/store.ts) 为 messages 增加可空的 `tool_calls_json`，在打开旧库时自动补列。普通单调用继续使用既有的单值字段。旧版缺少结果的消息只在模型视图中补为 `UNKNOWN_RESULT`，不会改写原始记录。旧程序无法完整理解新版批量消息，回退前请保留数据库备份。

审批续跑依赖成功持久化的状态。SQLite 与文件操作之间没有分布式事务，进程崩溃时不能保证自动恢复。待审批检查也不等于跨进程的运行互斥。请避免并发操作同一会话。

## 后续演进约束

1. CLI 负责命令行交互，Core 负责工具、权限和会话逻辑。
2. 新事件需要同时声明类型和载荷，保证工具调用 ID 和历史查询兼容。
3. 新模型适配器以本地 HTTP 测试验证请求和回复，避免测试依赖真实密钥。
