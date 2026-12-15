/*---------------------------------------------------------------------------------------------
 *  Copyright (c) MoonLite Engine. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { createServer } from 'node:http';
import { copyFileSync, existsSync, mkdirSync, readFileSync, statSync } from 'node:fs';
import { dirname, extname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { chromium } from 'playwright';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const wasmDir = resolve(root, '../moonlite-engine/build-studio-wasm/tools/editor_core');
const outDir = join(root, 'out/vs/workbench/contrib/moonlite/worker');

if (existsSync(wasmDir)) {
	mkdirSync(outDir, { recursive: true });
	copyFileSync(join(wasmDir, 'moonlite_studio.js'), join(outDir, 'moonlite_studio.js'));
	copyFileSync(join(wasmDir, 'moonlite_studio.wasm'), join(outDir, 'moonlite_studio.wasm'));
}

const types = {
	'.html': 'text/html; charset=utf-8',
	'.js': 'text/javascript; charset=utf-8',
	'.wasm': 'application/wasm'
};

const server = createServer((request, response) => {
	const name = decodeURIComponent(new URL(request.url, 'http://localhost').pathname).replace(/^\/+/, '');
	let file = resolve(root, name || 'index.html');
	if (!file.startsWith(root)) {
		response.writeHead(403).end();
		return;
	}
	try {
		if (statSync(file).isDirectory()) {
			file = join(file, 'index.html');
		}
		const body = readFileSync(file);
		response.writeHead(200, {
			'Content-Type': types[extname(file)] ?? 'application/octet-stream',
			'Cross-Origin-Opener-Policy': 'same-origin',
			'Cross-Origin-Embedder-Policy': 'require-corp'
		}).end(body);
	} catch {
		response.writeHead(404).end();
	}
});

await new Promise(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
const port = server.address().port;
const browser = await chromium.launch({
	args: [
		'--enable-unsafe-webgpu',
		'--enable-features=Vulkan,UseSkiaRenderer,WebGPU',
		'--use-angle=swiftshader',
		'--use-gl=angle'
	]
});

try {
	const coiPage = await browser.newPage();
	await coiPage.goto(`http://127.0.0.1:${port}/test/moonlite/coi-webgpu-smoke.html`);
	await coiPage.waitForFunction(() => !!globalThis.__MOONLITE_SMOKE_RESULT__);
	const coi = await coiPage.evaluate(() => globalThis.__MOONLITE_SMOKE_RESULT__);
	console.log('COI/WebGPU:', JSON.stringify(coi));

	const workerPage = await browser.newPage();
	workerPage.on('console', message => console.log('worker page:', message.type(), message.text()));
	workerPage.on('pageerror', error => console.log('worker page error:', error.message));
	await workerPage.goto(`http://127.0.0.1:${port}/test/moonlite/studio-worker-smoke.html`);
	await workerPage.waitForFunction(() => {
		const events = globalThis.__MOONLITE_WORKER_EVENTS__ ?? [];
		return events.some(event => event.type === 'error') ||
			events.some(event => event.type === 'stats' && event.frames >= 60) &&
			events.some(event => event.type === 'inspector');
	}, undefined, { timeout: 20000 });
	const events = await workerPage.evaluate(() => globalThis.__MOONLITE_WORKER_EVENTS__ ?? []);
	console.log('Worker events:', JSON.stringify(events));

	const ready = events.find(event => event.type === 'ready');
	const error = events.find(event => event.type === 'error');
	const stats = events.find(event => event.type === 'stats' && event.frames >= 60);
	const inspector = events.find(event => event.type === 'inspector');
	const passed = coi.pass === true && !!ready && ready.adapter !== 'Uninitialized' &&
		!error && !!stats && !!inspector && inspector.ok === true;
	process.exitCode = passed ? 0 : 1;
} finally {
	await browser.close();
	server.close();
}
