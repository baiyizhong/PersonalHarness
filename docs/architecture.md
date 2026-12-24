# PersonalHarness v0.2.2 架构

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
├── cli/src/main.ts
└── core/src/
    ├── index.ts                  软件包公开入口与对象装配
    ├── agent/                    运行生命周期、循环、工具调度、消息配对
    │   ├── runtime.ts
    │   ├── loop.ts
    │   ├── executor.ts
    │   ├── messages.ts
    │   └── journal.ts
    ├── config/                   参数合并与服务选择
    │   ├── settings.ts
    │   └── loader.ts
    ├── models/openai.ts          OpenAI 兼容协议、HTTP 请求与限流重试
    ├── prompts/system.ts         普通决策和预算收尾的系统提示词
    ├── policy/                   权限判断与审批状态
    │   ├── engine.ts
    │   └── approval.ts
    ├── tools/                    工具注册、参数校验和内置实现
    │   ├── registry.ts
    │   ├── validation.ts
    │   ├── file.ts
    │   ├── calculator.ts
    │   └── command.ts
    ├── store.ts                  SQLite 持久化
    ├── types.ts                  共享契约
    └── ids.ts                    ID 生成
```

### 修改入口

- 增加内置工具时，在 `tools/` 定义返回 `Tool` 的工厂，在 [registerBuiltins](../packages/core/src/tools/registry.ts) 中注册。工具声明风险和审批要求，[PolicyEngine](../packages/core/src/policy/engine.ts) 决定是否放行。审批和执行记录由调度层统一处理。
- 调整 Agent 行为提示时修改 [systemPrompt](../packages/core/src/prompts/system.ts)。即使模型忽略提示，[循环](../packages/core/src/agent/loop.ts) 仍负责执行预算约束。
- 增加模型协议时，在 `models/` 实现 `Provider`，在 [loader.ts](../packages/core/src/config/loader.ts) 接入服务选择。在 [settings.ts](../packages/core/src/config/settings.ts) 定义可配置的运行参数。
- CLI 只从 `@personal-harness/core` 导入公开接口。Core 内部直接引用所属模块，避免通过顶层 `index.ts` 反向导入。

## 核心契约

[类型定义](../packages/core/src/types.ts) 集中描述 Core 对外提供的接口和数据。

| 契约 | 责任 |
|---|---|
| Provider / Decision | 根据消息和工具定义返回最终回答、单个工具请求或有序的一批请求 |
| ToolSpec / Tool | 定义工具 ID、参数、风险、审批要求和执行函数。传给模型的定义不含执行函数 |
| Registry / Policy | 查找工具并判断放行、拒绝或需要审批 |
| Session / Message | 会话摘要和按顺序保存的消息，工具请求与返回通过 toolCallId 配对 |
| RunResult | 描述一次运行的状态、步骤、调用次数、错误和待审批信息 |
| HarnessEvent / EventPayloads | 用事件类型区分载荷，保留 v0.1 的 payloadJson 字段 |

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

[审批模块](../packages/core/src/policy/approval.ts) 记录待审批工具、工作区、调用 ID 和参数摘要。同一会话有待审批任务时，先用 `ph pending` 核对，再用 `ph approve` 处理。批准只针对当前调用。每次遇到新的写入都需要重新核对。拒绝和过期进入 `cancelled`，不会主动向模型重试。

[消息模块](../packages/core/src/agent/messages.ts) 从当前运行最后一条助手请求中减去已完成的有序结果，得到当前审批项和剩余调用。批准时复核工作区、工具、调用 ID 和参数。等待审批前已经计入工具预算，批准时不重复计数。完成审批项之后才处理本批其余调用。

[SQLite 存储](../packages/core/src/store.ts) 为 messages 增加可空的 `tool_calls_json`，在打开旧库时自动补列。普通单调用继续使用既有的单值字段。旧版缺少结果的消息只在模型视图中补为 `UNKNOWN_RESULT`，不会改写原始记录。旧程序无法完整理解新版批量消息，回退前请保留数据库备份。

审批续跑依赖成功持久化的状态。SQLite 与文件操作之间没有分布式事务，进程崩溃时不能保证自动恢复。待审批检查也不等于跨进程的运行互斥。请避免并发操作同一会话。

## 后续演进约束

1. CLI 负责命令行交互，Core 负责工具、权限和会话逻辑。
2. 新事件需要同时声明类型和载荷，保证工具调用 ID 和历史查询兼容。
3. 新模型适配器以本地 HTTP 测试验证请求和回复，避免测试依赖真实密钥。
