// 测试用假 sourcekit-lsp，按 .codex/references/swift-probe 的实测事实 F1–F9 模拟：
// - initialize 不声明 diagnosticProvider，但支持 textDocument/diagnostic（拉取）
// - 未收到同步请求前拉取一律返回空；同步后对含 BAD 的文本返回 1 条
// - 同步方法名由 --mode 决定：old（只认 workspace/synchronize，默认）、new（只认
//   sourcekit/workspace/synchronize）、none（两个都 -32601）、hang（收到不回复）、
//   hang-once（第一个同步请求不回复，之后按 old 处理）
// - 推送延迟 1 秒：先推一条空诊断，再推真实结果（模拟冷启动先报空）
// - --log=<文件>：每收到一个同步请求追加一行方法名，供测试数点
// - --pull=null：拉取诊断返回 null；--pull=exit：收到拉取请求即退出（模拟请求途中服务器挂掉）
// - --marker=<文件>：该文件存在时，任何文件的拉取结果都多出 1 条（模拟「依赖的另一个文件变了」）
import { appendFileSync, existsSync } from 'node:fs';

const args = process.argv.slice(2);
const option = (name, fallback) => {
	const hit = args.find((arg) => arg.startsWith(`--${name}=`));
	return hit ? hit.slice(name.length + 3) : fallback;
};
const MODE = option('mode', 'old');
const LOG = option('log', '');
const PULL = option('pull', '');
const MARKER = option('marker', '');
const SYNC_METHODS = ['workspace/synchronize', 'sourcekit/workspace/synchronize'];
const ACCEPTED = { old: SYNC_METHODS[0], new: SYNC_METHODS[1], 'hang-once': SYNC_METHODS[0] }[MODE];
let sync_requests = 0;

const texts = new Map();
let synced = false;
let buffer = Buffer.alloc(0);

const send = (msg) => {
	const body = JSON.stringify({ jsonrpc: '2.0', ...msg });
	process.stdout.write(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`);
};
const bad_range = { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } };
const bad = { range: bad_range, severity: 1, message: 'bad' };
const items_for = (text) => (text.includes('BAD') ? [bad] : []);
const pull_items = (text) => {
	const items = items_for(text);
	if (MARKER && existsSync(MARKER)) items.push({ ...bad, message: 'dependency changed' });
	return items;
};
const push = (uri, diagnostics, delay) =>
	setTimeout(() => send({ method: 'textDocument/publishDiagnostics', params: { uri, diagnostics } }), delay);
const schedule_pushes = (uri, text) => {
	push(uri, [], 1000);
	push(uri, items_for(text), 2500);
};

const handle = (msg) => {
	switch (msg.method) {
		case 'initialize':
			return send({ id: msg.id, result: { capabilities: {} } });
		case 'shutdown':
			return send({ id: msg.id, result: null });
		case 'exit':
			return process.exit(0);
		case 'textDocument/didOpen': {
			const { uri, text } = msg.params.textDocument;
			texts.set(uri, text);
			return schedule_pushes(uri, text);
		}
		case 'textDocument/didChange': {
			const text = msg.params.contentChanges[0].text;
			texts.set(msg.params.textDocument.uri, text);
			return schedule_pushes(msg.params.textDocument.uri, text);
		}
		case 'textDocument/didClose':
			return texts.delete(msg.params.textDocument.uri);
		case 'textDocument/diagnostic': {
			if (PULL === 'exit') return process.exit(1);
			if (PULL === 'null') return send({ id: msg.id, result: null });
			const text = texts.get(msg.params.textDocument.uri) ?? '';
			return send({ id: msg.id, result: { kind: 'full', items: synced ? pull_items(text) : [] } });
		}
		case 'textDocument/references':
			return send({
				id: msg.id,
				result: synced ? [{ uri: msg.params.textDocument.uri, range: bad_range }] : [],
			});
		default:
			if (SYNC_METHODS.includes(msg.method)) {
				if (LOG) appendFileSync(LOG, `${msg.method}\n`);
				sync_requests += 1;
				if (MODE === 'hang' || (MODE === 'hang-once' && sync_requests === 1)) return undefined;
				if (msg.method !== ACCEPTED) {
					return send({ id: msg.id, error: { code: -32601, message: 'method not found' } });
				}
				synced = true;
				return send({ id: msg.id, result: null });
			}
			if (msg.id != null) send({ id: msg.id, error: { code: -32601, message: 'method not found' } });
			return undefined;
	}
};

process.stdin.on('data', (chunk) => {
	buffer = Buffer.concat([buffer, chunk]);
	for (;;) {
		const header_end = buffer.indexOf('\r\n\r\n');
		if (header_end < 0) return;
		const length = Number(/Content-Length: (\d+)/i.exec(buffer.subarray(0, header_end).toString())[1]);
		if (buffer.length < header_end + 4 + length) return;
		const msg = JSON.parse(buffer.subarray(header_end + 4, header_end + 4 + length).toString());
		buffer = buffer.subarray(header_end + 4 + length);
		handle(msg);
	}
});
