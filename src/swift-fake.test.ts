import { afterEach, describe, expect, it } from 'vitest';
import { create_swift_fixture } from '../test/swift-fixture.js';
import { format_diagnostics } from './format.js';
import type { LspServerManager } from './server-manager.js';

let manager: LspServerManager | undefined;
afterEach(async () => {
	await manager?.clear_language_state();
	manager = undefined;
});

async function diagnostics_of(fixture: ReturnType<typeof create_swift_fixture>, file: string) {
	const resolved = await fixture.manager.resolve_file_state(file);
	if (!resolved.ok) throw new Error(resolved.error.message);
	try {
		const { client } = resolved.result.state;
		return format_diagnostics(file, await client.wait_for_diagnostics(resolved.result.uri, 1500));
	} finally {
		await fixture.manager.release_file_state(resolved.result);
	}
}

describe('Swift 冷启动（假 sourcekit-lsp）', () => {
	it('首次查询含错文件即报出 1 条错误', async () => {
		const fixture = create_swift_fixture('old');
		manager = fixture.manager;
		const file = fixture.write_source('main.swift', 'BAD\n');
		const text = await diagnostics_of(fixture, file);
		expect(text).toContain('1 diagnostic(s)');
		expect(text).toContain('bad');
	}, 20_000);

	it('服务器只认新方法名时仍然正确', async () => {
		const fixture = create_swift_fixture('new');
		manager = fixture.manager;
		const file = fixture.write_source('main.swift', 'BAD\n');
		expect(await diagnostics_of(fixture, file)).toContain('1 diagnostic(s)');
		expect(fixture.sync_log()).toEqual(['workspace/synchronize', 'sourcekit/workspace/synchronize']);
	}, 20_000);

	it('就绪只做一次：连续两次查询与并发首批查询都只发 1 次同步', async () => {
		const sequential = create_swift_fixture('old');
		manager = sequential.manager;
		const file = sequential.write_source('main.swift', 'BAD\n');
		await diagnostics_of(sequential, file);
		await diagnostics_of(sequential, file);
		expect(sequential.sync_log()).toEqual(['workspace/synchronize']);
		await sequential.manager.clear_language_state();

		const concurrent = create_swift_fixture('old');
		manager = concurrent.manager;
		const a = concurrent.write_source('a.swift', 'BAD\n');
		const b = concurrent.write_source('b.swift', 'let x = 1\n');
		const [text_a, text_b] = await Promise.all([diagnostics_of(concurrent, a), diagnostics_of(concurrent, b)]);
		expect(text_a).toContain('1 diagnostic(s)');
		expect(text_b).toContain('no diagnostics');
		expect(concurrent.sync_log()).toEqual(['workspace/synchronize']);
	}, 30_000);
});
