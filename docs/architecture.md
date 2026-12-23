# PersonalHarness v0.2 架构

## 调用关系

```text
ph → packages/cli → createHarness → HarnessRuntime
                                   ├─ agentLoop → Provider
                                   ├─ prepareTool → Registry + Policy
                                   ├─ openApproval / resolveApproval
                                   ├─ executeTool → Tool
                                   └─ Store → SQLite
```

- [CLI](../packages/cli/src/main.ts) 解析参数、读取环境、输出 JSON 并关闭连接。
- [Core](../packages/core/src/index.ts) 的公共入口是 `@personal-harness/core`。调用方通过 `createHarness` 指定数据库和工作区，并在使用后调用 `close()`。
- 工作区包为私有包，当前采用 pnpm 本地符号链接和 Node 的原生类型擦除。发布 npm 包或单文件分发需要另行生成 JavaScript 产物。

## 核心契约

[类型定义](../packages/core/src/types.ts) 集中描述 Core 对外提供的接口和数据。

| 契约 | 责任 |
|---|---|
| Provider / Decision | 根据消息和工具定义返回一次最终回答或一次工具调用 |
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
});
try {
    const result = await app.runtime.run('demo', '计算 7*6');
    console.log(result.answer, app.store.getEvents(result.runId));
} finally {
    app.close();
}
```

## Agent Loop

[runtime.ts](../packages/core/src/runtime.ts) 管理运行状态、模型事件和结果。新任务和审批续跑都通过 `continueRun` 进入同一个循环。它从数据库读取已完成的步数和已计入预算的工具调用次数，传给 [loop.ts](../packages/core/src/loop.ts) 中的 `agentLoop`。

1. `beginStep` 读取当前会话消息并记录模型请求。循环把消息和可用工具发给 Provider，收到决策后调用 `onResponse` 记录用量。
2. 模型给出最终回答时，循环返回 `final`，由 Runtime 保存回答并结束本次运行。
3. 模型请求工具时，[executor.ts](../packages/core/src/executor.ts) 的 `prepareTool` 查找工具，校验参数和调用预算，记录工具请求并评估权限。
4. 允许执行时，`executeTool` 调用工具，保存成功结果和事件，再进入下一步。需要审批时，循环返回 `approval` 并暂停。模型、工具或预算错误返回 `failed`。

循环只依赖类型和传入的函数，可以独立于 SQLite 测试。默认上限为 8 次模型决策、12 次工具调用。当前每一步最多处理一个工具，最后一步仍可执行工具。达到步数上限仍未得到最终回答时，运行会失败，已完成的工具操作不会回滚。

## 审批与续跑

[approval.ts](../packages/core/src/approval.ts) 保存待审批工具、工作区和参数摘要。CLI 可在另一个进程用 `ph approve <runId> approve` 处理。过期或拒绝进入 `cancelled`。批准时校验工作区、工具和参数，按 `pending` 条件更新审批，避免重复批准同一笔操作。

请求审批前工具已计入预算。批准后直接进入同一个 `executeTool`，沿用原 callId，成功后从下一步继续。进程在批准与执行之间中断时，不保证自动恢复。相关回归用例见 [loop.test.ts](../test/loop.test.ts)。

[SQLite 存储](../packages/core/src/store.ts) 沿用 sessions、runs、messages、events、approvals。旧版缺失的工具元数据列会在打开时补齐。新写入的工作区路径存在 runs.pending_tool_json 内，兼容历史记录。SQLite 与文件写入之间没有分布式事务。

## 后续演进约束

1. CLI 负责命令行交互，Core 负责工具、权限和会话逻辑。
2. 新事件需要同时声明类型和载荷，保证工具调用 ID 和历史查询兼容。
3. 新模型适配器以本地 HTTP 测试验证请求和回复，避免测试依赖真实密钥。
