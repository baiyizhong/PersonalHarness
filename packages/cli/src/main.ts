import path from 'node:path';
import { createHarness, loadConfig, describeModel, errorMessage, Store, ToolRegistry } from '@personal-harness/core';
import pkg from '../package.json' with { type: 'json' };

// Preserve v0.1 defaults even when ph is invoked from a different directory.
const root = path.resolve(import.meta.dirname, '../../..');
const help = `PersonalHarness ${pkg.version}

用法
  ph config                           查看生效的运行参数，不含凭据
  ph [--set key=value] run ...        临时覆盖参数，可重复指定
  ph model                            查看当前模型和接口域名
  ph tools                            列出工具及审批要求
  ph run <sessionId> "消息"           在指定会话中运行
  ph approve <runId> approve|deny     批准或拒绝一次工具调用
  ph sessions                         列出最近会话
  ph history <sessionId>              查看会话历史
  ph pending <sessionId>              查看最近一笔待审批操作
  ph events <runId>                   查看运行记录
  ph --version                        查看版本

示例
  ph run demo "计算 12*8"
  ph run demo "写入 hello.txt 内容为你好"
  ph pending demo

HARNESS_WORKSPACE 指定工作区，HARNESS_DB 指定 SQLite 文件。`;

function required(value: string | undefined, name: string): string {
    if (!value?.trim()) throw new Error(`缺少 ${name}`);
    return value;
}

async function execute(args: string[]) {
    const overrides = new Map<string, string>();
    while (args[0] === '--set') {
        const pair = args[1] ?? '';
        const split = pair.indexOf('=');
        if (split < 1) throw new Error('请使用 --set agent.maxSteps=4');
        overrides.set(pair.slice(0, split), pair.slice(split + 1));
        args = args.slice(2);
    }
    const [command, id, decision] = args;
    const config = () => loadConfig(process.env, undefined, overrides);
    if (command === 'config') return config().settings;
    if (command === 'model') return describeModel(config().provider());
    const dbFile = process.env.HARNESS_DB || path.join(root, 'data', 'harness.db');
    const workspace = process.env.HARNESS_WORKSPACE || path.join(root, 'workspace');
    if (command === 'tools') return new ToolRegistry(workspace, config().settings.tools).list();
    if (command === 'run' || command === 'approve') {
        const target = required(id, command === 'run' ? 'sessionId' : 'runId');
        const input = command === 'run' ? required(args.slice(2).join(' '), '消息') : required(decision, 'approve 或 deny');
        const app = createHarness({ dbFile, workspace, config: config() });
        try {
            return command === 'run' ? await app.runtime.run(target, input) : await app.runtime.approve(target, input);
        } finally {
            app.close();
        }
    }

    if (overrides.size) throw new Error('该命令不支持 --set');
    const store = new Store(dbFile);
    try {
        switch (command) {
            case 'sessions': return store.sessions();
            case 'history': return store.getMessages(required(id, 'sessionId'));
            case 'events': return store.getEvents(required(id, 'runId'));
            case 'pending': return store.getPendingApprovalForSession(required(id, 'sessionId'));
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
        console.log(JSON.stringify(await execute(args), null, 2));
    } catch (error) {
        console.error(errorMessage(error));
        process.exitCode = 1;
    }
}
