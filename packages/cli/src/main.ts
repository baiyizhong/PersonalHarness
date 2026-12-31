import { terminalStream } from './stream.ts';
import path from 'node:path';
import { listProjects } from './projects.ts';
import { dataPaths, dataCommand, prepareData } from './data.ts';
import { exportSession, importSession } from './archive.ts';
import { handleApproval, summary } from './approval.ts';
import { activeApproval, PendingApprovalError, createHarness, loadConfig, describeModel, errorMessage, Store, ToolRegistry } from '@personal-harness/core';
import pkg from '../package.json' with { type: 'json' };

// The old installation root identifies the original workspace and its legacy database.
const root = path.resolve(import.meta.dirname, '../../..');
const help = `PersonalHarness ${pkg.version}

用法
  ph projects                         列出已初始化的项目与路径
  ph project info                     查看当前项目和完整 ID
  ph data                             查看工作区、数据库和归档路径
  ph data migrate                     提前迁移旧库，保留原文件
  ph data backup [文件]               备份当前数据库
  ph data restore <备份> [新库]       恢复到不存在的数据库
  ph export <sessionId> [--format jsonl|markdown]  导出会话
  ph import <文件.jsonl> [新会话名]   导入会话历史
  ph config                           查看生效的运行参数，不含凭据
  ph --stream run|chat|approve ...    逐段显示正文，Ctrl+C 取消
  ph [--set key=value] run ...        临时覆盖参数，可重复指定
  ph model                            查看当前模型和接口域名
  ph tools                            列出工具及审批要求
  ph run <sessionId> "消息"           在指定会话中运行
  ph chat <sessionId> "消息"          纯对话，不执行工具
  ph approve <sessionId|runId> [approve|deny]  不带决定时交互确认
  ph approve --session <sessionId> [approve|deny]  显式按会话处理
  ph session info <会话>              查看 UUID、别名和同步进度
  ph session rename <会话> <新别名>   重命名会话，保留 UUID
  ph session rebuild <会话>           用数据库重建指定 JSONL
  ph sessions                         列出最近会话
  ph history <sessionId>              查看会话历史
  ph pending <sessionId>              查看最近一笔待审批操作
  ph events <runId>                   查看运行记录
  ph --version                        查看版本

示例
  ph --stream chat demo "你好"
  ph run demo "计算 12*8"
  ph run demo "写入 hello.txt 内容为你好"
  ph pending demo
  ph approve demo

HARNESS_WORKSPACE 指定工作区，HARNESS_DB 指定 SQLite 文件。`;

function required(value: string | undefined, name: string): string {
    if (!value?.trim()) throw new Error(`缺少 ${name}`);
    return value;
}

async function execute(args: string[]) {
    const overrides = new Map<string, string>();
    let streaming = false;
    while (args[0] === '--set' || args[0] === '--stream') {
        if (args[0] === '--stream') {
            streaming = true;
            args = args.slice(1);
            continue;
        }
        const pair = args[1] ?? '';
        const split = pair.indexOf('=');
        if (split < 1) throw new Error('请使用 --set agent.maxSteps=4');
        overrides.set(pair.slice(0, split), pair.slice(split + 1));
        args = args.slice(2);
    }
    const canStream = ['run', 'chat', 'approve'].includes(args[0] ?? '');
    if (canStream && args[1] === '--stream') {
        streaming = true;
        args = [args[0]!, ...args.slice(2)];
    }
    if (streaming && !canStream) throw new Error('--stream 仅支持 run、chat 和 approve');
    const [command, id] = args;
    const config = () => loadConfig(process.env, undefined, overrides);
    if (command === 'config') return config().settings;
    if (command === 'model') return describeModel(config().provider());
    const paths = dataPaths(root);
    const { dbFile, workspace } = paths;
    if (command === 'projects') return listProjects(paths.userDir);
    if (command === 'project' && id === 'info') return paths;
    const sessionsDir = dbFile === ':memory:' ? undefined : paths.sessionsDir;
    const openStore = () => new Store(dbFile, sessionsDir
        ? { ...config().settings.storage, directory: sessionsDir } : undefined);
    if (command === 'data') {
        const result = await dataCommand(paths, args.slice(1));
        if (id === 'migrate' || (id === 'restore' && !args[3])) openStore().close();
        return result;
    }
    if (command === 'tools') return new ToolRegistry(workspace, config().settings.tools).list();
    if (command === 'run' || command === 'chat' || command === 'approve') {
        const target = required(id, command === 'approve' ? 'sessionId 或 runId' : 'sessionId');
        const input = command === 'approve' ? undefined : required(args.slice(2).join(' '), '消息');
        const profile = config();
        const model = profile.provider();
        await prepareData(paths);
        const terminal = streaming ? terminalStream() : undefined;
        const app = createHarness({ dbFile, workspace, config: profile, model, sessionsDir, stream: terminal?.options });
        try {
            terminal?.listen();
            const result = input === undefined
                ? await handleApproval(app.store, app.runtime, args.slice(1))
                : await app.runtime.run(target, input, { tools: command !== 'chat' });
            if (result.status === 'waiting_approval') {
                const pending = app.store.getPendingApproval(result.runId);
                if (pending) {
                    result.message = summary(result.sessionId, pending);
                    if (!terminal && process.stderr.isTTY) console.error(result.message);
                }
            }
            if (terminal) {
                terminal.finish(result);
                return;
            }
            return result;
        } finally {
            terminal?.close();
            app.close();
        }
    }

    if (overrides.size && command !== 'session' && [...overrides.keys()].some(key => !key.startsWith('storage.'))) throw new Error('该命令不支持 --set');
    if (!command || !['export', 'import', 'session', 'sessions', 'history', 'events', 'pending'].includes(command)) {
        throw new Error('未知命令 ' + command + '，请运行 ph --help');
    }
    await prepareData(paths, command === 'export');
    const store = openStore();
    try {
        switch (command) {
            case 'session': {
                const key = required(args[2], '会话名或 UUID');
                if (id === 'info' && args.length === 3) return store.sessionInfo(key);
                if (id === 'rename' && args.length === 4) return store.renameSession(key, required(args[3], '新别名'));
                if (id === 'rebuild' && args.length === 3) return store.rebuildSession(key);
                throw new Error('用法 ph session info|rebuild <会话> 或 ph session rename <会话> <新别名>');
            }
            case 'export': return exportSession(store, paths, args.slice(1));
            case 'import': return importSession(store, args.slice(1));
            case 'sessions': {
                const sessions = store.sessions();
                for (const session of sessions) {
                    if (session.pending && !activeApproval(store, session.id)) session.pending = 0;
                }
                return sessions;
            }
            case 'history': return store.getMessages(required(id, 'sessionId'));
            case 'events': return store.getEvents(required(id, 'runId'));
            case 'pending': return activeApproval(store, required(id, 'sessionId'));
            default: throw new Error(`未知命令 ${command}，请运行 ph --help`);
        }
    } finally {
        store.close();
    }
}

export async function main(args: string[]): Promise<void> {
    if (!args.length || ['-h', '--help', 'help'].includes(args[0] ?? '')) {
        console.log(help);
        return;
    }
    if (args[0] === '--version' || args[0] === '-v') {
        console.log(pkg.version);
        return;
    }
    try {
        const result = await execute(args);
        if (result !== undefined) console.log(JSON.stringify(result, null, 2));
    } catch (error) {
        console.error(error instanceof PendingApprovalError ? summary(error.sessionId, error.approval) : errorMessage(error));
        process.exitCode = 1;
    }
}
