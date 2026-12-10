/**
 * Cornerstone3D rendering for a single study.
 *
 * Images are loaded with the `wadouri:` scheme: each imageId points at the
 * gateway, which streams a DICOM Part 10 instance retrieved over WADO-RS. That
 * way the browser never needs the PACS URL or credentials, and any DICOMweb
 * server works without client-side metadata plumbing.
 */
import * as cornerstone from '@cornerstonejs/core';
import * as cornerstoneTools from '@cornerstonejs/tools';
import dicomImageLoader from '@cornerstonejs/dicom-image-loader';
import { api } from './api.js';

const { ToolGroupManager, WindowLevelTool, PanTool, ZoomTool, StackScrollTool, LengthTool, ProbeTool } =
  cornerstoneTools;
const { MouseBindings } = cornerstoneTools.Enums;

const EVENTS = cornerstone.Enums.Events;
const PRIMARY_TOOLS = ['WindowLevel', 'Pan', 'Zoom', 'Length', 'Probe'];

let coreReady = null;

export function initCornerstone() {
  if (!coreReady) {
    coreReady = (async () => {
      await cornerstone.init();
      dicomImageLoader.init({
        maxWebWorkers: Math.max(1, Math.min(4, (navigator.hardwareConcurrency || 2) - 1)),
      });
      await cornerstoneTools.init();
      console.info('[viewer] Cornerstone3D ready');
    })();
  }
  return coreReady;
}

export class StudyViewer {
  constructor({ element, onImageChange, onVoiChange, onError }) {
    this.element = element;
    this.onImageChange = onImageChange || (() => {});
    this.onVoiChange = onVoiChange || (() => {});
    this.onError = onError || (() => {});

    const suffix = Math.random().toString(36).slice(2, 8);
    this.engineId = `inf-engine-${suffix}`;
    this.viewportId = `inf-viewport-${suffix}`;
    this.toolGroupId = `inf-tools-${suffix}`;

    this.engine = null;
    this.viewport = null;
    this.toolGroup = null;
    this.imageIds = [];
    this.activeTool = 'WindowLevel';
    this.cineTimer = null;

    this.handleNewImage = (event) => {
      const detail = event.detail || {};
      const index = typeof detail.imageIdIndex === 'number' ? detail.imageIdIndex : this.getIndex();
      this.onImageChange(index, this.imageIds.length);
    };
    this.handleVoi = () => {
      this.onVoiChange(this.getVoi());
    };
  }

  async mount() {
    if (this.viewport) return;
    await initCornerstone();

    this.engine = new cornerstone.RenderingEngine(this.engineId);
    this.engine.enableElement({
      viewportId: this.viewportId,
      type: cornerstone.Enums.ViewportType.STACK,
      element: this.element,
      defaultOptions: { background: [0, 0, 0] },
    });
    this.viewport = this.engine.getViewport(this.viewportId);

    this.toolGroup = ToolGroupManager.createToolGroup(this.toolGroupId);
    for (const tool of [WindowLevelTool, PanTool, ZoomTool, LengthTool, ProbeTool]) {
      this.toolGroup.addTool(tool.toolName);
    }
    this.toolGroup.addTool(StackScrollTool.toolName);

    this.toolGroup.setToolActive(StackScrollTool.toolName, {
      bindings: [{ mouseButton: MouseBindings.Wheel }],
    });
    this.toolGroup.setToolActive(PanTool.toolName, {
      bindings: [{ mouseButton: MouseBindings.Auxiliary }],
    });
    this.toolGroup.setToolActive(ZoomTool.toolName, {
      bindings: [{ mouseButton: MouseBindings.Secondary }],
    });
    this.setTool('WindowLevel');

    this.toolGroup.addViewport(this.viewportId, this.engineId);

    this.element.addEventListener(EVENTS.STACK_NEW_IMAGE, this.handleNewImage);
    this.element.addEventListener(EVENTS.VOI_MODIFIED, this.handleVoi);
  }

  /** @param {Array} instances normalized instance list for one series */
  async loadSeries(instances) {
    await this.mount();
    this.stopCine();

    const origin = window.location.origin;
    this.imageIds = instances.map(
      (instance) => `wadouri:${origin}${api.instanceUrl(instance)}`,
    );

    if (this.imageIds.length === 0) {
      this.onError('This series contains no images.');
      return;
    }

    try {
      await this.viewport.setStack(this.imageIds, 0);
      this.engine.resize(true);
      this.viewport.resetCamera();
      this.viewport.render();
      this.onImageChange(this.getIndex(), this.imageIds.length);
      this.onVoiChange(this.getVoi());
    } catch (error) {
      console.error('[viewer] setStack failed', error);
      this.onError(`Could not load the series: ${error?.message || error}`);
    }
  }

  resize() {
    try {
      this.engine?.resize(true);
      this.viewport?.render();
    } catch (error) {
      console.warn('[viewer] resize failed', error);
    }
  }

  setTool(toolName) {
    this.activeTool = toolName;
    if (!this.toolGroup) return;
    for (const name of PRIMARY_TOOLS) {
      this.toolGroup.setToolPassive(name);
    }
    const bindings = [{ mouseButton: MouseBindings.Primary }];
    this.toolGroup.setToolActive(toolName, { bindings });
  }

  getIndex() {
    if (!this.viewport) return 0;
    try {
      return this.viewport.getCurrentImageIdIndex?.() ?? 0;
    } catch {
      return 0;
    }
  }

  gotoIndex(index) {
    if (!this.viewport || this.imageIds.length === 0) return;
    const clamped = Math.max(0, Math.min(this.imageIds.length - 1, index));
    try {
      this.viewport.setImageIdIndex(clamped);
      this.viewport.render();
    } catch (error) {
      console.warn('[viewer] could not change image', error);
    }
  }

  step(delta) {
    this.gotoIndex(this.getIndex() + delta);
  }

  getVoi() {
    if (!this.viewport) return null;
    try {
      const properties = this.viewport.getProperties?.() || {};
      return properties.voiRange || null;
    } catch {
      return null;
    }
  }

  async resetView() {
    if (!this.viewport) return;
    this.viewport.resetCamera();
    this.viewport.resetProperties();
    this.viewport.render();
    this.onVoiChange(this.getVoi());
  }

  toggleInvert() {
    if (!this.viewport) return false;
    const properties = this.viewport.getProperties?.() || {};
    const next = !properties.invert;
    this.viewport.setProperties({ invert: next });
    this.viewport.render();
    return next;
  }

  toggleCine(intervalMs = 110) {
    if (this.cineTimer) {
      this.stopCine();
      return false;
    }
    this.cineTimer = window.setInterval(() => {
      if (this.imageIds.length <= 1) return;
      const next = (this.getIndex() + 1) % this.imageIds.length;
      this.gotoIndex(next);
    }, intervalMs);
    return true;
  }

  stopCine() {
    if (this.cineTimer) {
      window.clearInterval(this.cineTimer);
      this.cineTimer = null;
    }
  }

  destroy() {
    this.stopCine();
    this.element.removeEventListener(EVENTS.STACK_NEW_IMAGE, this.handleNewImage);
    this.element.removeEventListener(EVENTS.VOI_MODIFIED, this.handleVoi);
    try {
      if (this.toolGroup) ToolGroupManager.destroyToolGroup(this.toolGroupId);
    } catch (error) {
      console.warn('[viewer] tool group cleanup failed', error);
    }
    try {
      this.engine?.destroy();
    } catch (error) {
      console.warn('[viewer] engine cleanup failed', error);
    }
    this.toolGroup = null;
    this.viewport = null;
    this.engine = null;
    this.imageIds = [];
  }
}
