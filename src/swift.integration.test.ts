// 真实 sourcekit-lsp 集成测试：默认跳过。
// 沙箱里嵌套 sandbox-exec 会让 sourcekit-lsp 挂起到超时，只能在沙箱外运行：
//   POLYGLOT_SWIFT_INTEGRATION=1 npx vitest run src/swift.integration.test.ts
import { spawnSync } from 'node:child_process';
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	realpathSync,
	writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { create_test_lsp_extension, dirs } from '../test/support.js';

function on_path(command: string): boolean {
	return spawnSync('which', [command]).status === 0;
}

const enabled =
	process.env.POLYGLOT_SWIFT_INTEGRATION === '1' &&
	on_path('sourcekit-lsp') &&
	on_path('swift');

const PACKAGE_SWIFT = `// swift-tools-version: 5.9
import PackageDescription
let package = Package(
    name: "pkg",
    targets: [
        .target(name: "Core"),
        .executableTarget(name: "App", dependencies: ["Core"]),
    ]
)
`;
const GREETER = `public struct Greeter {
    public init() {}
    /// Returns a greeting.
    public func greet() -> String { "hi" }
}
`;
const UTIL = `public func probeUniqueHelper() -> Int { 1 }
public func useHelperA() -> Int { probeUniqueHelper() }
public func useHelperB() -> Int { probeUniqueHelper() + 1 }
`;
const MAIN = `import Core
let g = Greeter()
print(g.greet())
let n: Int = g.greet()
`;

function create_package(): { root: string; files: Record<string, string> } {
	const root = realpathSync(mkdtempSync(join(tmpdir(), 'swift-it-')));
	dirs.push(root);
	const files = {
		main: join(root, 'Sources', 'App', 'main.swift'),
		greeter: join(root, 'Sources', 'Core', 'Greeter.swift'),
		util: join(root, 'Sources', 'Core', 'Util.swift'),
	};
	mkdirSync(join(root, 'Sources', 'App'), { recursive: true });
	mkdirSync(join(root, 'Sources', 'Core'), { recursive: true });
	writeFileSync(join(root, 'Package.swift'), PACKAGE_SWIFT);
	writeFileSync(files.main, MAIN);
	writeFileSync(files.greeter, GREETER);
	writeFileSync(files.util, UTIL);
	return { root, files };
}

/** 编译器真值：swift build 输出里的 `路径:行:列: error:`，归一成「文件:行」集合。 */
function compiler_errors(root: string): Set<string> {
	const build = spawnSync('swift', ['build'], { cwd: root, encoding: 'utf8' });
	const output = `${build.stdout}\n${build.stderr}`;
	const errors = new Set<string>();
	for (const match of output.matchAll(/^(.+?):(\d+):\d+: error:/gm)) {
		errors.add(`${realpathSync(match[1])}:${match[2]}`);
	}
	return errors;
}

function error_lines(text: string, file: string): string[] {
	return [...text.matchAll(/^\s+(\d+):\d+ error/gm)].map((m) => `${file}:${m[1]}`);
}

function whole_word_count(files: string[], word: string): number {
	const pattern = new RegExp(`\\b${word}\\b`, 'g');
	return files.reduce(
		(sum, file) => sum + (readFileSync(file, 'utf8').match(pattern)?.length ?? 0),
		0,
	);
}

type ToolResult = { content: Array<{ text: string }> };

describe.skipIf(!enabled)('真实 sourcekit-lsp 集成', () => {
	let cleanup: (() => Promise<void>) | undefined;
	afterEach(async () => {
		await cleanup?.();
		cleanup = undefined;
	});

	it('全新启动后诊断与编译器一致，引用条数与整词计数一致', async () => {
		const { root, files } = create_package();
		const truth = compiler_errors(root);
		expect(truth.size).toBeGreaterThan(0);

		const { tools, events } = await create_test_lsp_extension();
		cleanup = async () => {
			await events.get('session_shutdown')();
		};
		const run = async (name: string, params: object): Promise<string> => {
			const result = (await tools.get(name).execute('id', params, undefined, undefined, {
				hasUI: false,
				ui: { select: async () => undefined },
			})) as ToolResult;
			return result.content[0].text;
		};

		const main_text = await run('lsp_diagnostics', { file: files.main });
		const util_text = await run('lsp_diagnostics', { file: files.util });
		const ours = new Set([
			...error_lines(main_text, files.main),
			...error_lines(util_text, files.util),
		]);
		expect([...ours].sort()).toEqual([...truth].sort());
		// “确认无诊断”而不是“没拿到结果”：未就绪/拉取失败会输出 unavailable
		expect(util_text).toContain('no diagnostics');
		expect(util_text).not.toContain('unavailable');
		expect(main_text).not.toContain('unavailable');
		expect(error_lines(util_text, files.util)).toHaveLength(0);

		const declaration_column = UTIL.indexOf('probeUniqueHelper');
		const references = await run('lsp_references', {
			file: files.util,
			line: 0,
			character: declaration_column,
			include_declaration: true,
		});
		const reference_count = references.split('\n').filter((line) => /:\d+:\d+$/.test(line)).length;
		const expected = whole_word_count(Object.values(files), 'probeUniqueHelper');
		expect(expected).toBe(3);
		expect(reference_count).toBe(expected);
	}, 120_000);
});
