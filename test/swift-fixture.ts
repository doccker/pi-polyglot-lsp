import { mkdirSync, mkdtempSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { LspClient, type LspClientOptions } from '../src/client.js';
import { LspServerManager } from '../src/server-manager.js';
import { dirs } from './support.js';

const FAKE_SERVER = fileURLToPath(new URL('./fake-sourcekit-server.mjs', import.meta.url));

export type FakeSyncMode = 'old' | 'new' | 'none' | 'hang' | 'hang-once';

/** SwiftPM 风格临时工作区 + 指向假 sourcekit-lsp 的 manager；同步请求记录在 sync_log。 */
export function create_swift_fixture(mode: FakeSyncMode = 'old', extra_args: string[] = []) {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'swift-fake-')));
	dirs.push(root);
	writeFileSync(join(root, 'Package.swift'), '// swift-tools-version: 5.9\n');
	mkdirSync(join(root, 'Sources', 'App'), { recursive: true });
	const log = join(root, 'sync.log');
	const marker = join(root, 'dep.marker');
	const create_client = (options: LspClientOptions) =>
		new LspClient({
			...options,
			command: process.execPath,
			args: [FAKE_SERVER, `--mode=${mode}`, `--log=${log}`, `--marker=${marker}`, ...extra_args],
		});
	const manager = new LspServerManager({ cwd: () => root, create_client });
	const write_source = (name: string, text: string): string => {
		const path = join(root, 'Sources', 'App', name);
		writeFileSync(path, text);
		return path;
	};
	const sync_log = (): string[] => {
		try {
			return readFileSync(log, 'utf8').split('\n').filter(Boolean);
		} catch {
			return [];
		}
	};
	return { root, manager, write_source, sync_log, marker };
}
