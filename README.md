<h1 align="center">
  <img src="docs/assets/personal-harness.svg" width="100%" alt="PersonalHarness · 基于 Node.js 24、TypeScript 和 SQLite 的个人 Agent 运行时">
</h1>

<p align="center">
  <strong>一步一步构建你的个人Harness</strong>
</p>

<p align="center">
  <a href="#快速开始">快速开始</a> ·
  <a href="#写入审批">审批</a> ·
  <a href="#命令速查">命令速查</a> ·
  <a href="#数据与模型">模型配置</a>
</p>

> **v0.2.5** · [自动保存会话与迁移](docs/sessions-v0.2.5.md) · 用 `./ph session info memory` 查看会话 UUID、JSONL 路径和同步进度。

> **v0.2.3** · 用 [纯对话](#纯对话与会话记忆) 验证会话记忆，用 [会话名审批](#写入审批) 文件写入。

> **v0.2.2 配置管理** · [运行参数与优先级](docs/config-v0.2.2.md) · 用 `./ph config` 查看当前值，试试 `./ph --set agent.maxSteps=4 config`。

> **v0.2.1 教程** · [读错文件后，Agent 怎样继续？](docs/agent-loop-v0.2.1.md) 跟着四组离线实验学习错误反馈、消息配对、预算收尾和多工具审批。

## 快速开始

准备好 **Node.js 24+** 和 **pnpm**，克隆仓库后即可安装运行，无需编译。想在自己的仓库里继续开发，可以先 [Fork 到自己的账号](https://github.com/baiyizhong/PersonalHarness/fork)，再将下面的 `baiyizhong` 换成你的 GitHub 用户名。

```bash
git clone https://github.com/baiyizhong/PersonalHarness.git
cd PersonalHarness
pnpm install --frozen-lockfile
./ph --help
./ph tools
```

列出工具和运行离线测试都**无需密钥**。用 `pnpm check` [验证本地安装](#开发与验证)。

### 让模型执行第一个任务

按[数据与模型](#数据与模型)配置服务和密钥。`./ph model` 只检查本地配置，`./ph run` 会向模型服务发送会话历史和工具结果，可能产生费用。

```bash
./ph model
./ph run demo "用计算器算 12*8"
./ph run demo "把结果除以 3"
./ph history demo
```

`demo` 是你取的**会话名**。沿用它，模型就能看到上一次得到的 `96`，继续算出 `32`。换个名字即可开始新对话。

> [!TIP]
> 同一个会话可以包含多次运行。用别名或 UUID 接续对话，用每次运行返回的 `runId` 审批写入或查看执行记录。

## 纯对话与会话记忆

```bash
./ph chat memory "请记住，我叫 John，喜欢 Java 和 Python。"
./ph chat memory "我叫什么名字？喜欢什么编程语言？"
```

`chat` 和 `run` 共用同一份 SQLite 会话历史。两者都会将历史发送给模型。`chat` 不向模型提供工具，即使模型仍要求调用工具，运行时也会拦截并返回 `incomplete`。`run` 允许调用工具，系统提示词引导模型用会话历史回答个人偏好问题。需要保证本次没有工具操作时用 `chat`。

当前没有跨会话长期记忆。换一个会话名会开始新对话。用 `./ph history memory` 查看已保存的消息。仍在有效期内的待审批操作会阻止同一会话启动新任务。

## 流式输出

```bash
./ph --stream chat demo "用三句话介绍你自己"
./ph --stream run demo "用计算器计算 12*8，并解释结果"
./ph --stream approve demo  # 有待审批操作时使用
```

`--stream` 逐段输出正文，工具调用前的说明和最终回答分行显示。审批提示和错误写入标准错误。运行中按 Ctrl+C 取消，已执行的工具不会回滚。默认不加参数时，原有 JSON 输出保持不变。

接口需要支持 OpenAI 兼容的 Chat Completions 流。断流时已显示的片段不会作为完整回答写入历史。详见[流式响应与验证](docs/streaming.md)。

## 写入审批

试着让模型在工作区创建一个文件。默认工作区是仓库下的 `workspace/`。

```bash
./ph run notes "写入 a.txt，内容为你好"
./ph pending notes
```

如果状态是 `waiting_approval`，当前待审批的写入尚未执行。终端会显示会话、工具、路径、内容摘要和到期时间。先核对完整参数，再决定是否写入。

```bash
./ph approve notes
```

输入 `V` 查看完整参数，`Y` 批准，`N` 拒绝，`Q` 退出并保留待审批状态，按回车确认。非交互终端请显式传入决定。也可以继续使用 `./ph approve run_... approve`。会话名以 `run_` 开头时使用 `./ph approve --session run_notes deny`。

默认有效期为 **10 分钟**。下一次运行 `run`、`chat`、`pending`、`sessions` 或处理对应审批时，过期操作会自动取消，未执行的同批操作会跳过。历史里保留过期原因，文件不会写入。

| 你的选择 | 命令 | 结果 |
| --- | --- | --- |
| 批准 | `./ph approve notes approve` | 执行这次写入，继续原任务 |
| 拒绝 | `./ph approve notes deny` | 取消任务，跳过这次写入 |

同一批可能包含多笔写入。每次批准只允许当前这一笔，返回 `waiting_approval` 时请重新查看 `pending`，不要自动重复批准。拒绝会跳过本批剩余操作，已完成的写入不会撤销。用 `./ph events run_...` 查看模型决策、工具调用和审批结果。

> [!WARNING]
> 写入可能覆盖已有文件。审批期间如果文件被其他程序修改，当前版本不会检测变更。请在批准前确认文件内容。

## 命令速查

| 命令 | 用途 | 需要模型配置 |
| --- | --- | :---: |
| `./ph run <sessionId> "消息"` | 开始或接续会话 | 是 |
| `./ph chat <sessionId> "消息"` | 仅对话，禁用工具 | 是 |
| `./ph approve <sessionId或runId> [approve\|deny]` | 处理一笔审批 | 是 |
| `./ph --stream run\|chat\|approve …` | 逐段显示模型正文 | 是 |
| `./ph model` | 查看模型 ID 和接口来源 | 是 |
| `./ph config` | 查看生效的运行参数，不显示密钥 | 否 |
| `./ph tools` | 查看工具参数和审批要求 | 否 |
| `./ph projects` | 列出已初始化的项目 | 否 |
| `./ph project info` 或 `./ph data` | 查看工作区、数据库、备份和归档路径 | 否 |
| `./ph session info <会话>` | 查看 UUID、别名与同步进度 | 否 |
| `./ph session rename <会话> <新别名>` | 改名，保留 UUID 和历史 | 否 |
| `./ph session rebuild <会话>` | 从 SQLite 重建 JSONL | 否 |
| `./ph export <sessionId>` | 导出 JSONL 会话 | 否 |
| `./ph import <文件> [新会话名]` | 从 JSONL 恢复会话历史 | 否 |
| `./ph sessions` | 列出最近会话 | 否 |
| `./ph history <sessionId>` | 查看会话消息 | 否 |
| `./ph pending <sessionId>` | 查看最近一笔待审批操作 | 否 |
| `./ph events <runId>` | 查看单次运行的事件和用量 | 否 |

<details>
<summary><strong>脚本调用、返回状态与限流重试</strong></summary>

`./ph`、`pnpm exec ph`、`pnpm ph` 和 `pnpm start` 都使用[同一个 CLI 入口](packages/cli/bin/ph.js)。无参数时显示帮助，`./ph --version` 显示当前版本。在其他目录可以使用绝对路径，或在 PATH 中为 `ph` 建立符号链接。

`run`、`chat` 和 `approve` 通过标准输出返回 JSON，终端提示写入标准错误。脚本应检查 `status`、`error` 和 `runId`。任务可能返回 `succeeded`、`waiting_approval`、`incomplete`、`failed` 或 `cancelled`。预算触发收尾时返回 `incomplete`，请查看 `error` 中的原因和 `answer` 中可用的总结。无效命令、缺少参数或配置错误会返回非零退出码。

`MODEL_RESPONDED` 事件记录模型名称、重试次数及服务返回的 Token 用量。仅 HTTP 429 会触发重试，默认最多两次，优先采用 `Retry-After` 并遵守单轮超时。重试只针对当前模型请求，已执行的工具不会因此重放。

</details>

## 数据与模型

**选一种配置方式即可。** 显式设置任意一个密钥环境变量时，CLI 使用环境变量选择模型与凭据，仍会读取文件里的[运行参数](docs/config-v0.2.2.md)。两个密钥变量都未设置时，CLI 读取用户目录中的配置文件。缺少有效配置会报错。

### 环境变量

在当前终端设置与目标服务匹配的 `LLM_API_KEY`，再指定服务地址和模型。以下示例使用 EdgeFn。

```bash
export LLM_BASE_URL="https://api.edgefn.net/v1"
export LLM_MODEL="DeepSeek-V4-Flash"
./ph model
```

<details>
<summary><strong>变量别名、默认值和旧脚本迁移</strong></summary>

| 变量 | 说明 |
| --- | --- |
| `LLM_API_KEY` | 模型密钥。仅设置该变量时默认请求 DeepSeek 官方接口 |
| `LLM_BASE_URL` | OpenAI 兼容接口根地址，CLI 会追加 `/chat/completions` |
| `LLM_MODEL` | 模型 ID，默认 `deepseek-chat` |

也支持 `OPENAI_API_KEY`、`OPENAI_BASE_URL` 和 `OPENAI_MODEL`，同类变量优先读取 `LLM_*`。仅使用 `OPENAI_API_KEY` 时必须显式设置服务地址。请求前请用 `./ph model` 确认接口来源和模型。

旧脚本若启用了本地演示模式，CLI 会中止模型操作。确认可以使用真实服务后，移除脚本中的 `HARNESS_MODEL_MODE` 设置并执行 `unset HARNESS_MODEL_MODE`。

</details>

### 在另一台机器上使用

将 `config.json` 和 `auth.json` 通过可信方式迁移到用户主目录的 `.personalharness/`，或仅复制配置并在新机器重新填写密钥。仅迁移模型配置无需复制数据库和工作区。

<details>
<summary><strong>查看完整的 config.json、auth.json 示例和权限设置</strong></summary>

macOS 和 Linux 使用 `~/.personalharness/`，Windows 通常使用 `%USERPROFILE%\.personalharness`。先取消设置 `LLM_API_KEY` 和 `OPENAI_API_KEY`。文件模式下，环境中的服务地址和模型名不会覆盖配置文件。

**config.json** 保存服务和默认模型。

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

**auth.json** 保存明文密钥。请替换占位符，切勿将密钥提交到仓库。服务名需匹配 `defaultProvider`。`origin` 包含 HTTPS 协议、主机和非默认端口，省略路径。服务地址与凭据来源不匹配时，CLI 会拒绝加载。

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
./ph model
```

工作区文件工具禁止直接读写这两个文件。CLI 在需要模型时加载配置。

</details>

### 隔离不同项目

每个工作区的数据集中在 `~/.personalharness/projects/<项目名>-<短 ID>/`。例如 `PersonalHarness-db1d2f1b/` 下面有 `project.json`、`harness.db`、`sessions/`、`exports/`、`backups/` 和预留的 `memory/`。升级前请先关闭旧版 CLI。

SQLite 保存完整运行记录。`sessions/<UUID>.jsonl` 自动跟随会话更新，手动导出的独立副本放在 `exports/`。旧导出校验后移入新目录，同一导出有多份相同副本时只保留一份。**文件名隐藏会话名，文件正文仍是明文**。

```bash
./ph projects
./ph project info
./ph data backup
./ph export memory --format markdown
```

默认工作区仍是仓库中的 `workspace/`。用 `HARNESS_WORKSPACE` 指定其他项目。显式设置 `HARNESS_DB` 会跳过自动迁移和工作区隔离。SQLite 和导出文件均为明文，请勿公开分享含敏感数据的文件。

详见[旧库迁移、JSONL 导入与备份恢复](docs/data-v0.2.4.md)。

## 开发与验证

[源码目录与修改入口](docs/architecture.md#源码导航) · [配置管理](docs/config-v0.2.2.md) · [Agent Loop 实验](docs/agent-loop-v0.2.1.md)

[Agent Loop](packages/core/src/agent/loop.ts) 驱动每轮模型决策。[执行器](packages/core/src/agent/executor.ts) 校验参数和权限，需要确认时由[审批模块](packages/core/src/policy/approval.ts) 保存进度。批准后，先执行获批工具及本批剩余调用，再请求模型。

**v0.2.5** 提供文件列表、读取、写入、四则运算和白名单命令共 5 个工具。命令直接启动进程，尚无进程沙箱，请只在可信目录运行。连续交互式对话、自动压缩、长期记忆和 MCP 仍在规划中。

| 命令 | 验证范围 |
| --- | --- |
| `pnpm lesson` | 离线观察读错文件、审批续跑和预算收尾的事件顺序 |
| `pnpm typecheck` | 严格 TypeScript 类型检查 |
| `pnpm test` | 冒烟测试、CLI 和 Core 回归 |
| `pnpm check` | 类型检查与全部离线测试，使用临时 SQLite 和本地 HTTP 服务 |
| `pnpm run test:live` | **产生真实 API 用量**，验证对话、跨进程续接、读错文件后的纠正、写入审批和拒绝后续聊 |

真实模型测试会发送随机会话标识和临时文件内容，结束后清理测试数据库和工作区。

---

<p align="center">
  <a href="docs/architecture.md">架构与接口</a> ·
  <a href="docs/v0.1-v0.2.md">版本回顾</a> ·
  <a href="docs/edgefn-e2e.md">模型验收</a> ·
  <a href="docs/roadmap.md">路线图</a>
</p>
