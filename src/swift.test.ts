import type { ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { create_swift_fixture, type FakeSyncMode } from '../test/swift-fixture.js';
import { create_test_pi } from '../test/support.js';
import { register_auto_diagnostics } from './auto-diagnostics.js';
import { get_registry } from './registry.js';
import type { LspServerManager } from './server-manager.js';
import { find_workspace_root } from './servers.js';
import { swift_readiness, swift_settings } from './swift.js';
import { swift_build_context, type SwiftProbeFs } from './swift-project.js';
import { register_lsp_tools } from './tools.js';
import { LspStatus } from './ui.js';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));
const default_sync_timeout = swift_settings.sync_timeout_ms;

let manager: LspServerManager | undefined;
beforeEach(() => {
	swift_settings.sync_timeout_ms = default_sync_timeout;
});
afterEach(async () => {
	swift_settings.sync_timeout_ms = default_sync_timeout;
	await manager?.clear_language_state();
	manager = undefined;
});

const ctx = { hasUI: false, ui: { select: async () => undefined } };

function setup(mode: FakeSyncMode, sync_timeout_ms?: number, extra_args: string[] = []) {
	if (sync_timeout_ms !== undefined) swift_settings.sync_timeout_ms = sync_timeout_ms;
	const fixture = create_swift_fixture(mode, extra_args);
	manager = fixture.manager;
	const { pi, tools } = create_test_pi();
	register_lsp_tools(pi, fixture.manager);
	const run = async (name: string, params: object): Promise<string> => {
		const result = await tools.get(name).execute('id', params, undefined, undefined, ctx);
		return (result as { content: Array<{ text: string }> }).content[0].text;
	};
	return { ...fixture, run };
}

function auto_diagnostics(fixture: ReturnType<typeof create_swift_fixture>, file: string) {
	let handler: Function = () => undefined;
	const pi = { on: (_name: string, fn: Function) => (handler = fn) } as unknown as ExtensionAPI;
	register_auto_diagnostics(pi, fixture.manager, new LspStatus(fixture.manager));
	const set_status = () => undefined;
	const hook_ctx = { hasUI: false, ui: { setStatus: set_status } };
	return (call: string) =>
		handler(
			{ toolName: 'edit', toolCallId: call, isError: false, input: { path: file }, content: [{ type: 'text', text: 'ok' }] },
			hook_ctx,
		) as Promise<{ content: Array<{ text: string }> } | undefined>;
}

const MISLEADING = /no diagnostics|no errors/i;

describe('Swift 三态结果', () => {
	for (const [label, mode, timeout] of [
		['两个同步方法名都不认', 'none', undefined],
		['同步永不返回', 'hang', 300],
	] as const) {
		it(`${label}：显式诊断返回未就绪说明，引用带索引提示`, async () => {
			const t = setup(mode, timeout);
			const file = t.write_source('main.swift', 'BAD\n');
			const diagnostics = await t.run('lsp_diagnostics', { file });
			expect(diagnostics).toContain('diagnostics unavailable');
			expect(diagnostics).toContain('not ready');
			expect(diagnostics).toContain('Retry later');
			expect(diagnostics).not.toMatch(MISLEADING);

			const many = await t.run('lsp_diagnostics_many', { files: [file] });
			expect(many).toContain('diagnostics unavailable');
			expect(many).toContain('1 error(s)');
			expect(many).not.toMatch(MISLEADING);

			const references = await t.run('lsp_references', { file, line: 0, character: 0 });
			expect(references).toContain('the index may be incomplete');
		}, 20_000);
	}

	it('同步成功后显式诊断返回真实结果，引用不带提示', async () => {
		const t = setup('old');
		const file = t.write_source('main.swift', 'BAD\n');
		expect(await t.run('lsp_diagnostics', { file })).toContain('1 diagnostic(s)');
		const references = await t.run('lsp_references', { file, line: 0, character: 0 });
		expect(references).not.toContain('incomplete');
		expect(references).toContain(':1:1');
	}, 20_000);

	it('拉取失败（服务器中途退出）时说明请求失败而不是报告干净', async () => {
		const t = setup('old');
		const file = t.write_source('main.swift', 'BAD\n');
		await t.run('lsp_diagnostics', { file });
		const state = [...t.manager.clients_by_server.values()][0];
		await state.client.stop();
		const text = await t.run('lsp_diagnostics', { file });
		expect(text).not.toMatch(MISLEADING);
		expect(text).toMatch(/unavailable|Failed|failed|not connected|closed/);
	}, 20_000);
});

describe('Swift 自动诊断', () => {
	it('未就绪不追加', async () => {
		const t = setup('hang', 200);
		const file = t.write_source('main.swift', 'BAD\n');
		const fire = auto_diagnostics(t, file);
		expect(await fire('a1')).toBeUndefined();
		await sleep(700);
		expect(await fire('a2')).toBeUndefined();
	}, 20_000);

	it('就绪后追加且内容正确；就绪前的预热不等待', async () => {
		const t = setup('old');
		const file = t.write_source('main.swift', 'BAD\n');
		const fire = auto_diagnostics(t, file);
		expect(await fire('b1')).toBeUndefined();
		for (let i = 0; i < 100; i++) {
			const state = [...t.manager.clients_by_server.values()][0];
			if (state && swift_readiness(state.client) === 'ready') break;
			await sleep(50);
		}
		const result = await fire('b2');
		expect(result?.content.at(-1)?.text).toMatch(/^LSP diagnostics \(auto\): 1 error\n {2}1:1 bad$/);
	}, 20_000);

	it('Xcode 工程无构建配置：不追加、不预热', async () => {
		const t = setup('old');
		make_xcode_fixture(t.root);
		const file = t.write_source('V.swift', 'BAD\n');
		const fire = auto_diagnostics(t, file);
		expect(await fire('c1')).toBeUndefined();
		await sleep(200);
		expect(t.manager.clients_by_server.size).toBe(0);
	}, 20_000);
});

describe('Swift Xcode 工程（无构建配置）', () => {
	it('显式诊断返回指引且不启动服务器；引用等仍可用', async () => {
		const t = setup('old');
		make_xcode_fixture(t.root);
		const file = t.write_source('V.swift', 'BAD\n');
		const text = await t.run('lsp_diagnostics', { file });
		expect(text).toContain('xcode-build-server');
		expect(text).toContain('buildServer.json');
		expect(text).not.toMatch(MISLEADING);
		expect(t.manager.clients_by_server.size).toBe(0);
		expect(await t.run('lsp_diagnostics_many', { files: [file] })).toContain('xcode-build-server');

		const references = await t.run('lsp_references', { file, line: 0, character: 0 });
		expect(references).toContain(':1:1');
	}, 20_000);
});

/** 把夹具改成「只有 .xcodeproj、没有 Package.swift」（无构建配置的 Xcode 工程）。 */
function make_xcode_fixture(root: string): void {
	rmSync(join(root, 'Package.swift'), { force: true });
	mkdirSync(join(root, 'App.xcodeproj'), { recursive: true });
}

/** layout 的名字以 `/` 结尾表示目录（如 `.bsp/`），否则是普通文件。 */
function virtual_fs(layout: Record<string, string[]>): SwiftProbeFs {
	const dirs = new Set(Object.keys(layout));
	const children = Object.entries(layout).flatMap(([dir, names]) =>
		names.map((name) => ({ path: join(dir, name.replace(/\/$/, '')), is_dir: name.endsWith('/') })),
	);
	return {
		exists: (path) => dirs.has(path) || children.some((child) => child.path === path),
		is_dir: (path) => dirs.has(path) || children.some((child) => child.path === path && child.is_dir),
		entries: (dir) => (layout[dir] ?? []).map((name) => name.replace(/\/$/, '')),
	};
}

describe('swift_build_context（7 行样例）', () => {
	const cases: Array<[string, Record<string, string[]>, string, string]> = [
		['SwiftPM 包', { '/repo': ['.git', 'Package.swift'] }, '/repo/Sources/A/a.swift', 'configured'],
		['Xcode 工程无构建配置', { '/repo': ['.git', 'App.xcodeproj'] }, '/repo/App/V.swift', 'xcode_without_build_config'],
		[
			'Xcode 工程 + buildServer.json',
			{ '/repo': ['.git', 'App.xcodeproj', 'buildServer.json'] },
			'/repo/App/V.swift',
			'configured',
		],
		[
			'Xcode 工程内的子包',
			{ '/repo': ['.git', 'App.xcodeproj'], '/repo/Pkgs/Foo': ['Package.swift'] },
			'/repo/Pkgs/Foo/Sources/Foo/f.swift',
			'configured',
		],
		[
			'Xcode 工程内的子包之外的文件',
			{ '/repo': ['.git', 'App.xcodeproj'], '/repo/Pkgs/Foo': ['Package.swift'] },
			'/repo/App/V.swift',
			'xcode_without_build_config',
		],
		['孤立文件', { '/repo': ['.git'] }, '/repo/scripts/one.swift', 'isolated'],
		[
			'不越过 .git',
			{ '/outer': ['App.xcodeproj'], '/outer/repo': ['.git'] },
			'/outer/repo/x.swift',
			'isolated',
		],
	];
	for (const [label, layout, file, expected] of cases) {
		it(label, () => {
			expect(swift_build_context(file, virtual_fs(layout))).toBe(expected);
		});
	}

	it('compile_flags.txt / .bsp 也算构建配置', () => {
		expect(swift_build_context('/r/a.swift', virtual_fs({ '/r': ['A.xcworkspace', 'compile_flags.txt'] }))).toBe('configured');
		expect(swift_build_context('/r/a.swift', virtual_fs({ '/r': ['A.xcworkspace', '.bsp/'] }))).toBe('configured');
	});

	it('.bsp 是普通文件不算构建配置', () => {
		const fs = virtual_fs({ '/repo': ['.git/', 'App.xcodeproj/', '.bsp'] });
		expect(swift_build_context('/repo/App/V.swift', fs)).toBe('xcode_without_build_config');
	});
});

describe('Swift 注册与工作区根', () => {
	it('.swift 映射到 swift，命令为 sourcekit-lsp', () => {
		const registry = get_registry({ languages: {} });
		expect(registry.extension_languages['.swift']).toBe('swift');
		expect(registry.servers.swift.command).toBe('sourcekit-lsp');
	});

	it('Package.swift 作为工作区根标记', () => {
		const t = create_swift_fixture();
		const nested = join(t.root, 'Sources', 'Core');
		mkdirSync(nested, { recursive: true });
		expect(find_workspace_root(join(nested, 'a.swift'), '/nonexistent', 'swift')).toBe(t.root);
	});

	it('Package.swift 只影响 Swift 的根，不影响其他语言', () => {
		const t = create_swift_fixture();
		const native = join(t.root, 'native');
		const sources = join(native, 'Sources', 'A');
		mkdirSync(sources, { recursive: true });
		writeFileSync(join(t.root, '.git'), 'gitdir: elsewhere\n');
		rmSync(join(t.root, 'Package.swift'));
		writeFileSync(join(native, 'Package.swift'), '// swift-tools-version: 5.9\n');
		expect(find_workspace_root(join(native, 'script.py'), '/nonexistent', 'python')).toBe(t.root);
		expect(find_workspace_root(join(sources, 'a.swift'), '/nonexistent', 'swift')).toBe(native);
	});
});

async function wait_ready(t: ReturnType<typeof create_swift_fixture>): Promise<void> {
	for (let i = 0; i < 100; i++) {
		const state = [...t.manager.clients_by_server.values()][0];
		if (state && swift_readiness(state.client) === 'ready') return;
		await sleep(50);
	}
}

function active_requests(t: ReturnType<typeof create_swift_fixture>): number {
	return [...t.manager.clients_by_server.values()].reduce((sum, state) => sum + state.active_request_count, 0);
}

describe('无效拉取响应不算干净', () => {
	it('拉取返回 null：单文件、批量、自动诊断都不输出干净结论', async () => {
		const t = setup('old', undefined, ['--pull=null']);
		const file = t.write_source('main.swift', 'let x = 1\n');
		const single = await t.run('lsp_diagnostics', { file });
		expect(single).toContain('diagnostics unavailable');
		expect(single).toContain('invalid textDocument/diagnostic response');
		expect(single).not.toMatch(MISLEADING);

		const many = await t.run('lsp_diagnostics_many', { files: [file] });
		expect(many).toContain('1 error(s)');
		expect(many).toContain('diagnostics unavailable');
		expect(many).not.toMatch(/no diagnostics|no errors|clean$/im);

		await wait_ready(t);
		expect(await auto_diagnostics(t, file)('n1')).toBeUndefined();
	}, 20_000);

	it('单文件不可用时 details.ok 为 false', async () => {
		const t = setup('none');
		const file = t.write_source('main.swift', 'BAD\n');
		const { pi, tools } = create_test_pi();
		register_lsp_tools(pi, t.manager);
		const result = (await tools.get('lsp_diagnostics').execute('id', { file }, undefined, undefined, ctx)) as {
			details: { ok: boolean };
		};
		expect(result.details.ok).toBe(false);
	}, 20_000);
});

describe('请求途中服务器退出', () => {
	it('单文件、批量返回 unavailable 说明而不是抛错，活跃计数归还，自动诊断不抛错', async () => {
		const t = setup('old', undefined, ['--pull=exit']);
		const file = t.write_source('main.swift', 'BAD\n');
		const single = await t.run('lsp_diagnostics', { file });
		expect(single).toContain('diagnostics unavailable');
		expect(single).not.toContain('not connected');
		expect(single).not.toMatch(MISLEADING);
		expect(active_requests(t)).toBe(0);

		const fresh = setup('old', undefined, ['--pull=exit']);
		const other = fresh.write_source('main.swift', 'BAD\n');
		const many = await fresh.run('lsp_diagnostics_many', { files: [other] });
		expect(many).toContain('diagnostics unavailable');
		expect(many).not.toContain('not connected');
		expect(active_requests(fresh)).toBe(0);

		const auto = setup('old', undefined, ['--pull=exit']);
		const third = auto.write_source('main.swift', 'BAD\n');
		const fire = auto_diagnostics(auto, third);
		expect(await fire('x0')).toBeUndefined();
		await wait_ready(auto);
		expect(await fire('x1')).toBeUndefined();
		expect(active_requests(auto)).toBe(0);
	}, 30_000);
});

describe('强制拉取不走客户端缓存', () => {
	it('文件被引用请求持有时，依赖变化后再诊断拿到新结果', async () => {
		const t = setup('old');
		const file = t.write_source('A.swift', 'let a = 1\n');
		const held = await t.manager.resolve_file_state(file);
		if (!held.ok) throw new Error(held.error.message);
		try {
			expect(await t.run('lsp_diagnostics', { file })).toContain('no diagnostics');
			writeFileSync(t.marker, 'changed');
			const again = await t.run('lsp_diagnostics', { file });
			expect(again).toContain('1 diagnostic(s)');
			expect(again).toContain('dependency changed');
		} finally {
			await t.manager.release_file_state(held.result);
		}
	}, 20_000);
});

describe('同步超时后重试', () => {
	it('第一次同步超时，第二次查询重新同步并拿到正确诊断', async () => {
		const t = setup('hang-once', 300);
		const file = t.write_source('main.swift', 'BAD\n');
		const first = await t.run('lsp_diagnostics', { file });
		expect(first).toContain('diagnostics unavailable');
		expect(first).toContain('/lsp restart swift');
		expect(first).not.toMatch(MISLEADING);
		expect(t.sync_log()).toEqual(['workspace/synchronize']);
		const second = await t.run('lsp_diagnostics', { file });
		expect(second).toContain('1 diagnostic(s)');
		expect(t.sync_log()).toEqual(['workspace/synchronize', 'workspace/synchronize']);
		await t.run('lsp_diagnostics', { file });
		expect(t.sync_log()).toHaveLength(2);
	}, 20_000);

	it('并发的两次重试只发一次同步', async () => {
		const t = setup('hang-once', 300);
		const a = t.write_source('a.swift', 'BAD\n');
		const b = t.write_source('b.swift', 'let x = 1\n');
		await t.run('lsp_diagnostics', { file: a });
		const [text_a, text_b] = await Promise.all([
			t.run('lsp_diagnostics', { file: a }),
			t.run('lsp_diagnostics', { file: b }),
		]);
		expect(text_a).toContain('1 diagnostic(s)');
		expect(text_b).toContain('no diagnostics');
		expect(t.sync_log()).toHaveLength(2);
	}, 20_000);

	it('两个同步方法名都不认（unavailable）不重试', async () => {
		const t = setup('none');
		const file = t.write_source('main.swift', 'BAD\n');
		await t.run('lsp_diagnostics', { file });
		await t.run('lsp_diagnostics', { file });
		expect(t.sync_log()).toEqual(['workspace/synchronize', 'sourcekit/workspace/synchronize']);
	}, 20_000);
});
