import { createHash } from 'node:crypto';
import {
    chmodSync, constants, copyFileSync, createReadStream, existsSync, linkSync, lstatSync, mkdirSync, mkdtempSync,
    readdirSync, readFileSync, renameSync, unlinkSync, rmSync, writeFileSync,
} from 'node:fs';
import path from 'node:path';
import { snapshot } from '@personal-harness/core';

export interface Project {
    id: string;
    name: string;
    workspace: string;
    projectDir: string;
}

function workspaceId(workspace: string) {
    return createHash('sha256').update(workspace).digest('hex').slice(0, 24);
}

function directory(dir: string) {
    const stat = lstatSync(dir, { throwIfNoEntry: false });
    if (!stat) return false;
    if (!stat.isDirectory()) throw new Error('项目路径必须是普通目录 ' + dir);
    return true;
}

function readProject(projectDir: string): Project {
    const file = path.join(projectDir, 'project.json');
    if (!lstatSync(file, { throwIfNoEntry: false })?.isFile()) throw new Error('项目缺少有效元数据 ' + projectDir);
    const data = JSON.parse(readFileSync(file, 'utf8'));
    if (typeof data?.name !== 'string' || typeof data.workspace !== 'string' ||
        !path.isAbsolute(data.workspace) || data.id !== workspaceId(data.workspace)) {
        throw new Error('项目元数据与工作区不匹配 ' + projectDir);
    }
    return { id: data.id, name: data.name, workspace: data.workspace, projectDir };
}

export function listProjects(userDir: string) {
    const dir = path.join(userDir, 'projects');
    if (!directory(dir)) return [];
    return readdirSync(dir, { withFileTypes: true })
        .filter(entry => entry.isDirectory() && !entry.name.startsWith('.') &&
            existsSync(path.join(dir, entry.name, 'project.json')))
        .map(entry => readProject(path.join(dir, entry.name)))
        .sort((a, b) => a.projectDir.localeCompare(b.projectDir));
}

export function locateProject(userDir: string, workspace: string, defaultWorkspace: boolean): Project {
    const id = workspaceId(workspace);
    const name = path.basename(defaultWorkspace ? path.dirname(workspace) : workspace) || 'workspace';
    const slug = Array.from(name.replace(/[^\p{L}\p{N}._-]/gu, '_').replace(/^\.+/, '')).slice(0, 48).join('') || 'workspace';
    const parent = path.join(userDir, 'projects');
    directory(parent);
    // A previous collision may already have forced a full-length suffix.
    const fallback = path.join(parent, slug + '-' + id);
    const suffixes = directory(fallback) ? [id, id.slice(0, 8)] : [id.slice(0, 8), id];
    for (const suffix of suffixes) {
        const projectDir = path.join(parent, slug + '-' + suffix);
        if (!directory(projectDir)) return { id, name, workspace, projectDir };
        const existing = readProject(projectDir);
        if (existing.id === id && existing.workspace === workspace) return existing;
    }
    throw new Error('项目目录冲突，未打开数据库');
}

const subdirs = ['sessions', 'exports', 'backups', 'memory'];

async function checksum(file: string) {
    const hash = createHash('sha256');
    for await (const chunk of createReadStream(file)) hash.update(chunk);
    return hash.digest('hex');
}

async function copyTree(source: string, target: string) {
    if (!directory(source)) return;
    for (const entry of readdirSync(source, { withFileTypes: true })) {
        const from = path.join(source, entry.name);
        const to = path.join(target, entry.name);
        if (entry.isDirectory()) {
            mkdirSync(to, { mode: 0o700 });
            await copyTree(from, to);
        } else if (entry.isFile()) {
            copyFileSync(from, to, constants.COPYFILE_EXCL);
            chmodSync(to, 0o600);
            if (await checksum(from) !== await checksum(to)) throw new Error('归档校验失败 ' + from);
        } else {
            throw new Error('迁移不支持符号链接或特殊文件 ' + from);
        }
    }
}

// Stage the entire project beside the final path. A failed copy leaves no half-migrated project.
export async function initializeProject(userDir: string, project: Project, source: string | null) {
    const { id, name, workspace, projectDir } = project;
    if (directory(projectDir)) {
        const existing = readProject(projectDir);
        if (existing.workspace !== workspace || existing.id !== id) throw new Error('项目目录已被其他工作区使用');
        for (const dir of subdirs) directory(path.join(projectDir, dir));
        const dbFile = path.join(projectDir, 'harness.db');
        const file = lstatSync(dbFile, { throwIfNoEntry: false });
        if (file && !file.isFile()) throw new Error('项目数据库必须是普通文件');
        if (source && !file) await snapshot(source, dbFile, { compareSource: true });
        return;
    }
    const parent = path.dirname(projectDir);
    mkdirSync(parent, { recursive: true, mode: 0o700 });
    const staging = mkdtempSync(path.join(parent, '.migrate-'));
    try {
        for (const dir of subdirs) {
            const target = path.join(staging, dir);
            mkdirSync(target, { mode: 0o700 });
            const legacy = path.join(userDir, dir);
            if (directory(legacy)) await copyTree(path.join(legacy, id), target);
        }
        if (source) await snapshot(source, path.join(staging, 'harness.db'), { compareSource: true });
        writeFileSync(path.join(staging, 'project.json'), JSON.stringify({ id, name, workspace }, null, 2) + '\n',
            { mode: 0o600, flag: 'wx' });
        renameSync(staging, projectDir);
    } finally {
        rmSync(staging, { recursive: true, force: true });
    }
}

// v0.2.4 exports ended in a random UUID. Keep that opaque suffix, including for copies
// left in the earlier sessions/<project> tree. Never classify a v2 UUID transcript as an export.
export async function migrateExports(userDir: string, id: string, projectDir: string) {
    const dest = path.join(projectDir, 'exports');
    if (!directory(dest)) mkdirSync(dest, { mode: 0o700 });
    const folders = [path.join(projectDir, 'sessions')];
    const legacy = path.join(userDir, 'sessions');
    if (directory(legacy)) folders.push(path.join(legacy, id));
    for (const dir of folders) {
        if (!directory(dir)) continue;
        for (const name of readdirSync(dir)) {
            const match = /^[a-zA-Z0-9_-]{1,48}-([a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}\.(?:jsonl|md))$/.exec(name);
            if (!match) continue;
            const from = path.join(dir, name);
            const to = path.join(dest, match[1]!);
            if (!lstatSync(from).isFile()) throw new Error('旧导出必须是普通文件');
            if (!existsSync(to)) {
                const stage = mkdtempSync(path.join(dest, '.import-'));
                try {
                    const temp = path.join(stage, match[1]!);
                    copyFileSync(from, temp, constants.COPYFILE_EXCL);
                    chmodSync(temp, 0o600);
                    if (await checksum(from) !== await checksum(temp)) throw new Error('旧导出校验失败');
                    linkSync(temp, to);
                } finally {
                    rmSync(stage, { recursive: true, force: true });
                }
            }
            if (!lstatSync(to).isFile() || await checksum(from) !== await checksum(to)) {
                throw new Error('同一导出 ID 存在不同内容，原文件已保留');
            }
            unlinkSync(from);
        }
    }
}
