import type { LspClientLike, FileState, LspServerManager } from './server-manager.js';
import { format_diagnostics } from './format.js';
import { detect_language, find_workspace_root } from './servers.js';
import { swift_build_context } from './swift-project.js';

/** 就绪同步的等待上限；测试可改小。 */
export const swift_settings = { sync_timeout_ms: 15_000 };
/** 显式诊断工具的拉取超时下限（F5：稳定状态 9–28ms，冷启动数百毫秒到数秒）。 */
export const SWIFT_PULL_MIN_TIMEOUT_MS = 5_000;

/** 同步方法名：先试稳定的旧名，收到 -32601 再试新名（F8）。 */
const SYNC_METHODS = ['workspace/synchronize', 'sourcekit/workspace/synchronize'];

export type SwiftReadiness = 'ready' | 'unavailable' | 'timeout';

interface ReadinessEntry {
	promise?: Promise<SwiftReadiness>;
	status?: SwiftReadiness;
}

const readiness_by_client = new WeakMap<object, ReadinessEntry>();

export function is_swift_file(file: string): boolean {
	try {
		return detect_language(file) === 'swift';
	} catch {
		return false;
	}
}

async function synchronize(client: LspClientLike): Promise<SwiftReadiness> {
	if (!client.request) return 'unavailable';
	const deadline = Date.now() + swift_settings.sync_timeout_ms;
	for (const method of SYNC_METHODS) {
		try {
			await client.request(method, { index: true }, Math.max(deadline - Date.now(), 1));
			return 'ready';
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (/^LSP error -32601:/.test(message)) continue;
			return /^LSP request \S+ timed out$/.test(message) ? 'timeout' : 'unavailable';
		}
	}
	return 'unavailable';
}

/**
 * 并发的查询共用同一个同步等待；结果为 ready / unavailable 后不再同步，
 * 为 timeout（大型包仍在准备）时下一次进入会重新发起一次。不会抛错，结果以状态表示。
 */
export function ensure_swift_ready(client: LspClientLike): Promise<SwiftReadiness> {
	let entry = readiness_by_client.get(client);
	if (!entry) {
		entry = {};
		readiness_by_client.set(client, entry);
	}
	if (entry.promise && entry.status !== 'timeout') return entry.promise;
	const current = entry;
	current.status = undefined;
	const promise = synchronize(client).then((status) => {
		if (current.promise === promise) current.status = status;
		return status;
	});
	current.promise = promise;
	return promise;
}

/** 已完成的同步结果；尚未开始或仍在等待返回 undefined。 */
export function swift_readiness(client: LspClientLike): SwiftReadiness | undefined {
	return readiness_by_client.get(client)?.status;
}

export function swift_server_ready(manager: LspServerManager, abs: string): boolean {
	const state = manager.clients_by_server.get(`swift\u0000${find_workspace_root(abs, manager.cwd, 'swift')}`);
	return Boolean(state && swift_readiness(state.client) === 'ready');
}

const XCODE_NOTICE =
	'diagnostics unavailable: this file belongs to an Xcode project without build configuration, ' +
	'so sourcekit-lsp would report false errors (e.g. "Cannot find \'X\' in scope"). ' +
	'Generate buildServer.json with xcode-build-server, or switch to SwiftPM. ' +
	'Hover, definition, references and symbols still work.';

/** 无构建配置的 Xcode 工程：诊断不可信，不启动服务器直接返回说明；其他情况返回 undefined。 */
export function swift_xcode_notice(abs: string): string | undefined {
	if (!is_swift_file(abs)) return undefined;
	return swift_build_context(abs) === 'xcode_without_build_config' ? `${abs}: ${XCODE_NOTICE}` : undefined;
}

/** 自动诊断是否应跳过该文件（Xcode 工程无构建配置）。 */
export function swift_auto_diagnostics_blocked(abs: string): boolean {
	return swift_xcode_notice(abs) !== undefined;
}

function not_ready_reason(status: SwiftReadiness | undefined): string {
	if (status === 'timeout') {
		return (
			`still preparing: workspace synchronization did not finish within ${swift_settings.sync_timeout_ms}ms; ` +
			'the next query tries again, or run `/lsp restart swift` if it never becomes ready'
		);
	}
	if (status === 'unavailable') return 'this sourcekit-lsp does not support workspace synchronization';
	return 'workspace synchronization has not completed';
}

export interface SwiftDiagnosticsOutcome {
	text: string;
	count: number;
	/** 没有拿到可信结果（未就绪、拉取失败）；调用方不得把它计为「干净」 */
	unavailable: boolean;
}

/** Swift 文件的显式诊断：三态，未就绪或拉取失败时返回明确说明而不是空结果。非 Swift 返回 undefined。 */
export async function swift_diagnostics(file: FileState, wait_ms: number): Promise<SwiftDiagnosticsOutcome | undefined> {
	const { state, uri, abs } = file;
	if (state.language !== 'swift') return undefined;
	const status = swift_readiness(state.client);
	if (status !== 'ready') {
		const text = `${abs}: diagnostics unavailable: Swift language server is not ready (${not_ready_reason(status)}). Retry later.`;
		return { text, count: 0, unavailable: true };
	}
	try {
		const diagnostics = await state.client.wait_for_diagnostics(uri, Math.max(wait_ms, SWIFT_PULL_MIN_TIMEOUT_MS));
		return { text: format_diagnostics(abs, diagnostics), count: diagnostics.length, unavailable: false };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return {
			text: `${abs}: diagnostics unavailable: request failed (${reason}). Retry later.`,
			count: 0,
			unavailable: true,
		};
	}
}

/** 引用结果的附注：索引未确认完成时提示结果可能不全。 */
export function swift_references_note(state: { language: string; client: LspClientLike }): string {
	if (state.language !== 'swift' || swift_readiness(state.client) === 'ready') return '';
	return '\nNote: the index may be incomplete (workspace synchronization did not complete); results may be partial.';
}
