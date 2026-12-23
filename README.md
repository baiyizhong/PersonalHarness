# PersonalHarness v0.2

基于 Node.js 24 和 TypeScript 的个人 Agent 运行时。通过 `ph` 命令行使用，也可以在 Node.js 进程内调用 Core。

[v0.1 与 v0.2 设计回顾](docs/v0.1-v0.2.md) · [架构与接口](docs/architecture.md) · [版本路线图](docs/roadmap.md)

## 快速开始

使用 Node.js 24+ 和 pnpm。根目录的 package.json 固定 pnpm 版本。首次安装会建立工作区包的本地链接。Node 直接运行可擦除类型的 TypeScript 源码，无需先编译。

```bash
pnpm install --frozen-lockfile
./ph --help
./ph --version
./ph tools
```

按[模型配置说明](#数据与模型)设置服务和密钥后再运行下面的命令。`ph model` 只检查本地配置，`ph run` 会将会话内容发送给配置的服务，可能产生费用。

```bash
./ph model
./ph run demo "计算 12*8"
./ph history demo
```

`./ph`、`pnpm exec ph`、`pnpm ph` 和 `pnpm start` 都使用 [同一个 CLI 入口](packages/cli/bin/ph.js)。无参数时显示帮助。v0.2 每次执行一条命令，重复使用同一个会话 ID 即可接续历史。

### 试用审批

以下示例会请求模型。若模型发起写入，先查看待审批操作。只想离线验证流程时，运行 `pnpm check`。

```bash
./ph run demo "写入 hello.txt 内容为你好"
./ph sessions
./ph pending demo
```

核对操作、目标文件及内容后，将下方的 `run_...` 换成返回的 **runId**。如不想执行，使用 `deny`。

```bash
./ph approve run_... approve
./ph events run_...
./ph run demo "读取 hello.txt"
```

批准或拒绝仅对该笔调用有效。审批有效期 10 分钟。批准后会继续原任务并可能再次请求模型。CLI 将运行结果作为 JSON 输出，脚本应检查 `status`、`error`、`runId`。审批尚未处理时状态为 `waiting_approval`。无效命令或缺少参数会返回非零退出码。

## 数据与模型

运行 `ph model` 查看模型 ID 和接口来源。CLI 只使用已配置的模型。

1. 显式设置 `LLM_API_KEY` 或 `OPENAI_API_KEY` 时只使用环境变量。没有有效密钥时会报错，若要使用文件配置请取消设置这两个变量。
2. 未设置密钥变量时读取用户主目录下的 `.personalharness/config.json` 和 `.personalharness/auth.json`。使用文件配置时，环境中的模型名或地址不会覆盖文件内容。
3. 配置缺失、凭据权限过宽或地址不匹配时，`ph model`、`ph run` 和 `ph approve` 会报错。查看工具、会话、历史、事件和待审批操作无需模型配置。

旧脚本若设置了本地演示模式，CLI 会中止模型操作，避免意外发起真实请求。确认可以使用真实服务后，移除脚本中的 `HARNESS_MODEL_MODE` 设置，并在当前 shell 执行 `unset HARNESS_MODEL_MODE`。

### 在另一台机器上使用

将以下两个文件通过可信方式复制到新机器的用户主目录下的 `.personalharness` 文件夹。macOS 和 Linux 使用 `~/.personalharness/`，Windows 通常为 `%USERPROFILE%\.personalharness\`。也可以只复制非敏感配置，在新机器重新填写密钥。

`config.json` 保存模型和接口信息。

```json
{
  "defaultProvider": "edgefn",
  "defaultModel": "DeepSeek-V4-Flash",
  "providers": {
    "edgefn": {
      "type": "openai-compatible",
      "baseUrl": "https://api.edgefn.net/v1"
    }
  }
}
```

`auth.json` 保存明文密钥。请用实际密钥替换示例中的占位符，禁止提交到代码仓库。服务名必须与 defaultProvider 对应。origin 填写 HTTPS 协议、主机和非默认端口，不包含 /v1 路径。更换服务地址时需重新确认凭据对应的目标。

```json
{
  "edgefn": {
    "type": "api_key",
    "origin": "https://api.edgefn.net",
    "key": "<API_KEY>"
  }
}
```

在 macOS 和 Linux 上限制文件权限。Windows 上请通过文件访问控制列表限制访问。

```bash
chmod 700 ~/.personalharness
chmod 600 ~/.personalharness/config.json ~/.personalharness/auth.json
```

CLI 在需要模型时加载配置。运行 `ph model` 检查生效的服务和模型。仅迁移模型配置时无需复制数据库或工作区。工作区文件工具对 `.personalharness/auth.json` 和 `.personalharness/config.json` 禁止读写。

`ph events <runId>` 的 MODEL_RESPONDED 事件包含模型名称、429 重试次数，以及服务返回的输入、输出和总 Token 数（如有）。仅在收到 HTTP 429 时重试当前模型请求，最多两次，优先使用 Retry-After，仍受单轮总超时限制。工具执行和写入审批不会因这种重试重放。

| 环境变量 | 作用 |
|---|---|
| `HARNESS_DB` | 默认使用仓库下的 `data/harness.db`，保留 Node v0.1 数据 |
| `HARNESS_WORKSPACE` | 默认使用仓库下的 `workspace/`，不随终端当前目录切换 |
| `LLM_BASE_URL` | OpenAI 兼容接口根地址，程序会追加 `/chat/completions` |
| `LLM_MODEL` | 服务商提供的模型 ID，默认 `deepseek-chat` |
| `LLM_API_KEY` | 模型凭据，设置该变量且未指定接口时使用 DeepSeek 默认地址 |

也支持 `OPENAI_BASE_URL`、`OPENAI_MODEL`、`OPENAI_API_KEY`，同类变量优先读取 `LLM_*`。当仅使用 `OPENAI_API_KEY` 作为密钥时必须显式设置接口地址，避免将其他客户端的凭据发往默认服务。请在当前 shell 中安全设置密钥并使用可信接口。

每次模型请求都会携带该会话全部历史，包括工具返回的内容。Node 版的会话按数据库和会话 ID 查找。仅切换工作区不会隔离会话。建议为每个项目使用独立数据库并把数据库放在项目之外。

```bash
export HARNESS_WORKSPACE="$HOME/Projects/example"
export HARNESS_DB="$HOME/.personalharness/example.db"
ph run example "列出工作区文件"
```

从其他目录使用时，可通过绝对路径运行仓库内的 `ph`，或在 PATH 中为它建立符号链接。v0.2 新建的审批会检查工作区路径。旧版审批缺少此信息，请在原工作区处理。

## 开发与验证

```bash
pnpm typecheck
pnpm test
pnpm check
```

`pnpm check` 依次执行严格类型检查、冒烟测试以及 CLI 和 Core 测试。测试使用临时 SQLite、隔离工作区和本地 HTTP 模拟服务。

### 真实模型验收

`pnpm run test:live` 使用当前配置的真实接口运行 CLI 端到端测试，会产生 API 用量。默认 `pnpm check` 不执行该脚本。测试发送随机会话标识和临时文件内容，检查模型对话、会话续接、工具调用、跨进程批准与拒绝。结束时清理临时数据库和文件。

## 当前范围

- 5 个内置工具覆盖文件列表、读取、写入、计算及白名单命令。命令不经过 shell 解释器，尚无进程沙箱。仅在可信目录运行。
- 审批允许覆盖已有文件。当前 Node 版不检查审批期间原文件是否被外部修改。工具参数、输出和事件在 SQLite 中明文存储。
- 连续交互、流式输出、自动上下文压缩、长期记忆、MCP 均属于后续阶段。
