# v0.2.4 · 数据目录、会话迁移与备份

先运行 `./ph data`。这是只读命令，不需要密钥。查看 `workspace` 和 `dbFile` 可以确认下一次运行会使用哪个工作区和数据库。`migrationSource` 非空时，说明当前工作区仍有待迁移的旧库。

```text
~/.personalharness/
├── config.json
├── auth.json
├── data/<项目 ID>/harness.db
├── sessions/<项目 ID>/         按需生成 JSONL 或 Markdown
└── backups/<项目 ID>/          按需生成 SQLite 快照
```

项目 ID 由工作区规范化绝对路径的 SHA-256 前 24 个十六进制字符生成。路径中的符号链接会解析到真实目录。切换终端当前目录不会自动改变默认工作区，默认仍使用安装目录下的 `workspace/`。移动项目或换机器后，路径变化会得到新的项目 ID。

## 从旧版升级

1. 先停止使用同一数据库的旧版 CLI，并在原安装目录运行 `./ph data`。
2. 运行 `./ph data migrate` 提前迁移，或在下一次需要数据库时自动迁移。
3. 用 `./ph sessions` 和 `./ph history memory` 确认数据。再次运行 `./ph data` 时，`migrationSource` 应为 `null`。

旧的 `data/harness.db` 只复制到原默认工作区。早期共用旧库的多个项目缺少可靠的归属信息，迁移会完整保留这些历史，无法自动拆分。可手动导出单个会话，再导入对应工作区。原文件保留在仓库内，后续写入只进入新库。请妥善保管原文件，避免旧版和新版同时写入两份历史。

显式指定 `HARNESS_DB` 会直接使用该文件，跳过默认隔离和迁移。多个工作区指向同一文件时仍会共享会话。Core 的 `createHarness({ dbFile, workspace })` 继续使用调用者传入的路径。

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
