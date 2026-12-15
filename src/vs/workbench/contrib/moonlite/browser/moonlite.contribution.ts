/*---------------------------------------------------------------------------------------------
 *  Copyright (c) MoonLite Engine. All rights reserved.
 *  Licensed under the MIT License. See License.txt in the project root for license information.
 *--------------------------------------------------------------------------------------------*/

import { getWindow } from '../../../../base/browser/dom.js';
import { Codicon } from '../../../../base/common/codicons.js';
import { toDisposable } from '../../../../base/common/lifecycle.js';
import { FileAccess } from '../../../../base/common/network.js';
import { localize, localize2 } from '../../../../nls.js';
import { IConfigurationService } from '../../../../platform/configuration/common/configuration.js';
import { IContextKeyService } from '../../../../platform/contextkey/common/contextkey.js';
import { IContextMenuService } from '../../../../platform/contextview/browser/contextView.js';
import { IHoverService } from '../../../../platform/hover/browser/hover.js';
import { IInstantiationService } from '../../../../platform/instantiation/common/instantiation.js';
import { SyncDescriptor } from '../../../../platform/instantiation/common/descriptors.js';
import { IKeybindingService } from '../../../../platform/keybinding/common/keybinding.js';
import { IOpenerService } from '../../../../platform/opener/common/opener.js';
import { Registry } from '../../../../platform/registry/common/platform.js';
import { registerIcon } from '../../../../platform/theme/common/iconRegistry.js';
import { IThemeService } from '../../../../platform/theme/common/themeService.js';
import { ViewPane, IViewPaneOptions } from '../../../browser/parts/views/viewPane.js';
import { ViewPaneContainer } from '../../../browser/parts/views/viewPaneContainer.js';
import {
	Extensions as ViewExtensions,
	IViewContainersRegistry,
	IViewDescriptor,
	IViewsRegistry,
	IViewDescriptorService,
	ViewContainerLocation
} from '../../../common/views.js';

type StudioCommand = { type: string } & Record<string, unknown>;

type StudioSchema = {
	components?: { name?: string; fields?: { label?: string }[] }[];
};

type StudioEntity = {
	id?: number;
	index: number;
	generation: number;
	name: string;
	depth: number;
	selected?: boolean;
	components?: string[];
};

type WorkerEvent =
	| {
		type: 'ready';
		apiVersion: number;
		schemaVersion?: number;
		adapter: string;
		width: number;
		height: number;
		snapshotBytes?: number;
	}
	| { type: 'stats'; frames: number; snapshotSeq?: number }
	| { type: 'error'; error: string }
	| { type: 'command.result' | 'play.result'; ok: boolean; code?: number; error?: string }
	| { type: 'schema'; ok: boolean; schemaVersion?: number; schema?: StudioSchema; error?: string }
	| {
		type: 'snapshot';
		ok: boolean;
		entities?: { entities?: StudioEntity[] };
		profiler?: { entities?: number };
		error?: string;
	};

class MoonLiteViewportPane extends ViewPane {
	private canvas!: HTMLCanvasElement;
	private status!: HTMLElement;
	private treeView!: HTMLElement;
	private schemaView!: HTMLElement;
	private worker: Worker | undefined;
	private dragOrigin: { x: number; y: number } | undefined;
	private frames = 0;
	private adapter = 'starting';

	constructor(
		options: IViewPaneOptions,
		@IKeybindingService keybindingService: IKeybindingService,
		@IContextMenuService contextMenuService: IContextMenuService,
		@IConfigurationService configurationService: IConfigurationService,
		@IContextKeyService contextKeyService: IContextKeyService,
		@IViewDescriptorService viewDescriptorService: IViewDescriptorService,
		@IInstantiationService instantiationService: IInstantiationService,
		@IOpenerService openerService: IOpenerService,
		@IThemeService themeService: IThemeService,
		@IHoverService hoverService: IHoverService
	) {
		super(
			options,
			keybindingService,
			contextMenuService,
			configurationService,
			contextKeyService,
			viewDescriptorService,
			instantiationService,
			openerService,
			themeService,
			hoverService
		);
	}

	protected override renderBody(container: HTMLElement): void {
		super.renderBody(container);

		const doc = getWindow(container).document;
		const root = doc.createElement('div');
		root.style.display = 'flex';
		root.style.flexDirection = 'column';
		root.style.height = '100%';
		root.style.background = '#0b1220';

		const toolbar = doc.createElement('div');
		toolbar.style.display = 'flex';
		toolbar.style.flexWrap = 'wrap';
		toolbar.style.gap = '4px';
		toolbar.style.padding = '6px';
		toolbar.style.background = '#111827';
		root.appendChild(toolbar);

		this.status = doc.createElement('div');
		this.status.style.padding = '4px 8px';
		this.status.style.font = '11px ui-monospace, monospace';
		this.status.style.color = '#93c5fd';
		this.status.textContent = 'MoonLite Studio: booting worker';
		root.appendChild(this.status);

		this.canvas = doc.createElement('canvas');
		this.canvas.style.display = 'block';
		this.canvas.style.flex = '1 1 auto';
		this.canvas.style.width = '100%';
		this.canvas.style.minHeight = '120px';
		this.canvas.style.background = '#0a0f18';
		this.canvas.style.touchAction = 'none';
		root.appendChild(this.canvas);

		this.treeView = doc.createElement('div');
		this.treeView.style.maxHeight = '24%';
		this.treeView.style.overflow = 'auto';
		this.treeView.style.padding = '4px 8px';
		this.treeView.style.font = '11px ui-monospace, monospace';
		this.treeView.style.color = '#e2e8f0';
		this.treeView.style.background = '#0f172a';
		this.treeView.textContent = 'Scene tree pending';
		root.appendChild(this.treeView);

		this.schemaView = doc.createElement('div');
		this.schemaView.style.maxHeight = '24%';
		this.schemaView.style.overflow = 'auto';
		this.schemaView.style.padding = '4px 8px';
		this.schemaView.style.font = '11px ui-monospace, monospace';
		this.schemaView.style.whiteSpace = 'pre';
		this.schemaView.style.color = '#cbd5e1';
		this.schemaView.style.background = '#111827';
		this.schemaView.textContent = 'Reflection schema pending';
		root.appendChild(this.schemaView);

		container.appendChild(root);

		this.addButton(toolbar, localize('moonlite.play', 'Play'), () => this.postPlay(1));
		this.addButton(toolbar, localize('moonlite.pause', 'Pause'), () => this.postPlay(2));
		this.addButton(toolbar, localize('moonlite.step', 'Step'), () => this.postPlay(3));
		this.addButton(toolbar, localize('moonlite.eject', 'Eject'), () => this.postPlay(0));
		this.addButton(toolbar, localize('moonlite.addEntity', 'Add Entity'), () => this.sendCommands([{
			type: 'EntityCreate', name: 'Entity'
		}]));
		this.addButton(toolbar, localize('moonlite.undo', 'Undo'), () => this.worker?.postMessage({ type: 'undo' }));
		this.addButton(toolbar, localize('moonlite.redo', 'Redo'), () => this.worker?.postMessage({ type: 'redo' }));
		this.addButton(toolbar, localize('moonlite.refresh', 'Refresh'), () => this.requestSnapshot());

		this.registerCanvasListeners();
		this.startWorker();
	}

	protected override layoutBody(height: number, width: number): void {
		super.layoutBody(height, width);

		if (!this.canvas) {
			return;
		}
		const dpr = getWindow(this.canvas).devicePixelRatio || 1;
		const canvasWidth = Math.max(1, Math.floor(width * dpr));
		const canvasHeight = Math.max(1, Math.floor(Math.max(1, height - 140) * dpr));
		if (this.canvas.width !== canvasWidth || this.canvas.height !== canvasHeight) {
			this.canvas.width = canvasWidth;
			this.canvas.height = canvasHeight;
			this.worker?.postMessage({ type: 'resize', width: canvasWidth, height: canvasHeight });
		}
	}

	override dispose(): void {
		this.worker?.postMessage({ type: 'dispose' });
		this.worker?.terminate();
		this.worker = undefined;
		super.dispose();
	}

	private addButton(parent: HTMLElement, label: string, onClick: () => void): void {
		const doc = getWindow(parent).document;
		const button = doc.createElement('button');
		button.type = 'button';
		button.textContent = label;
		button.title = label;
		button.style.font = '11px ui-monospace, monospace';
		button.style.color = '#e2e8f0';
		button.style.background = '#1f2937';
		button.style.border = '1px solid #334155';
		button.style.borderRadius = '4px';
		button.style.padding = '3px 7px';
		button.style.cursor = 'pointer';
		button.onclick = onClick;
		parent.appendChild(button);
	}

	private registerCanvasListeners(): void {
		const canvas = this.canvas;
		const onPointerDown = (event: PointerEvent): void => {
			this.dragOrigin = { x: event.clientX, y: event.clientY };
			canvas.setPointerCapture(event.pointerId);
		};
		const onPointerMove = (event: PointerEvent): void => {
			if (!this.dragOrigin) {
				return;
			}
			const dx = event.clientX - this.dragOrigin.x;
			const dy = event.clientY - this.dragOrigin.y;
			this.dragOrigin = { x: event.clientX, y: event.clientY };
			this.postInput(0, 0, dx, dy, event.buttons & 1 ? 1 : 0);
		};
		const onPointerUp = (): void => {
			this.dragOrigin = undefined;
		};
		const onWheel = (event: WheelEvent): void => {
			event.preventDefault();
			this.worker?.postMessage({ type: 'input', wheel: event.deltaY });
		};

		canvas.addEventListener('pointerdown', onPointerDown);
		canvas.addEventListener('pointermove', onPointerMove);
		canvas.addEventListener('pointerup', onPointerUp);
		canvas.addEventListener('wheel', onWheel, { passive: false });
		this._register(toDisposable(() => {
			canvas.removeEventListener('pointerdown', onPointerDown);
			canvas.removeEventListener('pointermove', onPointerMove);
			canvas.removeEventListener('pointerup', onPointerUp);
			canvas.removeEventListener('wheel', onWheel);
		}));
	}

	private startWorker(): void {
		const workerUrl = FileAccess
			.asBrowserUri('vs/workbench/contrib/moonlite/worker/moonliteViewport.worker.js')
			.toString(true);
		const wasmLoaderUrl = FileAccess
			.asBrowserUri('vs/workbench/contrib/moonlite/worker/moonlite_studio.js')
			.toString(true);
		const bootstrap = `importScripts(${JSON.stringify(workerUrl)});`;
		const blobUrl = URL.createObjectURL(new Blob([bootstrap], { type: 'application/javascript' }));

		const worker = new Worker(blobUrl, { name: 'MoonLiteViewportWorker', type: 'classic' });
		this.worker = worker;
		this._register(toDisposable(() => {
			worker.terminate();
			URL.revokeObjectURL(blobUrl);
		}));

		worker.onmessage = event => this.onWorkerMessage(event.data as WorkerEvent);
		worker.onerror = event => this.setStatus(`MoonLite Studio worker error: ${event.message}`);

		const offscreen = this.canvas.transferControlToOffscreen();
		const snapshotBytes = 64 * 1024;
		const sab = typeof SharedArrayBuffer === 'undefined' ? undefined : new SharedArrayBuffer(snapshotBytes);
		const initMessage: Record<string, unknown> = {
			type: 'init',
			canvas: offscreen,
			moduleUrl: wasmLoaderUrl,
			width: Math.max(1, this.canvas.width),
			height: Math.max(1, this.canvas.height),
			snapshotBytes
		};
		if (sab) {
			initMessage.sab = sab;
		}
		worker.postMessage(initMessage, [offscreen]);
	}

	private onWorkerMessage(message: WorkerEvent): void {
		switch (message.type) {
			case 'ready':
				this.adapter = message.adapter;
				this.setStatus(`MoonLite Studio · ${this.adapter} · API ${message.apiVersion}`);
				this.worker?.postMessage({ type: 'schema' });
				this.requestSnapshot();
				break;
			case 'stats':
				this.frames = message.frames;
				this.setStatus(`MoonLite Studio · ${this.adapter} · ${this.frames} frames`);
				this.requestSnapshot();
				break;
			case 'error':
				this.setStatus(`MoonLite Studio error: ${message.error}`);
				break;
			case 'command.result':
			case 'play.result':
				if (!message.ok) {
					this.setStatus(`MoonLite Studio: command failed (${message.code ?? 'unknown'})`);
				}
				break;
			case 'schema':
				if (message.ok && message.schema) {
					this.renderSchema(message.schema);
				}
				break;
			case 'snapshot':
				if (message.ok) {
					this.renderEntities(message.entities?.entities ?? []);
					if (message.profiler?.entities !== undefined) {
						this.setStatus(`MoonLite Studio · ${this.adapter} · ${message.profiler.entities} entities`);
					}
				}
				break;
		}
	}

	private renderEntities(entities: StudioEntity[]): void {
		const doc = getWindow(this.treeView).document;
		this.treeView.replaceChildren();
		if (entities.length === 0) {
			this.treeView.textContent = 'Scene tree: no entities';
			return;
		}
		for (const entity of entities) {
			const row = doc.createElement('div');
			row.style.paddingLeft = `${6 + entity.depth * 12}px`;
			row.style.cursor = 'pointer';
			const marker = entity.selected ? '>' : '-';
			const components = entity.components?.join(', ') ?? '';
			row.textContent = `${marker} ${entity.name} #${entity.index}${components ? ` [${components}]` : ''}`;
			row.onclick = () => this.sendCommands([{
				type: 'SelectionSet',
				entity: { index: entity.index, generation: entity.generation }
			}]);
			this.treeView.appendChild(row);
		}
	}

	private renderSchema(schema: StudioSchema): void {
		const lines = (schema.components ?? []).map(component =>
			`${component.name ?? 'Component'}: ${(component.fields ?? []).map(field => field.label ?? '').join(', ')}`);
		this.schemaView.textContent = lines.length ? lines.join('\n') : 'Reflection schema: no components';
	}

	private setStatus(text: string): void {
		if (this.status) {
			this.status.textContent = text;
		}
	}

	private requestSnapshot(): void {
		this.worker?.postMessage({ type: 'snapshot' });
	}

	private sendCommands(commands: StudioCommand[]): void {
		this.worker?.postMessage({ type: 'command', commands });
		this.requestSnapshot();
	}

	private postPlay(op: number): void {
		this.worker?.postMessage({ type: 'play', op });
	}

	private postInput(moveX: number, moveY: number, lookX: number, lookY: number, buttonsMask: number): void {
		this.worker?.postMessage({ type: 'input', moveX, moveY, lookX, lookY, buttonsMask });
	}
}

const moonLiteViewIcon = registerIcon(
	'moonlite-view-icon',
	Codicon.beaker,
	localize('moonliteViewIcon', 'MoonLite Studio view icon.')
);

const viewContainer = Registry
	.as<IViewContainersRegistry>(ViewExtensions.ViewContainersRegistry)
	.registerViewContainer({
		id: 'workbench.view.moonlite',
		title: localize2('moonlite', 'MoonLite Studio'),
		icon: moonLiteViewIcon,
		ctorDescriptor: new SyncDescriptor(ViewPaneContainer, ['workbench.view.moonlite', {
			mergeViewWithContainerWhenSingleView: true
		}]),
		storageId: 'workbench.view.moonlite',
		hideIfEmpty: false,
		order: 10
	}, ViewContainerLocation.Sidebar, { doNotRegisterOpenCommand: true });

const viewDescriptor: IViewDescriptor = {
	id: 'moonlite.viewport',
	name: localize2('moonliteViewport', 'MoonLite Viewport'),
	containerIcon: moonLiteViewIcon,
	ctorDescriptor: new SyncDescriptor(MoonLiteViewportPane),
	canToggleVisibility: false,
	canMoveView: false
};

Registry
	.as<IViewsRegistry>(ViewExtensions.ViewsRegistry)
	.registerViews([viewDescriptor], viewContainer);
