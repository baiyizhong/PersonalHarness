# v0.2.4 · 数据目录、会话迁移与备份

> 本文记录 v0.2.4。自 [v0.2.5](sessions-v0.2.5.md) 起，自动会话记录存放在 `sessions/`，旧版手动导出经校验后移至 `exports/`。

用 `./ph projects` 列出已初始化的项目，用 `./ph project info` 或 `./ph data` 查看当前项目的工作区、数据库、会话归档和备份路径。这三个查询命令不写入数据，也不需要模型密钥。`migrationSource` 非空表示还有待迁移的数据库。

```text
~/.personalharness/
├── config.json
├── auth.json
└── projects/
    └── PersonalHarness-db1d2f1b/
        ├── project.json          项目名、完整 ID、工作区绝对路径
        ├── harness.db            SQLite 会话、运行、审批及事件
        ├── sessions/             按需导出的 JSONL 和 Markdown
        ├── backups/              手动创建的 SQLite 快照
        └── memory/               预留目录，尚未启用长期记忆
```

默认工作区仍为安装目录下的 `workspace/`，项目名取安装目录名。自定义工作区的项目名取工作区最后一级目录名。项目 ID 沿用工作区规范化绝对路径的 SHA-256 前 24 个十六进制字符。目录名只展示前 8 位，读取时核对元数据里的完整 ID 和路径。两个同名项目出现短 ID 冲突时使用完整 ID 区分。

工作区路径中的符号链接会解析到真实目录。切换终端当前目录不会改变默认工作区。移动项目或换机器后，路径变化会得到新的项目 ID。请用备份恢复或会话导入迁移数据，避免直接修改 `project.json`。

## 从旧版升级

1. 先停止使用同一数据库的旧版 CLI，并在原安装目录运行 `./ph data`。
2. 运行 `./ph data migrate` 提前迁移，或在下一次需要数据库时自动迁移。
3. 用 `./ph sessions` 和 `./ph history memory` 确认数据。再次运行 `./ph data` 时，`migrationSource` 应为 `null`。

迁移优先使用 `~/.personalharness/data/<完整 ID>/harness.db`。找不到时，只有原默认工作区才会尝试仓库内的 `data/harness.db`。同一 ID 下旧的 `sessions/`、`backups/` 和 `memory/` 文件也会复制到新项目目录。其他工作区在各自首次访问时迁移。

首次迁移先写入临时目录，核对五张表和文件校验值后再切换。旧文件原样保留，重复运行不会覆盖已迁移的数据。旧版程序仍会访问旧路径，请避免交替使用新旧程序。早期共用旧库的多个项目缺少可靠归属信息，升级将保留原库的完整历史。可以导出单个会话，再导入目标工作区。

显式指定 `HARNESS_DB` 时继续使用指定文件，不自动迁移数据库。多个工作区指向同一文件时仍会共享会话。默认导出和备份目录仍按工作区选择。Core 的 `createHarness({ dbFile, workspace })` 继续使用调用者传入的路径。

## 验证项目隔离

下面的命令只查询本地数据。工作区 A 和 B 可以同时使用 `demo` 作为会话名。

```bash
unset HARNESS_DB
HARNESS_WORKSPACE="$HOME/Projects/a" ./ph data
HARNESS_WORKSPACE="$HOME/Projects/b" ./ph data
```

比较两份输出中的 `dbFile`。要连续使用某个项目，请用 `export HARNESS_WORKSPACE=...`，使后续命令沿用同一工作区。

## 导出与导入

```bash
./ph export memory
./ph export memory --format markdown
```

结果中的 `file` 是生成的文件路径。Markdown 适合阅读，JSONL 每行保存版本、会话名和一条完整消息，保留工具调用与结果。每次导出使用独立文件名。导出只包含对话历史，不包含任务、事件、审批授权或文件本身。

```bash
./ph import /path/to/session.jsonl memory-copy
./ph history memory-copy
```

省略新会话名会沿用原名。已有同名会话时拒绝覆盖。导入在一个事务内完成，不会执行工具或重建待审批操作。只导入可信的历史，后续对话会把这些消息发给模型。

## 备份和恢复

```bash
./ph data backup
./ph data backup "$HOME/ph-backup.db"
./ph data restore "$HOME/ph-backup.db" "$HOME/ph-restored.db"
HARNESS_DB="$HOME/ph-restored.db" ./ph sessions
```

备份覆盖整个数据库，包括消息、任务、事件和审批，不含工作区文件、配置和密钥。迁移和备份均使用 SQLite 在线备份接口，能包含尚未写回主文件的 WAL 提交。完成完整性、外键及必要字段检查后，通过同一文件系统的硬链接发布快照。目标文件系统必须支持硬链接。

在新机器上先用 `./ph data` 核对路径，再运行 `./ph data restore /path/to/backup.db` 恢复到尚未创建的当前库。目标库或其日志文件已存在时会拒绝覆盖。指定其他恢复路径不会改变默认配置。恢复后如有旧审批，先检查文件是否已写入，避免重复执行。

**隐私提示**　数据库、导出和备份均为明文，可能含有工具参数、个人信息及外部内容。不要提交到公开仓库。新建的数据库、归档和快照在 macOS/Linux 上使用仅本人可读写的文件权限。内置文件读写工具禁止访问 `.personalharness` 目录。使用自定义文件路径时，请将数据库和备份保存在工作区之外。
