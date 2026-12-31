import type { Registry, Tool, ToolSpec } from './types.ts';
import { mkdirSync, realpathSync } from 'node:fs';
import path from 'node:path';
import { defaults, type Settings } from '../config/settings.ts';
import { calculatorTool } from './calculator.ts';
import { commandTool, runReadonlyCommand } from './command.ts';
import { fileTools, safePath } from './file.ts';

export class ToolRegistry implements Registry {
    readonly workspace: string;
    private readonly tools = new Map<string, Tool>();

    private readonly limits: Settings['tools'];

    constructor(workspace: string, limits = defaults.tools) {
        this.limits = limits;
        mkdirSync(path.resolve(workspace), { recursive: true });
        this.workspace = realpathSync(path.resolve(workspace));
        this.registerBuiltins();
    }

    register(tool: Tool) {
        this.tools.set(tool.id, tool);
        return tool;
    }

    get(id: string) {
        return this.tools.get(id) ?? null;
    }

    list(): ToolSpec[] {
        return [...this.tools.values()].map(({ id, description, risk, requiresApproval, schema }) => ({
            id, description, risk, requiresApproval, schema,
        }));
    }

    registerBuiltins() {
        for (const tool of fileTools(this.workspace, this.limits.file.maxBytes, path => this.safePath(path))) {
            this.register(tool);
        }
        this.register(calculatorTool());
        this.register(commandTool((command, signal) => this.runReadonlyCommand(command, signal)));
    }

    safePath(requestedPath: unknown) {
        return safePath(this.workspace, requestedPath);
    }

    runReadonlyCommand(command: string, signal?: AbortSignal) {
        return runReadonlyCommand(this.workspace, this.limits.command, command, signal);
    }
}
