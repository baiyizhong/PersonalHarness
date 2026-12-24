import { configuredModel } from './config.ts';
export * from './config.ts';
import { HarnessRuntime, type RuntimeOptions } from './runtime.ts';
import { Store } from './store.ts';
import { ToolRegistry } from './tools.ts';
import type { Provider } from './types.ts';

export * from './types.ts';
export * from './model.ts';
export * from './policy.ts';
export * from './runtime.ts';
export * from './store.ts';
export * from './tools.ts';

export interface HarnessOptions extends Pick<RuntimeOptions, 'policy' | 'maxSteps' | 'maxToolCalls' | 'approvalTtlMs'> {
    dbFile: string;
    workspace: string;
    model?: Provider;
}

/** Each caller owns its SQLite connection and closes it after the last command. */
export function createHarness({ dbFile, workspace, model = configuredModel(), ...options }: HarnessOptions) {
    const registry = new ToolRegistry(workspace);
    const store = new Store(dbFile);
    const runtime = new HarnessRuntime({ ...options, store, model, registry });
    return { store, registry, runtime, close: () => store.close() };
}
