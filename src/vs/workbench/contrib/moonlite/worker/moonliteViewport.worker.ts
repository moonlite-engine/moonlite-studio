/*---------------------------------------------------------------------------------------------
 *  Copyright (c) MoonLite Engine. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

type WorkerScope = {
	postMessage(message: unknown): void;
	onmessage: ((event: { readonly data: unknown }) => void) | null;
	location: { href: string };
};

type StudioModule = {
	ccall(name: string, returnType: string | null, argTypes: string[], args: unknown[]): unknown;
};

type StudioFactoryOptions = {
	canvas: OffscreenCanvas;
	locateFile(path: string): string;
};

type InitMessage = {
	type: 'init';
	canvas: OffscreenCanvas;
	moduleUrl: string;
	width: number;
	height: number;
};

type ResizeMessage = { type: 'resize'; width: number; height: number };
type DisposeMessage = { type: 'dispose' };

const scope = self as unknown as WorkerScope;
let studio: StudioModule | undefined;
let timer: number | undefined;
let studioFrames = 0;

function post(message: unknown): void {
	scope.postMessage(message);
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
	if (state > 0 && ++studioFrames % 60 === 0) {
		post({ type: 'stats', frames: studioFrames });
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
		post({ type: 'error', error: 'ml_studio_wasm_init failed' });
		return;
	}
	const apiVersion = studio.ccall('ml_studio_wasm_api_version', 'number', [], []) as number;
	const adapter = studio.ccall('ml_studio_wasm_adapter_name', 'string', [], []) as string;
	timer = self.setInterval(frame, 16);
	post({ type: 'ready', apiVersion, adapter, width: message.width, height: message.height });
}

function dispose(): void {
	if (timer !== undefined) {
		self.clearInterval(timer);
		timer = undefined;
	}
	studio?.ccall('ml_studio_wasm_shutdown', null, [], []);
	studio = undefined;
}

scope.onmessage = event => {
	const message = event.data as InitMessage | ResizeMessage | DisposeMessage;
	switch (message.type) {
		case 'init':
			void init(message).catch(error => post({ type: 'error', error: String(error) }));
			break;
		case 'resize':
			studio?.ccall('ml_studio_wasm_resize', null, ['number', 'number'], [message.width, message.height]);
			break;
		case 'dispose':
			dispose();
			break;
	}
};
