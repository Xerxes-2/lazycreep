import { describe, expect, it, vi } from "vitest";
import { createGpuShare, type GpuAdapterLike, type GpuDeviceLike, type NavigatorGpuLike } from "./shared-gpu.ts";

/** 可控的假 WebGPU：记下建了哪些设备，可以让某个设备丢失 */
function fakeGpu(options: { adapter?: boolean } = {}) {
  const devices: { device: GpuDeviceLike; lose(reason: string): void; descriptor: unknown }[] = [];
  const adapter: GpuAdapterLike = {
    features: { has: (feature) => feature === "texture-compression-astc" },
    limits: { maxSampledTexturesPerShaderStage: 16, maxSamplersPerShaderStage: 16, minUniformBufferOffsetAlignment: 256 },
    requestDevice: async (descriptor) => {
      let lose!: (reason: string) => void;
      const lost = new Promise<{ reason: string }>((resolve) => (lose = (reason) => resolve({ reason })));
      const device: GpuDeviceLike = { lost, queue: { onSubmittedWorkDone: async () => undefined } };
      devices.push({ device, lose, descriptor });
      return device;
    },
  };
  const nav: NavigatorGpuLike = { requestAdapter: vi.fn(async () => (options.adapter === false ? null : adapter)) };
  return { nav, devices };
}

const settle = () => new Promise((resolve) => setTimeout(resolve, 0));

describe("共用 WebGPU 设备", () => {
  it("同时与先后拿的视图都用同一个设备；特性按适配器支持的要", async () => {
    const { nav, devices } = fakeGpu();
    const share = createGpuShare(() => nav);
    const [a, b] = await Promise.all([share.acquire(() => {}), share.acquire(() => {})]);
    const c = await share.acquire(() => {});
    expect(devices).toHaveLength(1);
    expect(a!.gpu.device).toBe(devices[0]!.device);
    expect(b!.gpu).toBe(a!.gpu);
    expect(c!.gpu).toBe(a!.gpu);
    expect(devices[0]!.descriptor).toMatchObject({ requiredFeatures: ["texture-compression-astc"], requiredLimits: { minUniformBufferOffsetAlignment: 256 } });
  });

  it("没有 navigator.gpu 或没有适配器时给 undefined；失败不缓存，下次再试", async () => {
    expect(await createGpuShare(() => undefined).acquire(() => {})).toBeUndefined();

    const { nav } = fakeGpu({ adapter: false });
    const share = createGpuShare(() => nav);
    expect(await share.acquire(() => {})).toBeUndefined();
    expect(await share.acquire(() => {})).toBeUndefined();
    expect(nav.requestAdapter).toHaveBeenCalledTimes(2);
  });

  it("设备丢失：重建一个，交给仍在用的视图（放掉的不给）；之后拿的也是新设备", async () => {
    const { nav, devices } = fakeGpu();
    const share = createGpuShare(() => nav);
    const kept = vi.fn();
    const gone = vi.fn();
    await share.acquire(kept);
    (await share.acquire(gone))!.release();

    devices[0]!.lose("unknown");
    await settle();
    expect(devices).toHaveLength(2);
    expect(kept).toHaveBeenCalledExactlyOnceWith({ adapter: expect.anything(), device: devices[1]!.device });
    expect(gone).not.toHaveBeenCalled();
    expect((await share.acquire(() => {}))!.gpu.device).toBe(devices[1]!.device);
  });

  it("没有视图在用时丢失：不立即重建，等下次用到", async () => {
    const { nav, devices } = fakeGpu();
    const share = createGpuShare(() => nav);
    (await share.acquire(() => {}))!.release();
    devices[0]!.lose("unknown");
    await settle();
    expect(devices).toHaveLength(1);
    expect((await share.acquire(() => {}))!.gpu.device).toBe(devices[1]!.device);
  });

  it("主动销毁不算丢失：不重建", async () => {
    const { nav, devices } = fakeGpu();
    const share = createGpuShare(() => nav);
    const restore = vi.fn();
    await share.acquire(restore);
    devices[0]!.lose("destroyed");
    await settle();
    expect(devices).toHaveLength(1);
    expect(restore).not.toHaveBeenCalled();
  });
});
