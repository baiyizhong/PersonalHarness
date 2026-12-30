# v0.2.5 会话与自动 JSONL

`memory` 是可改的会话别名。SQLite 用稳定的 UUID 关联运行和消息，标题取自第一次运行的输入。只导入历史的会话可能没有标题。别名和 UUID 都能用于查询和接续对话。

```bash
./ph data                         # 查看当前项目路径
./ph session info memory          # 查看 UUID、标题、文件和同步进度
./ph session rebuild memory       # 从数据库强制重建文件
./ph session rename memory notes  # 保留 UUID 和历史，后续使用 notes
./ph history notes
./ph export notes --format markdown
```

运行中或待审批的会话不能改名。改名后再用原别名发起对话会创建一个新会话。脚本若依赖旧版 `ph sessions` 的 `id` 显示名称，应改读 `alias`。

## 三种数据的用途

| 项目内路径 | 用途 | 如何更新 |
|---|---|---|
| `harness.db` | 完整会话、运行、事件与审批 | 每次操作写入，使用 `ph data backup` 备份 |
| `sessions/<会话 UUID>.jsonl` | 便于阅读和处理的对话副本 | 自动追加，可从 SQLite 重建 |
| `exports/<导出 UUID>.jsonl` 或 `.md` | 某一时刻的独立副本 | 每次 `ph export` 创建新文件 |

`ph import <文件.jsonl> <新别名>` 兼容手动导出的 v1 和自动生成的 v2。导入只恢复消息，不会重建审批或执行工具。完整恢复请使用数据库备份。指定 `HARNESS_DB` 时自动副本位于 `<数据库路径>.sessions/`，请将数据库放在代码仓库之外。内存数据库不生成自动副本。

## 写入和故障恢复

1. SQLite 先提交消息。CLI 打开库时会检查已有会话，也会在新增消息或导入成功后尝试同步。
2. 文件首行记录版本和会话 UUID。后续每行记录递增的 `seq`、消息类型、运行 ID、创建时间和消息。SQLite 的 `jsonl_sync` 保存已写入的消息 ID、序号、文件大小、修改时间和输出设置。
3. 同步通过 SQLite 写事务串行执行。文件状态和设置吻合时只追加新增消息。文件缺失、长度或修改时间变化、输出设置变化时，用同目录临时文件重建并替换。
4. 写入失败会提示并保留已提交的消息。下次打开重试，或使用 `ph session rebuild`。不要为补文件重新运行原任务。同步进度表示最后成功的写入，大小和修改时间检查无法检测所有篡改。

## 配置与隐私

在 `~/.personalharness/config.json` 中增加同级字段 `storage`，保留已有模型配置。默认值如下。

```json
{
  "storage": {
    "autoJsonl": true,
    "includeToolResults": true,
    "includeSessionTitle": false
  }
}
```

- `autoJsonl` 关闭后停止自动生成和更新，已生成的文件保留。手动重建仍可用。
- `includeToolResults` 关闭后，自动副本中的工具结果正文替换为省略提示。工具参数及其他消息仍会保留。
- `includeSessionTitle` 控制自动副本首行的标题。即使关闭，第一条用户消息仍会出现在正文里。

这些开关只影响自动副本。临时覆盖只对当次命令有效，下一次使用其他设置打开项目时可能重建所有会话文件。需要长期省略工具输出时请写入配置文件。

文件名只含 UUID 和扩展名。正文没有加密或自动脱敏，可能含提示词、代码和密钥。手动导出正文可包含别名，`ph sessions` 和 `ph session info` 会显示标题。分享文件或终端截图前先检查内容。

## 从旧版本升级

关闭旧 CLI，先用旧版备份数据库和导出目录，再运行新版 `./ph data migrate`。首次打开项目库也会触发升级。不要用旧版程序写入已升级的库。

- 数据库在事务内保留旧 ID 为别名，为会话生成 UUID，并同步更新运行和消息的引用。运行 ID 与审批记录保持原样。
- 项目 `sessions/` 和旧 `~/.personalharness/sessions/<项目 ID>/` 下符合旧规则的导出保留文件名末尾的 UUID。复制校验通过后移除旧路径。同一 UUID 和扩展名下的相同副本会合并，内容冲突则停止并保留冲突文件。
- 数据库和文件迁移可重复执行。检查 `./ph sessions` 和 `./ph session info <别名>` 确认消息总数与已同步数量。每个工作区单独升级。
