import { existsSync, readdirSync, statSync } from 'node:fs';
import { dirname, join } from 'node:path';

/**
 * configured：有构建配置（SwiftPM 或 build server 配置）；
 * xcode_without_build_config：只有 .xcodeproj / .xcworkspace，sourcekit-lsp 看不到构建设置，诊断会报假错误；
 * isolated：孤立文件，照常处理。
 */
export type SwiftBuildContext = 'configured' | 'xcode_without_build_config' | 'isolated';

export interface SwiftProbeFs {
	exists(path: string): boolean;
	is_dir(path: string): boolean;
	entries(dir: string): string[];
}

const BUILD_CONFIG_MARKERS = ['Package.swift', 'buildServer.json', 'compile_commands.json', 'compile_flags.txt'];
/** BSP 连接配置目录：必须是目录，同名普通文件不算 */
const BUILD_CONFIG_DIR = '.bsp';

const real_fs: SwiftProbeFs = {
	exists: existsSync,
	is_dir(path) {
		try {
			return statSync(path).isDirectory();
		} catch {
			return false;
		}
	},
	entries(dir) {
		try {
			return readdirSync(dir);
		} catch {
			return [];
		}
	},
};

/**
 * 从文件所在目录向上扫描到含 `.git` 的目录（含）为止，没有 `.git` 就到根：
 * 途经任一目录有构建配置标记 → configured；否则有 Xcode 工程 → xcode_without_build_config；否则 isolated。
 */
export function swift_build_context(file: string, fs: SwiftProbeFs = real_fs): SwiftBuildContext {
	let has_xcode = false;
	let dir = dirname(file);
	for (;;) {
		if (
			BUILD_CONFIG_MARKERS.some((marker) => fs.exists(join(dir, marker))) ||
			fs.is_dir(join(dir, BUILD_CONFIG_DIR))
		) {
			return 'configured';
		}
		if (fs.entries(dir).some((name) => name.endsWith('.xcodeproj') || name.endsWith('.xcworkspace'))) {
			has_xcode = true;
		}
		const parent = dirname(dir);
		if (fs.exists(join(dir, '.git')) || parent === dir) break;
		dir = parent;
	}
	return has_xcode ? 'xcode_without_build_config' : 'isolated';
}
