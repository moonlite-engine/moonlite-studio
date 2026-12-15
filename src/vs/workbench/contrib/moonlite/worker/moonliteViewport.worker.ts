/*---------------------------------------------------------------------------------------------
 *  Copyright (c) MoonLite Engine. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

type WorkerScope = {
	postMessage(message: unknown, transfer?: Transferable[]): void;
	onmessage: ((event: { readonly data: unknown }) => void) | null;
	location: { href: string };
};

type StudioModule = {
	ccall(name: string, returnType: string | null, argTypes: string[], args: unknown[]): unknown;
	HEAPU8: Uint8Array;
	HEAPU32: Uint32Array;
	_malloc(size: number): number;
	_free(ptr: number): void;
};

type StudioFactoryOptions = {
	canvas: OffscreenCanvas;
	locateFile(path: string): string;
};

type RequestId = number | string;

type InitMessage = {
	type: 'init';
	canvas: OffscreenCanvas;
	moduleUrl: string;
	width: number;
	height: number;
	/** Optional SharedArrayBuffer created by the Renderer for Worker -> Renderer snapshots. */
	sab?: SharedArrayBuffer;
	/** Ring buffer size used when the Renderer does not provide a SAB. */
	snapshotBytes?: number;
};

type ResizeMessage = { type: 'resize'; width: number; height: number };
type DisposeMessage = { type: 'dispose' };
type InputMessage = {
	type: 'input';
	moveX?: number;
	moveY?: number;
	lookX?: number;
	lookY?: number;
	buttonsMask?: number;
	pressedMask?: number;
	wheel?: number;
};
type CommandMessage = { type: 'command'; commands: unknown; requestId?: RequestId };
type UndoRedoMessage = { type: 'undo' | 'redo'; requestId?: RequestId };
type PlayControlMessage = { type: 'play' | 'play.control'; op: number; requestId?: RequestId };
type PickRectMessage = {
	type: 'pick.rect';
	x: number;
	y: number;
	width: number;
	height: number;
	requestId?: RequestId;
};
type SchemaMessage = { type: 'schema' | 'schema.get'; requestId?: RequestId };
type SceneOpenMessage = { type: 'scene.open'; bytes: ArrayBuffer | ArrayBufferView; requestId?: RequestId };
type SceneSaveMessage = { type: 'scene.save'; requestId?: RequestId; savePath?: string };
type VfsPutMessage = { type: 'vfs.put'; path: string; bytes: ArrayBuffer | ArrayBufferView; requestId?: RequestId };
type VfsReadMessage = { type: 'vfs.read'; path: string; requestId?: RequestId };
type VfsReadResponseMessage = {
	type: 'vfs.read.response';
	requestId: RequestId;
	ok: boolean;
	bytes?: ArrayBuffer | ArrayBufferView;
	error?: string;
};
type VfsWriteResponseMessage = {
	type: 'vfs.write.response';
	requestId: RequestId;
	ok: boolean;
	error?: string;
};
type SnapshotMessage = { type: 'snapshot' | 'snapshot.get'; requestId?: RequestId };
type InspectorMessage = { type: 'inspector.get'; requestId?: RequestId };
type AssetBindMessage = {
	type: 'asset.bind';
	guid: string;
	path: string;
	assetType?: number | string;
	requestId?: RequestId;
};
type AssetUnbindMessage = { type: 'asset.unbind'; guid: string; requestId?: RequestId };
type DebugRequestMessage = {
	type: 'debug.request';
	seq?: RequestId;
	dapJson: string;
	requestId?: RequestId;
};
type RpcRequestMessage = {
	type: 'rpc.request';
	requestId?: RequestId;
	json: string;
};

type WorkerMessage =
	| InitMessage
	| ResizeMessage
	| DisposeMessage
	| InputMessage
	| CommandMessage
	| UndoRedoMessage
	| PlayControlMessage
	| PickRectMessage
	| SchemaMessage
	| SceneOpenMessage
	| SceneSaveMessage
	| VfsPutMessage
	| VfsReadMessage
	| VfsReadResponseMessage
	| VfsWriteResponseMessage
	| SnapshotMessage
	| InspectorMessage
	| AssetBindMessage
	| AssetUnbindMessage
	| DebugRequestMessage
	| RpcRequestMessage;

const snapshotMagic = 0x42534C4D; // "MLSB" little-endian, must match studio_snapshot.hpp
const minSnapshotBytes = 256;
const defaultSnapshotBytes = 64 * 1024;
const debugEventBytes = 64 * 1024;
const debugResponseBytes = 128 * 1024;
const rpcResponseBytes = 256 * 1024;
const utf8Encoder = new TextEncoder();
const utf8Decoder = new TextDecoder();

const scope = self as unknown as WorkerScope;
let studio: StudioModule | undefined;
let timer: number | undefined;
let studioFrames = 0;
let snapshotSab: SharedArrayBuffer | undefined;
let snapshotScratchPtr = 0;
let snapshotScratchBytes = 0;
let debugEventPtr = 0;
let nextWorkerVfsReadSeq = 1;
let nextWorkerVfsWriteSeq = 1;
const pendingVfsReads = new Map<string, VfsReadMessage>();
const pendingVfsWrites = new Map<string, { requestId?: RequestId; path: string }>();

function post(message: unknown, transfer?: Transferable[]): void {
	if (transfer && transfer.length > 0) {
		scope.postMessage(message, transfer);
	} else {
		scope.postMessage(message);
	}
}

function align8(value: number): number {
	return Math.max(minSnapshotBytes, (Math.floor(value) + 7) & ~7);
}

function createSnapshotBuffer(message: InitMessage): SharedArrayBuffer | undefined {
	if (message.sab && message.sab.byteLength >= minSnapshotBytes) {
		return message.sab;
	}
	if (typeof SharedArrayBuffer === 'undefined') {
		return undefined;
	}
	try {
		return new SharedArrayBuffer(align8(message.snapshotBytes ?? defaultSnapshotBytes));
	} catch {
		return undefined;
	}
}

function toBytes(bytes: ArrayBuffer | ArrayBufferView): Uint8Array {
	if (bytes instanceof Uint8Array) {
		return bytes;
	}
	if (ArrayBuffer.isView(bytes)) {
		return new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	}
	return new Uint8Array(bytes);
}

/** Copy JS bytes into wasm heap memory (ccall 'array' uses the small wasm stack, so avoid it for payloads). */
function withHeapBytes<T>(module: StudioModule, bytes: Uint8Array, fn: (ptr: number, len: number) => T): T | undefined {
	const size = Math.max(1, bytes.byteLength);
	const ptr = module._malloc(size);
	if (!ptr) {
		return undefined;
	}
	try {
		if (bytes.byteLength > 0) {
			module.HEAPU8.set(bytes, ptr);
		}
		return fn(ptr, bytes.byteLength);
	} finally {
		module._free(ptr);
	}
}

function publishSnapshotToSab(): void {
	if (!studio || !snapshotSab || snapshotScratchPtr === 0) {
		return;
	}
	const active = studio;
	const sabBytes = new Uint8Array(snapshotSab);
	const sabWords = new Uint32Array(snapshotSab);
	const heapBefore = active.HEAPU8;

	// Sync the renderer-consumed read_offset into the wasm scratch header before appending.
	let syncedRead = -1;
	if (sabWords[0] === snapshotMagic) {
		syncedRead = Atomics.load(sabWords, 4); // header offset 16
		const view = new DataView(heapBefore.buffer, heapBefore.byteOffset + snapshotScratchPtr + 16, 4);
		view.setUint32(0, syncedRead, true);
	}

	const code = active.ccall(
		'ml_studio_wasm_publish_snapshot',
		'number',
		['number', 'number'],
		[snapshotScratchPtr, snapshotScratchBytes]
	) as number;
	if (code !== 0) {
		return;
	}

	const heap = active.HEAPU8;
	const src = heap.subarray(snapshotScratchPtr, snapshotScratchPtr + snapshotScratchBytes);
	// Copy record bytes first, then publish header offsets with Atomics so the Renderer never
	// sees an advanced write_offset/seq before the payload is visible.
	sabBytes.set(src.subarray(64), 64);
	sabBytes.set(src.subarray(0, 16), 0);

	const header = new DataView(heap.buffer, heap.byteOffset + snapshotScratchPtr, 32);
	const writeOffset = header.getUint32(12, true);
	const readOffset = header.getUint32(16, true);
	const dropped = header.getUint32(20, true);
	const seqLo = header.getUint32(24, true);
	const seqHi = header.getUint32(28, true);

	Atomics.store(sabWords, 5, dropped);
	// Only update read_offset when the writer had to drop records; otherwise leave the
	// consumer-owned cursor untouched to avoid racing with its advancement.
	if (readOffset !== syncedRead) {
		Atomics.store(sabWords, 4, readOffset);
	}
	Atomics.store(sabWords, 3, writeOffset);
	Atomics.store(sabWords, 7, seqHi);
	Atomics.store(sabWords, 6, seqLo);
}

function pollDebugEvents(): void {
	if (!studio) {
		return;
	}
	const active = studio;
	if (debugEventPtr === 0) {
		debugEventPtr = active._malloc(debugEventBytes);
	}
	if (debugEventPtr === 0) {
		return;
	}
	for (let i = 0; i < 8; i++) {
		const written = (active.ccall(
			'ml_studio_wasm_debug_poll_event',
			'number',
			['number', 'number'],
			[debugEventPtr, debugEventBytes]
		) as number) >>> 0;
		if (written === 0 || written >= 0xFFFFFFFE) {
			break;
		}
		const dapJson = utf8Decoder.decode(active.HEAPU8.subarray(debugEventPtr, debugEventPtr + written));
		post({ type: 'debug.event', dapJson });
	}
}

function frame(): void {
	if (!studio) {
		return;
	}
	const state = studio.ccall('ml_studio_wasm_tick', 'number', [], []) as number;
	if (state < 0) {
		if (timer !== undefined) {
			self.clearInterval(timer);
			timer = undefined;
		}
		post({ type: 'error', error: `ml_studio_wasm_tick failed (${state})` });
		return;
	}
	if (state > 0) {
		studioFrames++;
		if (studioFrames % 2 === 0) {
			publishSnapshotToSab();
		}
		pollDebugEvents();
		if (studioFrames % 60 === 0) {
			const snapshotSeq = snapshotSab ? new Uint32Array(snapshotSab, 24, 1)[0] : 0;
			post({ type: 'stats', frames: studioFrames, snapshotSeq });
		}
	}
}

async function init(message: InitMessage): Promise<void> {
	const globals = globalThis as unknown as {
		importScripts(...urls: string[]): void;
		createMoonLiteStudioWasm?: (options: StudioFactoryOptions) => Promise<StudioModule>;
	};
	const moduleUrl = new URL(message.moduleUrl, scope.location.href).href;
	globals.importScripts(moduleUrl);
	const factory = globals.createMoonLiteStudioWasm;
	if (!factory) {
		post({ type: 'error', error: 'moonlite_studio_wasm loader did not export createMoonLiteStudioWasm' });
		return;
	}
	studio = await factory({
		canvas: message.canvas,
		locateFile: path => new URL(path, moduleUrl).href
	});
	studio.ccall('ml_studio_wasm_bind_canvas', null, [], []);
	const started = studio.ccall('ml_studio_wasm_init', 'number', ['number', 'number'], [message.width, message.height]) as number;
	if (!started) {
		studio = undefined;
		post({ type: 'error', error: 'ml_studio_wasm_init failed' });
		return;
	}

	snapshotSab = createSnapshotBuffer(message);
	if (snapshotSab && typeof studio._malloc === 'function' && typeof studio._free === 'function' && studio.HEAPU8) {
		snapshotScratchBytes = snapshotSab.byteLength;
		snapshotScratchPtr = studio._malloc(snapshotScratchBytes);
		if (snapshotScratchPtr && studio.HEAPU8) {
			studio.HEAPU8.fill(0, snapshotScratchPtr, snapshotScratchPtr + snapshotScratchBytes);
		} else {
			snapshotScratchPtr = 0;
			snapshotScratchBytes = 0;
			snapshotSab = undefined;
		}
	} else {
		snapshotSab = undefined;
	}

	const apiVersion = studio.ccall('ml_studio_wasm_api_version', 'number', [], []) as number;
	const schemaVersion = studio.ccall('ml_studio_wasm_schema_version', 'number', [], []) as number;
	const adapter = studio.ccall('ml_studio_wasm_adapter_name', 'string', [], []) as string;
	timer = self.setInterval(frame, 16);
	post({
		type: 'ready',
		apiVersion,
		schemaVersion,
		adapter,
		width: message.width,
		height: message.height,
		snapshotBuffer: snapshotSab,
		snapshotBytes: snapshotSab ? snapshotSab.byteLength : 0
	});
}

function dispose(): void {
	if (timer !== undefined) {
		self.clearInterval(timer);
		timer = undefined;
	}
	if (studio && snapshotScratchPtr !== 0 && typeof studio._free === 'function') {
		studio._free(snapshotScratchPtr);
	}
	if (studio && debugEventPtr !== 0 && typeof studio._free === 'function') {
		studio._free(debugEventPtr);
	}
	snapshotScratchPtr = 0;
	snapshotScratchBytes = 0;
	snapshotSab = undefined;
	debugEventPtr = 0;
	pendingVfsReads.clear();
	pendingVfsWrites.clear();
	studioFrames = 0;
	studio?.ccall('ml_studio_wasm_shutdown', null, [], []);
	studio = undefined;
}

function handleInput(message: InputMessage): void {
	if (!studio) {
		return;
	}
	// `pressedMask` is derived inside WorkerPlatformHost from frame-to-frame edges.
	// `wheel` is reserved for a camera speed/focus command and is not consumed yet.
	studio.ccall(
		'ml_studio_wasm_push_input_axes',
		'number',
		['number', 'number', 'number', 'number', 'number'],
		[
			message.moveX ?? 0,
			message.moveY ?? 0,
			message.lookX ?? 0,
			message.lookY ?? 0,
			(message.buttonsMask ?? 0) >>> 0
		]
	);
}

function handleCommand(message: CommandMessage): void {
	const active = studio;
	if (!active) {
		post({ type: 'command.result', requestId: message.requestId, ok: false, code: -1 });
		return;
	}
	let json: string;
	if (typeof message.commands === 'string') {
		json = message.commands;
	} else {
		try {
			json = JSON.stringify(message.commands);
		} catch (error) {
			post({ type: 'command.result', requestId: message.requestId, ok: false, code: -2, error: String(error) });
			return;
		}
	}
	const bytes = new TextEncoder().encode(json);
	const code = withHeapBytes(active, bytes, (ptr, len) =>
		active.ccall('ml_studio_wasm_dispatch_commands', 'number', ['number', 'number'], [ptr, len]) as number
	);
	if (code === undefined) {
		post({ type: 'command.result', requestId: message.requestId, ok: false, code: -3 });
		return;
	}
	if (code === 0) {
		post({ type: 'command.result', requestId: message.requestId, ok: true, code });
		return;
	}
	const error = active.ccall('ml_studio_wasm_last_error', 'string', [], []) as string;
	post({ type: 'command.result', requestId: message.requestId, ok: false, code, error });
}

function handleUndoRedo(message: UndoRedoMessage): void {
	if (!studio) {
		post({ type: 'command.result', kind: message.type, requestId: message.requestId, ok: false, code: -1 });
		return;
	}
	const symbol = message.type === 'undo' ? 'ml_studio_wasm_undo' : 'ml_studio_wasm_redo';
	const code = studio.ccall(symbol, 'number', [], []) as number;
	post({ type: 'command.result', kind: message.type, requestId: message.requestId, ok: code === 0, code });
}

function handlePlayControl(message: PlayControlMessage): void {
	if (!studio) {
		post({ type: 'play.result', requestId: message.requestId, ok: false, code: -1 });
		return;
	}
	const op = (message.op ?? 0) >>> 0;
	const code = studio.ccall('ml_studio_wasm_play_control', 'number', ['number'], [op]) as number;
	post({ type: 'play.result', requestId: message.requestId, ok: code === 0, code });
}

function handlePickRect(message: PickRectMessage): void {
	const active = studio;
	if (!active) {
		post({ type: 'pick.result', requestId: message.requestId, ok: false, code: -1, ids: [] });
		return;
	}
	const countPtr = active._malloc(4);
	if (!countPtr) {
		post({ type: 'pick.result', requestId: message.requestId, ok: false, code: -3, ids: [] });
		return;
	}
	const argTypes = ['number', 'number', 'number', 'number', 'number', 'number', 'number'];
	const x = message.x >>> 0;
	const y = message.y >>> 0;
	const width = message.width >>> 0;
	const height = message.height >>> 0;
	try {
		let code = active.ccall('ml_studio_wasm_pick_rect', 'number', argTypes, [
			x, y, width, height, 0, 0, countPtr
		]) as number;
		const count = active.HEAPU32[countPtr >> 2];
		if (code === 0 && count === 0) {
			post({ type: 'pick.result', requestId: message.requestId, ok: true, code, ids: [] });
			publishSnapshotToSab();
			return;
		}
		if (code !== -2 || count === 0) {
			post({ type: 'pick.result', requestId: message.requestId, ok: false, code, ids: [] });
			return;
		}
		const outPtr = active._malloc(Math.max(1, count * 4));
		if (!outPtr) {
			post({ type: 'pick.result', requestId: message.requestId, ok: false, code: -3, ids: [] });
			return;
		}
		try {
			code = active.ccall('ml_studio_wasm_pick_rect', 'number', argTypes, [
				x, y, width, height, outPtr, count, countPtr
			]) as number;
			if (code !== 0) {
				post({ type: 'pick.result', requestId: message.requestId, ok: false, code, ids: [] });
				return;
			}
			const actual = active.HEAPU32[countPtr >> 2];
			const words = active.HEAPU32;
			const ids: number[] = [];
			for (let i = 0; i < actual; i++) {
				ids.push(words[(outPtr >> 2) + i] >>> 0);
			}
			post({ type: 'pick.result', requestId: message.requestId, ok: true, code, ids });
			publishSnapshotToSab();
		} finally {
			active._free(outPtr);
		}
	} finally {
		active._free(countPtr);
	}
}

function handleSchema(message: SchemaMessage): void {
	if (!studio) {
		post({ type: 'schema', requestId: message.requestId, ok: false, code: -1 });
		return;
	}
	const raw = studio.ccall('ml_studio_wasm_schema_json', 'string', [], []) as string;
	const schemaVersion = studio.ccall('ml_studio_wasm_schema_version', 'number', [], []) as number;
	try {
		post({ type: 'schema', requestId: message.requestId, ok: true, schemaVersion, schema: JSON.parse(raw) });
	} catch (error) {
		post({ type: 'schema', requestId: message.requestId, ok: false, code: -2, error: String(error) });
	}
}

function assetTypeCode(value: unknown): number {
	if (typeof value === 'number' && Number.isFinite(value)) {
		return value >>> 0;
	}
	const text = String(value ?? 'mesh').toLowerCase();
	if (text === '1' || text === 'texture' || text.startsWith('texture.')) {
		return 1;
	}
	if (text === '2' || text === 'animation' || text === 'anim') {
		return 2;
	}
	if (text === '3' || text === 'audio') {
		return 3;
	}
	if (text === '4' || text === 'material' || text.startsWith('material.')) {
		return 4;
	}
	return 0;
}

function handleAssetBind(message: AssetBindMessage): void {
	if (!studio) {
		post({ type: 'asset.bound', requestId: message.requestId, ok: false, code: -1 });
		return;
	}
	const code = studio.ccall(
		'ml_studio_wasm_asset_bind',
		'number',
		['string', 'string', 'number'],
		[message.guid, message.path, assetTypeCode(message.assetType)]
	) as number;
	post({ type: 'asset.bound', requestId: message.requestId, ok: code === 0, code });
}

function handleAssetUnbind(message: AssetUnbindMessage): void {
	if (!studio) {
		post({ type: 'asset.unbound', requestId: message.requestId, ok: false, code: -1 });
		return;
	}
	const code = studio.ccall(
		'ml_studio_wasm_asset_unbind',
		'number',
		['string'],
		[message.guid]
	) as number;
	post({ type: 'asset.unbound', requestId: message.requestId, ok: code === 0, code });
}

function handleDebugRequest(message: DebugRequestMessage): void {
	const active = studio;
	if (!active) {
		post({ type: 'debug.response', seq: message.seq, requestId: message.requestId, ok: false, code: -1, messages: [] });
		return;
	}
	const requestBytes = utf8Encoder.encode(message.dapJson ?? '');
	const inPtr = active._malloc(Math.max(1, requestBytes.byteLength));
	const outPtr = active._malloc(debugResponseBytes);
	if (inPtr === 0 || outPtr === 0) {
		if (inPtr !== 0) {
			active._free(inPtr);
		}
		if (outPtr !== 0) {
			active._free(outPtr);
		}
		post({ type: 'debug.response', seq: message.seq, requestId: message.requestId, ok: false, code: -3, messages: [] });
		return;
	}
	try {
		if (requestBytes.byteLength > 0) {
			active.HEAPU8.set(requestBytes, inPtr);
		}
		const code = active.ccall(
			'ml_studio_wasm_debug_request',
			'number',
			['number', 'number', 'number', 'number'],
			[inPtr, requestBytes.byteLength, outPtr, debugResponseBytes]
		) as number;
		if (code < 0) {
			post({ type: 'debug.response', seq: message.seq, requestId: message.requestId, ok: false, code, messages: [] });
			return;
		}
		const raw = utf8Decoder.decode(active.HEAPU8.subarray(outPtr, outPtr + code));
		let messages: unknown[] = [];
		try {
			messages = JSON.parse(raw) as unknown[];
		} catch {
			messages = [];
		}
		post({ type: 'debug.response', seq: message.seq, requestId: message.requestId, ok: true, code, messages });
		pollDebugEvents();
	} finally {
		active._free(inPtr);
		active._free(outPtr);
	}
}

function handleRpcRequest(message: RpcRequestMessage): void {
	const active = studio;
	if (!active) {
		post({ type: 'rpc.response', requestId: message.requestId, ok: false, code: -1, response: '' });
		return;
	}
	const requestBytes = utf8Encoder.encode(message.json ?? '');
	const inPtr = active._malloc(Math.max(1, requestBytes.byteLength));
	const outPtr = active._malloc(rpcResponseBytes);
	if (inPtr === 0 || outPtr === 0) {
		if (inPtr !== 0) {
			active._free(inPtr);
		}
		if (outPtr !== 0) {
			active._free(outPtr);
		}
		post({ type: 'rpc.response', requestId: message.requestId, ok: false, code: -3, response: '' });
		return;
	}
	try {
		if (requestBytes.byteLength > 0) {
			active.HEAPU8.set(requestBytes, inPtr);
		}
		const code = active.ccall(
			'ml_studio_wasm_rpc_request',
			'number',
			['number', 'number', 'number', 'number'],
			[inPtr, requestBytes.byteLength, outPtr, rpcResponseBytes]
		) as number;
		if (code < 0) {
			post({ type: 'rpc.response', requestId: message.requestId, ok: false, code, response: '' });
			return;
		}
		const response = code > 0
			? utf8Decoder.decode(active.HEAPU8.subarray(outPtr, outPtr + code))
			: '';
		post({ type: 'rpc.response', requestId: message.requestId, ok: true, code, response });
		publishSnapshotToSab();
	} finally {
		active._free(inPtr);
		active._free(outPtr);
	}
}

function handleSnapshot(message: SnapshotMessage): void {
	const active = studio;
	if (!active) {
		post({ type: 'snapshot', requestId: message.requestId, ok: false, code: -1 });
		return;
	}
	const code = active.ccall('ml_studio_wasm_build_snapshot', 'number', [], []) as number;
	if (code !== 0) {
		post({ type: 'snapshot', requestId: message.requestId, ok: false, code });
		return;
	}
	const parse = (kind: number): unknown => {
		const raw = active.ccall('ml_studio_wasm_snapshot_json_str', 'string', ['number'], [kind]) as string;
		try {
			return JSON.parse(raw);
		} catch {
			return undefined;
		}
	};
	post({
		type: 'snapshot',
		requestId: message.requestId,
		ok: true,
		entities: parse(1),
		selection: parse(2),
		profiler: parse(3)
	});
}

function handleInspector(message: InspectorMessage): void {
	const active = studio;
	if (!active) {
		post({ type: 'inspector', requestId: message.requestId, ok: false, code: -1 });
		return;
	}
	const raw = active.ccall('ml_studio_wasm_inspector_json', 'string', [], []) as string;
	try {
		post({
			type: 'inspector',
			requestId: message.requestId,
			ok: true,
			inspector: JSON.parse(raw)
		});
	} catch (error) {
		post({ type: 'inspector', requestId: message.requestId, ok: false, code: -2, error: String(error) });
	}
}

function handleSceneOpen(message: SceneOpenMessage): void {
	const active = studio;
	if (!active) {
		post({ type: 'scene.opened', requestId: message.requestId, ok: false, code: -1 });
		return;
	}
	const bytes = toBytes(message.bytes);
	const code = withHeapBytes(active, bytes, (ptr, len) =>
		active.ccall('ml_studio_wasm_scene_open', 'number', ['number', 'number'], [ptr, len]) as number
	);
	if (code === undefined) {
		post({ type: 'scene.opened', requestId: message.requestId, ok: false, code: -3 });
		return;
	}
	post({ type: 'scene.opened', requestId: message.requestId, ok: code === 0, code });
}

function handleSceneSave(message: SceneSaveMessage): void {
	const active = studio;
	if (!active) {
		post({ type: 'scene.saved', requestId: message.requestId, ok: false, code: -1 });
		return;
	}
	const outLenPtr = active._malloc(4);
	if (!outLenPtr) {
		post({ type: 'scene.saved', requestId: message.requestId, ok: false, code: -3 });
		return;
	}
	try {
		let code = active.ccall(
			'ml_studio_wasm_scene_save',
			'number',
			['number', 'number', 'number'],
			[0, 0, outLenPtr]
		) as number;
		const size = active.HEAPU32[outLenPtr >> 2];
		if (code !== -2 && code !== 0) {
			post({ type: 'scene.saved', requestId: message.requestId, ok: false, code });
			return;
		}
		const outPtr = active._malloc(Math.max(1, size));
		if (!outPtr) {
			post({ type: 'scene.saved', requestId: message.requestId, ok: false, code: -3 });
			return;
		}
		try {
			code = active.ccall(
				'ml_studio_wasm_scene_save',
				'number',
				['number', 'number', 'number'],
				[outPtr, size, outLenPtr]
			) as number;
			if (code !== 0) {
				post({ type: 'scene.saved', requestId: message.requestId, ok: false, code });
				return;
			}
			const actual = active.HEAPU32[outLenPtr >> 2];
			const copy = new Uint8Array(actual);
			if (actual > 0) {
				copy.set(active.HEAPU8.subarray(outPtr, outPtr + actual));
			}
			if (message.savePath) {
				const internalId = `vfsw-${nextWorkerVfsWriteSeq++}`;
				pendingVfsWrites.set(internalId, { requestId: message.requestId, path: message.savePath });
				post({ type: 'vfs.write.request', requestId: internalId, path: message.savePath, bytes: copy.buffer }, [copy.buffer]);
			} else {
				post({ type: 'scene.saved', requestId: message.requestId, ok: true, bytes: copy.buffer }, [copy.buffer]);
			}
		} finally {
			active._free(outPtr);
		}
	} finally {
		active._free(outLenPtr);
	}
}

function handleVfsReadResponse(message: VfsReadResponseMessage): void {
	const key = String(message.requestId);
	const pending = pendingVfsReads.get(key);
	if (!pending) {
		return;
	}
	pendingVfsReads.delete(key);
	if (!message.ok || message.bytes === undefined) {
		post({
			type: 'vfs.read.result',
			requestId: pending.requestId,
			ok: false,
			code: -2,
			error: message.error ?? 'vfs read failed'
		});
		return;
	}
	const bytes = toBytes(message.bytes);
	if (studio) {
		void withHeapBytes(studio, bytes, (ptr, len) =>
			studio!.ccall(
				'ml_studio_wasm_vfs_put',
				'number',
				['string', 'number', 'number'],
				[pending.path, ptr, len]
			) as number
		);
	}
	const copy = new Uint8Array(bytes);
	post({ type: 'vfs.read.result', requestId: pending.requestId, ok: true, bytes: copy.buffer }, [copy.buffer]);
}

function handleVfsWriteResponse(message: VfsWriteResponseMessage): void {
	const key = String(message.requestId);
	const pending = pendingVfsWrites.get(key);
	if (!pending) {
		return;
	}
	pendingVfsWrites.delete(key);
	post({
		type: 'scene.saved',
		requestId: pending.requestId,
		ok: message.ok,
		path: pending.path,
		error: message.ok ? undefined : (message.error ?? 'vfs write failed')
	});
}

function handleVfsPut(message: VfsPutMessage): void {
	const active = studio;
	if (!active) {
		post({ type: 'vfs.put.result', requestId: message.requestId, ok: false, code: -1 });
		return;
	}
	const bytes = toBytes(message.bytes);
	const code = withHeapBytes(active, bytes, (ptr, len) =>
		active.ccall(
			'ml_studio_wasm_vfs_put',
			'number',
			['string', 'number', 'number'],
			[message.path, ptr, len]
		) as number
	);
	if (code === undefined) {
		post({ type: 'vfs.put.result', requestId: message.requestId, ok: false, code: -3 });
		return;
	}
	post({ type: 'vfs.put.result', requestId: message.requestId, ok: code === 0, code });
}

function handleVfsRead(message: VfsReadMessage): void {
	const active = studio;
	if (!active) {
		post({ type: 'vfs.read.result', requestId: message.requestId, ok: false, code: -1 });
		return;
	}
	const outLenPtr = active._malloc(4);
	if (!outLenPtr) {
		post({ type: 'vfs.read.result', requestId: message.requestId, ok: false, code: -3 });
		return;
	}
	try {
		let code = active.ccall(
			'ml_studio_wasm_vfs_read',
			'number',
			['string', 'number', 'number', 'number'],
			[message.path, 0, 0, outLenPtr]
		) as number;
		const size = active.HEAPU32[outLenPtr >> 2];
		if (code !== -2 && code !== 0) {
			if (code === -1) {
				// Missing overlay/host file: ask the Renderer/OPFS bridge and resume on response.
				const internalId = `vfsr-${nextWorkerVfsReadSeq++}`;
				pendingVfsReads.set(internalId, message);
				post({ type: 'vfs.read.request', requestId: internalId, path: message.path });
				return;
			}
			post({ type: 'vfs.read.result', requestId: message.requestId, ok: false, code });
			return;
		}
		const outPtr = active._malloc(Math.max(1, size));
		if (!outPtr) {
			post({ type: 'vfs.read.result', requestId: message.requestId, ok: false, code: -3 });
			return;
		}
		try {
			code = active.ccall(
				'ml_studio_wasm_vfs_read',
				'number',
				['string', 'number', 'number', 'number'],
				[message.path, outPtr, size, outLenPtr]
			) as number;
			if (code !== 0) {
				post({ type: 'vfs.read.result', requestId: message.requestId, ok: false, code });
				return;
			}
			const actual = active.HEAPU32[outLenPtr >> 2];
			const copy = new Uint8Array(actual);
			if (actual > 0) {
				copy.set(active.HEAPU8.subarray(outPtr, outPtr + actual));
			}
			post({ type: 'vfs.read.result', requestId: message.requestId, ok: true, bytes: copy.buffer }, [copy.buffer]);
		} finally {
			active._free(outPtr);
		}
	} finally {
		active._free(outLenPtr);
	}
}

function dispatch(message: WorkerMessage): void {
	switch (message.type) {
		case 'init':
			void init(message).catch(error => post({ type: 'error', error: String(error) }));
			break;
		case 'resize':
			studio?.ccall('ml_studio_wasm_resize', null, ['number', 'number'], [message.width, message.height]);
			break;
		case 'input':
			handleInput(message);
			break;
		case 'command':
			handleCommand(message);
			break;
		case 'undo':
		case 'redo':
			handleUndoRedo(message);
			break;
		case 'play':
		case 'play.control':
			handlePlayControl(message);
			break;
		case 'pick.rect':
			handlePickRect(message);
			break;
		case 'schema':
		case 'schema.get':
			handleSchema(message);
			break;
		case 'scene.open':
			handleSceneOpen(message);
			break;
		case 'scene.save':
			handleSceneSave(message);
			break;
		case 'vfs.put':
			handleVfsPut(message);
			break;
		case 'vfs.read':
			handleVfsRead(message);
			break;
		case 'vfs.read.response':
			handleVfsReadResponse(message);
			break;
		case 'vfs.write.response':
			handleVfsWriteResponse(message);
			break;
		case 'snapshot':
		case 'snapshot.get':
			handleSnapshot(message);
			break;
		case 'inspector.get':
			handleInspector(message);
			break;
		case 'asset.bind':
			handleAssetBind(message);
			break;
		case 'asset.unbind':
			handleAssetUnbind(message);
			break;
		case 'debug.request':
			handleDebugRequest(message);
			break;
		case 'rpc.request':
			handleRpcRequest(message);
			break;
		case 'dispose':
			dispose();
			break;
	}
}

scope.onmessage = event => {
	dispatch(event.data as WorkerMessage);
};
