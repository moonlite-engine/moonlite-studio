/*---------------------------------------------------------------------------------------------
 *  Copyright (c) MoonLite Engine. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { copyFileSync, existsSync, mkdirSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const wasmDir = resolve(root, '../moonlite-engine/build-studio-wasm/tools/editor_core');
const outDir = join(root, 'out/vs/workbench/contrib/moonlite/worker');

if (!existsSync(wasmDir)) {
	console.log('[MoonLite] studio-wasm build not found; skipping artifact copy.');
	process.exit(0);
}

mkdirSync(outDir, { recursive: true });
for (const name of ['moonlite_studio.js', 'moonlite_studio.wasm']) {
	copyFileSync(join(wasmDir, name), join(outDir, name));
}
console.log('[MoonLite] copied studio-wasm artifacts into out/vs/workbench/contrib/moonlite/worker.');
