# v0.2.2 · 一次运行的参数从哪里来？

在仓库根目录执行以下命令。它们只显示运行参数，无需密钥，也不会创建工作区或数据库。

```bash
./ph config
HARNESS_AGENT_MAX_STEPS=5 ./ph config
HARNESS_AGENT_MAX_STEPS=5 ./ph --set agent.maxSteps=3 --set model.temperature=0 config
```

第二次的 `agent.maxSteps` 是 5，第三次变成 3。其他字段保留各自的值。把最后的 `config` 换成 `run demo "你好"` 就会按这些参数调用已配置的模型，可能产生费用。

## 配置来源

每个字段独立取值，优先级从高到低为命令行 `--set`、环境变量、用户配置、内置默认值。同一字段重复指定时，最后一次 `--set` 生效。参数放在子命令之前，消息里的 `--set` 只是文本。

在现有 `~/.personalharness/config.json` 顶层按需添加以下字段。使用文件选择模型时，请保留已有的 `providers`、`defaultProvider` 和 `defaultModel`。

```json
{
  "agent": { "maxSteps": 6, "maxToolCalls": 9 },
  "model": { "temperature": 0.1, "maxRetries": 0 },
  "tools": {
    "file": { "maxBytes": 131072 },
    "command": { "timeoutMs": 5000 }
  }
}
```

| 字段 | 环境变量 | 默认值 | 含义 |
| --- | --- | ---: | --- |
| agent.maxSteps | HARNESS_AGENT_MAX_STEPS | 8 | 含最后一次纯文本收尾，设成 1 时全程不能调用工具 |
| agent.maxToolCalls | HARNESS_AGENT_MAX_TOOL_CALLS | 12 | 每次运行的工具调用预算 |
| agent.approvalTtlMs | HARNESS_AGENT_APPROVAL_TTL_MS | 600000 | 新审批的有效期，毫秒 |
| model.temperature | HARNESS_MODEL_TEMPERATURE | 0.2 | 采样温度，范围 0 到 2 |
| model.timeoutMs | HARNESS_MODEL_TIMEOUT_MS | 120000 | 单次模型决策的总超时，含限流等待，毫秒 |
| model.maxRetries | HARNESS_MODEL_MAX_RETRIES | 2 | HTTP 429 的额外重试次数，整数 0 到 10 |
| tools.file.maxBytes | HARNESS_TOOLS_FILE_MAX_BYTES | 65536 | 文件读写上限，按 UTF-8 字节计算 |
| tools.command.timeoutMs | HARNESS_TOOLS_COMMAND_TIMEOUT_MS | 10000 | 命令超时，毫秒 |
| tools.command.maxOutputBytes | HARNESS_TOOLS_COMMAND_MAX_OUTPUT_BYTES | 32768 | 单次命令的 stdout 和 stderr 合计字节数 |

除温度和重试次数外，各值均为 1 到 2147483647 的整数。JSON 中使用数字。配置区内出现未知字段、类型错误或值越界时，CLI 会报告字段路径。模型服务商仍可能有更严格的取值限制。

`ph config` 只输出表内字段。即使通过环境变量提供密钥，CLI 也会读取配置文件中的运行参数。此时服务地址、模型名和凭据仍走原有环境变量逻辑，不会从文件拼接另一套凭据。详见[模型选择规则](../README.md#数据与模型)。

## 审批跨越两个进程时

假设第一次执行时设置了 `--set agent.maxToolCalls=1`，模型同时请求写入 A 和 B。等待审批时，运行时已为 A 计数，并把步数和工具次数上限保存到待审批记录。下一次启动 `approve` 即使读到默认上限 12，也只能完成 A。B 会收到 `SKIPPED`，随后只允许总结。

- 两项预算取原上限与当前上限的较小值。若要在多次审批中保留高于默认值的预算，请在配置文件里设置，或在各次命令中显式传入。旧审批缺少原上限时使用当前配置。
- 已创建审批的到期时间固定。模型和工具参数按当前进程配置加载。文件写入在提出审批前和实际执行前都检查字节数。将上限降至 5 字节后，内容为「中文」的写入会被阻止，因为它占 6 个 UTF-8 字节。
- 命令输出超限时停止子进程，丢弃部分输出并返回工具错误。此限制仅适用于白名单命令，目录列表和整个会话仍需单独控制。
- 写入审批、工作区边界、命令白名单和最后一步禁用工具仍由程序执行，配置中没有关闭开关。

## 代码与验证

[settings.ts](../packages/core/src/config/settings.ts) 负责默认值、逐字段合并和校验。[loader.ts](../packages/core/src/config/loader.ts) 负责读取用户文件，按需创建 Provider。[createHarness](../packages/core/src/index.ts) 将参数传给运行时和工具。显式注入自定义 Provider 时默认不加载个人配置，调用方可以额外传入 `config: loadConfig()`。

```bash
node --test --test-name-pattern='^config ' test/settings.test.ts test/cli.test.ts
pnpm check
```

[CLI 回归](../test/cli.test.ts) 使用隔离的用户目录和本地 HTTP 服务核对请求参数、限流重试和跨进程审批。[边界测试](../test/settings.test.ts) 使用真实文件和本地命令检查字节上限。
