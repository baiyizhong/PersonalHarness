import { initializeProject, locateProject, migrateExports } from './projects.ts';
import { existsSync, realpathSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { snapshot } from '@personal-harness/core';

// Resolve existing ancestors too, so a new workspace under a symlink keeps its ID after creation.
function canonical(file: string): string {
    const parent = path.dirname(file);
    if (existsSync(file) || parent === file) return realpathSync(file);
    return path.join(canonical(parent), path.basename(file));
}

export function dataPaths(root: string, env = process.env, home = homedir()) {
    const userDir = path.join(home, '.personalharness');
    const original = path.join(root, 'workspace');
    const workspace = canonical(path.resolve(env.HARNESS_WORKSPACE || original));
    const isDefault = workspace === canonical(original);
    const metadata = locateProject(userDir, workspace, isDefault);
    const { id: project, projectDir } = metadata;
    const override = env.HARNESS_DB;
    const custom = Boolean(override);
    const dbFile = override === ':memory:' ? override
        : override ? path.resolve(override) : path.join(projectDir, 'harness.db');
    // The per-workspace snapshot can be newer than the preserved repository database.
    const previous = path.join(userDir, 'data', project, 'harness.db');
    const legacy = path.join(root, 'data', 'harness.db');
    const migrationSource = custom || existsSync(dbFile) ? null
        : existsSync(previous) ? previous : isDefault && existsSync(legacy) ? legacy : null;
    return {
        userDir, project, projectDir, name: metadata.name, workspace, dbFile, custom, migrationSource,
        sessionsDir: custom ? dbFile + '.sessions' : path.join(projectDir, 'sessions'),
        exportsDir: path.join(projectDir, 'exports'),
        backupsDir: path.join(projectDir, 'backups'),
        memoryDir: path.join(projectDir, 'memory'),
    };
}

export type Paths = ReturnType<typeof dataPaths>;

export async function prepareData(paths: Paths, needProject = false) {
    if (paths.custom && !needProject) return;
    const { project: id, projectDir, name, workspace } = paths;
    await initializeProject(paths.userDir, { id, name, workspace, projectDir }, paths.migrationSource);
    await migrateExports(paths.userDir, id, projectDir);
}

export async function dataCommand(paths: Paths, args: string[]) {
    const [command, file, target] = args;
    if (!command) return paths;
    if (command === 'migrate' && args.length === 1) {
        await prepareData(paths, true);
        return { projectDir: paths.projectDir, dbFile: paths.dbFile, migratedFrom: paths.migrationSource };
    }
    if (paths.dbFile === ':memory:') throw new Error('内存数据库不支持文件备份与恢复');
    if (command === 'backup' && args.length <= 2) {
        const destination = file ? path.resolve(file) : path.join(paths.backupsDir, Date.now() + '.db');
        if (!file) await prepareData(paths, true);
        const source = file && paths.migrationSource ? paths.migrationSource : paths.dbFile;
        await snapshot(source, destination);
        return { source, backup: destination };
    }
    if (command === 'restore' && file && args.length <= 3) {
        const destination = target ? path.resolve(target) : paths.dbFile;
        if (paths.migrationSource && destination === paths.dbFile) throw new Error('存在待迁移旧库，请指定新的恢复目标');
        if (destination === paths.dbFile) await prepareData(paths);
        await snapshot(path.resolve(file), destination);
        return { restored: destination };
    }
    throw new Error('用法 ph data [migrate | backup [文件] | restore <备份> [新库]]');
}
