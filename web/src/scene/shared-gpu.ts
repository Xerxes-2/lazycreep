/**
 * 全页共用一个 WebGPU 设备：room、map、minimap 各自的 Pixi 渲染器都用它（Pixi 的 `gpu` 选项），
 * 不再每个视图各建一个设备，也不走 Pixi 的 isWebGPUSupported（它为探测再建一个设备且不销毁）。
 *
 * - 请求的特性与限制照 Pixi 自己建设备时（GpuDeviceSystem._createDeviceAndAdaptor）
 * - 外部给的设备 Pixi 不负责恢复，也不在渲染器销毁时销毁：这里负责。设备丢失（不是主动 destroy）时重建一个，
 *   交给所有在用的视图（各自换上新设备并补画）；没有视图在用时等下次用到再建
 * - 设备随页面常驻：视图来来去去（切房间、切地图）不重建
 */

/** 用到的 WebGPU 形状（项目不引入 WebGPU 的类型声明） */
export interface GpuDeviceLike {
  readonly lost: Promise<{ readonly reason: string; readonly message?: string }>;
  readonly queue: { onSubmittedWorkDone(): Promise<unknown> };
}
export interface GpuAdapterLike {
  readonly features: { has(feature: string): boolean };
  readonly limits: Readonly<Record<string, number>>;
  requestDevice(descriptor: {
    requiredFeatures: string[];
    requiredLimits: Record<string, number | undefined>;
  }): Promise<GpuDeviceLike>;
}
export interface NavigatorGpuLike {
  requestAdapter(): Promise<GpuAdapterLike | null>;
}

/** Pixi 的 `gpu` 选项 */
export interface SharedGpu {
  readonly adapter: GpuAdapterLike;
  readonly device: GpuDeviceLike;
}

export interface GpuLease {
  readonly gpu: SharedGpu;
  /** 视图销毁时调用：不再收到新设备（不销毁共用设备） */
  release(): void;
}

/** Pixi 建设备时按需打开的特性（适配器支持才要） */
const OPTIONAL_FEATURES = [
  "texture-compression-bc",
  "texture-compression-astc",
  "texture-compression-etc2",
  "indirect-first-instance",
  "bgra8unorm-storage",
  "texture-formats-tier1",
];

async function createGpu(navigatorGpu: NavigatorGpuLike): Promise<SharedGpu> {
  const adapter = await navigatorGpu.requestAdapter();
  if (!adapter) throw new Error("WebGPU: requestAdapter returned no adapter");
  const device = await adapter.requestDevice({
    requiredFeatures: OPTIONAL_FEATURES.filter((feature) => adapter.features.has(feature)),
    requiredLimits: {
      maxSampledTexturesPerShaderStage: adapter.limits["maxSampledTexturesPerShaderStage"],
      maxSamplersPerShaderStage: adapter.limits["maxSamplersPerShaderStage"],
      minUniformBufferOffsetAlignment: adapter.limits["minUniformBufferOffsetAlignment"],
    },
  });
  return { adapter, device };
}

export interface GpuShare {
  /** 拿到共用设备；WebGPU 不可用时 undefined。设备丢失重建后 onRestore 收到新设备 */
  acquire(onRestore: (gpu: SharedGpu) => void): Promise<GpuLease | undefined>;
}

export function createGpuShare(navigatorGpu: () => NavigatorGpuLike | undefined): GpuShare {
  let current: Promise<SharedGpu> | undefined;
  const users = new Set<(gpu: SharedGpu) => void>();

  const obtain = (): Promise<SharedGpu> => {
    if (current) return current;
    const nav = navigatorGpu();
    if (!nav) return Promise.reject(new Error("WebGPU: no navigator.gpu"));
    const made = createGpu(nav);
    current = made;
    made.then(
      (gpu) => {
        void gpu.device.lost.then((info) => {
          if (current !== made) return;
          current = undefined;
          // 主动销毁不算丢失（本模块从不销毁，留着这条以防万一）
          if (info.reason === "destroyed" || users.size === 0) return;
          obtain().then(
            (next) => {
              for (const restore of [...users]) restore(next);
            },
            () => undefined,
          );
        });
      },
      () => {
        // 失败不缓存：下次用到再试
        if (current === made) current = undefined;
      },
    );
    return made;
  };

  return {
    async acquire(onRestore) {
      let gpu: SharedGpu;
      try {
        gpu = await obtain();
      } catch {
        return undefined;
      }
      users.add(onRestore);
      return { gpu, release: () => void users.delete(onRestore) };
    },
  };
}

/** 全页共用的一份 */
export const pageGpu: GpuShare = createGpuShare(
  () => (globalThis.navigator as { gpu?: NavigatorGpuLike } | undefined)?.gpu,
);
