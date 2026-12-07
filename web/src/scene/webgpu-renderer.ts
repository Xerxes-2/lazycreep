/**
 * 用共用设备（shared-gpu.ts）建 Pixi 的 WebGPU 渲染器。单独一个模块、由 pixi-scene-view.ts 动态导入：
 * WebGPU 渲染器留在按需加载的分块里，选 WebGL 时不加载（与 Pixi 的 autoDetectRenderer 一样）。
 */
import { WebGPURenderer, type GPU as PixiGpu, type Renderer } from "pixi.js";
import type { SharedGpu } from "./shared-gpu.ts";

export interface WebGPURendererOptions {
  readonly width: number;
  readonly height: number;
  readonly resolution: number;
  readonly gpu: SharedGpu;
}

export async function createWebGPURenderer(options: WebGPURendererOptions): Promise<Renderer> {
  const renderer = new WebGPURenderer();
  await renderer.init({
    width: options.width,
    height: options.height,
    resolution: options.resolution,
    autoDensity: true,
    antialias: true,
    gpu: options.gpu as unknown as PixiGpu,
  });
  return renderer;
}

/**
 * 设备丢失重建后换上新设备：与 Pixi 自己恢复设备时做的一样（GpuDeviceSystem._setGpu：记下新设备、
 * 广播 contextChange，各系统重建 GPU 侧资源）。外部给的设备 Pixi 不自己恢复，只能走这个内部方法
 */
export function restoreWebGPURenderer(renderer: unknown, gpu: SharedGpu): void {
  (renderer as { device?: { _setGpu?(gpu: SharedGpu): void } }).device?._setGpu?.(gpu);
}
