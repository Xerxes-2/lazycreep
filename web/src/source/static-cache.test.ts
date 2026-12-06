/**
 * 静态数据缓存（#35）：Shard 列表与世界尺寸在同一 Source 内在途去重，并按 Server 持久化到本地存储；
 * 新鲜时不发请求，过期后先给旧值、后台刷新。用记账的假 Source 与内存存储观察请求次数。
 */
import { describe, expect, it } from "vitest";
import { FixtureSource, fixtureBundle } from "./fixture-source.ts";
import { SERVER_PRESETS } from "./servers.ts";
import { SourceError, type ServerConfig, type ServerVersion, type ShardInfo, type Source, type UserInfo, type WorldSize } from "./source.ts";
import { ME_REUSE_MS, SHARDS_FRESH_MS, WORLD_SIZE_FRESH_MS, readCachedUserId, staticCached } from "./static-cache.ts";

const bundle = fixtureBundle(
  Object.values(
    import.meta.glob<unknown>("../../../fixtures/season/*.json", {
      eager: true,
      import: "default",
    }),
  ),
);

const SEASON = SERVER_PRESETS.season;
const MMO = SERVER_PRESETS.mmo;

interface Pending<T> {
  readonly resolve: (value: T) => void;
  readonly reject: (error: unknown) => void;
}

/** 记下每次 getShards / getWorldSize，响应由测试放行 */
function network() {
  const shards: Pending<readonly ShardInfo[]>[] = [];
  const sizes: { shard: string; pending: Pending<WorldSize> }[] = [];
  const versions: Pending<ServerVersion>[] = [];
  const factory = (server: ServerConfig): Source => {
    const base = new FixtureSource({ ...bundle, server }, { speed: Infinity });
    base.getShards = () => new Promise((resolve, reject) => shards.push({ resolve, reject }));
    base.getWorldSize = (shard) =>
      new Promise((resolve, reject) => sizes.push({ shard, pending: { resolve, reject } }));
    base.getVersion = () => new Promise((resolve, reject) => versions.push({ resolve, reject }));
    return base;
  };
  return { factory, shards, sizes, versions };
}

/** 内存里的 localStorage */
function memoryStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => void map.set(key, value),
    keys: () => [...map.keys()],
  };
}

const LIST: readonly ShardInfo[] = [{ name: "shardSeason", rooms: 2628, users: 68, tickMs: 3790 }];
const LIST2: readonly ShardInfo[] = [{ name: "shardSeason", rooms: 2700, users: 70, tickMs: 3500 }];
const SIZE: WorldSize = { width: 102, height: 102 };

const flush = () => new Promise((r) => setTimeout(r, 0));

describe("静态数据：在途去重", () => {
  it("同时多处要 Shard 列表只发一个请求，大家拿到同一结果", async () => {
    const net = network();
    const source = staticCached(net.factory, { storage: memoryStorage() })(SEASON, "t");
    const a = source.getShards();
    const b = source.getShards();
    const c = source.getShards();
    expect(net.shards).toHaveLength(1);
    net.shards[0]!.resolve(LIST);
    expect(await Promise.all([a, b, c])).toEqual([LIST, LIST, LIST]);
  });

  it("世界尺寸按 Shard 去重：同一 Shard 一个请求，不同 Shard 各一个", async () => {
    const net = network();
    const source = staticCached(net.factory, { storage: memoryStorage() })(SEASON, "t");
    void source.getWorldSize("shard0");
    void source.getWorldSize("shard0");
    void source.getWorldSize("shard1");
    expect(net.sizes.map((s) => s.shard)).toEqual(["shard0", "shard1"]);
  });

  it("失败不缓存：之后再要会重新请求", async () => {
    const net = network();
    const source = staticCached(net.factory, { storage: memoryStorage() })(SEASON, "t");
    const failed = source.getShards();
    net.shards[0]!.reject(new Error("down"));
    await expect(failed).rejects.toThrow("down");
    void source.getShards();
    expect(net.shards).toHaveLength(2);
  });
});

describe("当前用户：在途去重与按 token 指纹持久化", () => {
  it("首次同时多处要只发一次；首次失败不缓存，下次重取；60 秒内复用，过期后先给旧值并后台刷新", async () => {
    const calls: Pending<UserInfo>[] = [];
    const factory = (server: ServerConfig): Source => {
      const base = new FixtureSource({ ...bundle, server }, { speed: Infinity });
      base.getMe = () => new Promise((resolve, reject) => calls.push({ resolve, reject }));
      return base;
    };
    const storage = memoryStorage();
    const time = { now: 1_000_000 };
    const token = "secret-full-token";
    const source = staticCached(factory, { storage, now: () => time.now })(SEASON, token);

    // 首次失败不缓存
    const firstFail = source.getMe();
    calls[0]!.reject(new Error("down"));
    await expect(firstFail).rejects.toThrow("down");

    const me: UserInfo = { id: "u1", username: "me", rooms: { shardSeason: ["W13S28"] } };
    const both = Promise.all([source.getMe(), source.getMe()]);
    expect(calls).toHaveLength(2);
    calls[1]!.resolve(me);
    expect(await both).toEqual([me, me]);
    expect(readCachedUserId(storage, SEASON.id, token)).toBe("u1");
    // 明文 token 绝不落进运行缓存
    for (const key of storage.keys()) expect(storage.getItem(key)).not.toContain(token);

    time.now += ME_REUSE_MS - 1;
    expect(await source.getMe()).toEqual(me);
    expect(calls).toHaveLength(2);

    // 过期且刷新页面（新 Source）、HTTP 挂掉时：直接给旧值，后台失败也不丢
    time.now += 2;
    const reloaded = staticCached(factory, { storage, now: () => time.now })(SEASON, token);
    expect(await reloaded.getMe()).toEqual(me);
    expect(calls).toHaveLength(3);
    calls[2]!.reject(SourceError.fromStatus(502, "/auth/me"));
    await flush();
    expect(await reloaded.getMe()).toEqual(me);
    // 上一轮后台刷新失败未更新时间戳，这里再触发一次并成功更新房间列表
    const updated: UserInfo = { id: "u1", username: "me", rooms: { shardSeason: ["W13S28", "W12S28"] } };
    calls.at(-1)!.resolve(updated);
    await flush();
    expect(await reloaded.getMe()).toEqual(updated);
  });

  it("换了 token 不用上一个账号的缓存；token 被拒（401）时清除缓存", async () => {
    const calls: Pending<UserInfo>[] = [];
    const factory = (server: ServerConfig): Source => {
      const base = new FixtureSource({ ...bundle, server }, { speed: Infinity });
      base.getMe = () => new Promise((resolve, reject) => calls.push({ resolve, reject }));
      return base;
    };
    const storage = memoryStorage();
    let now = 1_000_000;
    const cached = staticCached(factory, { storage, now: () => now });
    const first = cached(SEASON, "token-a").getMe();
    calls[0]!.resolve({ id: "u1", username: "alice", rooms: {} });
    await first;

    expect(readCachedUserId(storage, SEASON.id, "token-b")).toBeUndefined();
    const other = cached(SEASON, "token-b").getMe();
    expect(calls).toHaveLength(2);
    calls[1]!.resolve({ id: "u2", username: "bob", rooms: {} });
    expect(await other).toEqual({ id: "u2", username: "bob", rooms: {} });

    // 过期后后台刷新收到 401：清掉缓存，之后再要直接拒绝
    now += ME_REUSE_MS + 1;
    const revoked = cached(SEASON, "token-b");
    expect(await revoked.getMe()).toEqual({ id: "u2", username: "bob", rooms: {} });
    calls[2]!.reject(SourceError.fromStatus(401, "/auth/me"));
    await flush();
    expect(readCachedUserId(storage, SEASON.id, "token-b")).toBeUndefined();
    const afterRevoke = revoked.getMe();
    calls[3]!.reject(SourceError.fromStatus(401, "/auth/me"));
    await expect(afterRevoke).rejects.toMatchObject({ kind: "unauthorized" });
  });
});

describe("赛季服冷启动：HTTP 不可达时的已知兜底", () => {
  it("没有缓存且 HTTP 5xx / 网络失败时，Season 回退到 shardSeason 与 102×102（不持久化，恢复后取真实值）", async () => {
    const storage = memoryStorage();
    const net = network();
    const source = staticCached(net.factory, { storage })(SEASON, "t");

    const shards = source.getShards();
    const size = source.getWorldSize("shardSeason");
    net.shards[0]!.reject(SourceError.fromStatus(502, "/game/shards/info"));
    net.sizes[0]!.pending.reject(new SourceError("network", "fetch failed"));

    expect(await shards).toEqual([{ name: "shardSeason", rooms: 0, users: 0, tickMs: 0 }]);
    expect(await size).toEqual({ width: 102, height: 102, guessed: true });
    expect(storage.keys()).toEqual([]);

    // HTTP 恢复后重新请求真实数据
    const realShards = source.getShards();
    const realSize = source.getWorldSize("shardSeason");
    net.shards[1]!.resolve(LIST);
    net.sizes[1]!.pending.resolve(SIZE);
    expect(await realShards).toEqual(LIST);
    expect(await realSize).toEqual(SIZE);
  });

  it("MMO 或非网络类错误（如 403）不套用赛季服兜底", async () => {
    const net = network();
    const mmo = staticCached(net.factory, { storage: memoryStorage() })(MMO, "t");
    const mmoShards = mmo.getShards();
    net.shards[0]!.reject(SourceError.fromStatus(502, "/game/shards/info"));
    await expect(mmoShards).rejects.toMatchObject({ status: 502 });

    const season = staticCached(net.factory, { storage: memoryStorage() })(SEASON, "t");
    const forbidden = season.getShards();
    net.shards[1]!.reject(SourceError.fromStatus(403, "/game/shards/info"));
    await expect(forbidden).rejects.toMatchObject({ kind: "forbidden" });
  });
});

describe("静态数据：持久化缓存", () => {
  it("没有锚点时猜的世界尺寸不进持久缓存：下次（有了 token）重取", async () => {
    const storage = memoryStorage();
    const first = network();
    const before = staticCached(first.factory, { storage })(SEASON, undefined);
    const size = before.getWorldSize("shardSeason");
    first.sizes[0]!.pending.resolve({ ...SIZE, guessed: true });
    expect(await size).toEqual({ ...SIZE, guessed: true });
    before.close();

    const second = network();
    const after = staticCached(second.factory, { storage })(SEASON, "t");
    void after.getWorldSize("shardSeason");
    expect(second.sizes).toHaveLength(1);
  });

  it("拿到过的 Shard 列表与世界尺寸，下次启动（新的 Source）直接给出，不发请求", async () => {
    const storage = memoryStorage();
    const first = network();
    const before = staticCached(first.factory, { storage })(SEASON, "t");
    const shards = before.getShards();
    const size = before.getWorldSize("shardSeason");
    first.shards[0]!.resolve(LIST);
    first.sizes[0]!.pending.resolve(SIZE);
    await Promise.all([shards, size]);
    before.close();

    const second = network();
    const after = staticCached(second.factory, { storage })(SEASON, "other-token");
    expect(await after.getShards()).toEqual(LIST);
    expect(await after.getWorldSize("shardSeason")).toEqual(SIZE);
    expect(second.shards).toHaveLength(0);
    expect(second.sizes).toHaveLength(0);
  });

  it("同一地址换了世界：缓存的世界核对不上（原点房间不在了）就重取，核对得上就照旧用缓存", async () => {
    const storage = memoryStorage();
    const old: WorldSize = { width: 11, height: 11, origin: { x: 20, y: 0 } };
    const first = network();
    const before = staticCached(first.factory, { storage })(SEASON, "t");
    const got = before.getWorldSize("shard0");
    first.sizes[0]!.pending.resolve(old);
    await got;
    before.close();

    const open = (rooms: Record<string, { status: string }>) => {
      const net = network();
      const factory = (server: ServerConfig): Source => {
        const base = net.factory(server);
        base.getMapStats = (shard) => Promise.resolve({ shard, gameTime: 1, rooms, users: {} });
        return base;
      };
      return { net, source: staticCached(factory, { storage })(SEASON, "t") };
    };

    const kept = open({ E20S0: { status: "normal" }, E30S10: { status: "normal" }, E31S0: { status: "out of borders" } });
    expect(await kept.source.getWorldSize("shard0")).toEqual(old);
    expect(kept.net.sizes).toHaveLength(0);
    kept.source.close();

    const swapped = open({});
    const size = swapped.source.getWorldSize("shard0");
    await flush();
    const now: WorldSize = { width: 11, height: 11, origin: { x: -11, y: -11 } };
    swapped.net.sizes[0]!.pending.resolve(now);
    expect(await size).toEqual(now);
  });

  it("同一原点换了更大的世界（sim 从 11×11 换成 31×31）：边外的房间在世界里，重取", async () => {
    const SIM: ServerConfig = { ...SEASON, id: "custom-sim", apiRoot: "/api", sharded: false };
    const storage = memoryStorage();
    const old: WorldSize = { width: 11, height: 11, origin: { x: 0, y: 0 } };
    const first = network();
    const before = staticCached(first.factory, { storage })(SIM, "t");
    const got = before.getWorldSize("shard0");
    first.sizes[0]!.pending.resolve(old);
    await got;
    before.close();

    const net = network();
    const probed: string[][] = [];
    const factory = (server: ServerConfig): Source => {
      const base = net.factory(server);
      base.getMapStats = (shard, rooms) => {
        probed.push([...rooms]);
        // E0S0–E30S30 都在，别的不答
        const all = Object.fromEntries(rooms.filter((r) => /^E([0-9]|[12][0-9]|30)S([0-9]|[12][0-9]|30)$/.test(r)).map((r) => [r, { status: "normal" }]));
        return Promise.resolve({ shard, gameTime: 1, rooms: all, users: {} });
      };
      return base;
    };
    const size = staticCached(factory, { storage })(SIM, "t").getWorldSize("shard0");
    await flush();
    expect(probed).toEqual([["E0S0", "E10S10", "W0S0", "E0N0", "E11S0", "E0S11"]]);
    const now: WorldSize = { width: 31, height: 31, origin: { x: 0, y: 0 } };
    net.sizes[0]!.pending.resolve(now);
    expect(await size).toEqual(now);
  });

  it("自定义 Server 缓存里是按居中猜的尺寸（旧版没探原点）：居中的左上角房间不在就重取", async () => {
    const SIM: ServerConfig = { ...SEASON, id: "custom-sim", apiRoot: "/api", sharded: false };
    const storage = memoryStorage();
    const first = network();
    const before = staticCached(first.factory, { storage })(SIM, "t");
    const got = before.getWorldSize("shard0");
    first.sizes[0]!.pending.resolve({ width: 11, height: 11 });
    await got;
    before.close();

    const net = network();
    const probed: string[][] = [];
    const factory = (server: ServerConfig): Source => {
      const base = net.factory(server);
      base.getMapStats = (shard, rooms) => (probed.push([...rooms]), Promise.resolve({ shard, gameTime: 1, rooms: {}, users: {} }));
      return base;
    };
    const size = staticCached(factory, { storage })(SIM, "t").getWorldSize("shard0");
    await flush();
    expect(probed[0]?.[0]).toBe("W4N4");
    const now: WorldSize = { width: 11, height: 11, origin: { x: 0, y: 0 } };
    net.sizes[0]!.pending.resolve(now);
    expect(await size).toEqual(now);
  });

  it("按 Server 分开：别的 Server 不用这份缓存；世界尺寸按 Shard 分开", async () => {
    const storage = memoryStorage();
    const first = network();
    const season = staticCached(first.factory, { storage })(SEASON, "t");
    const got = season.getWorldSize("shardSeason");
    first.sizes[0]!.pending.resolve(SIZE);
    await got;

    const second = network();
    const cached = staticCached(second.factory, { storage });
    void cached(MMO, "t").getWorldSize("shardSeason");
    void cached(SEASON, "t").getWorldSize("shard0");
    expect(second.sizes.map((s) => s.shard)).toEqual(["shardSeason", "shard0"]);
    expect(storage.keys().every((key) => key.startsWith("msc."))).toBe(true);
  });

  it("过期后先给旧值、不等网络，后台刷新一次；刷新结果供之后使用", async () => {
    const storage = memoryStorage();
    let now = 1_000_000;
    const clock = () => now;
    const first = network();
    const before = staticCached(first.factory, { storage, now: clock })(SEASON, "t");
    const got = before.getShards();
    first.shards[0]!.resolve(LIST);
    await got;

    now += SHARDS_FRESH_MS + 1;
    const second = network();
    const after = staticCached(second.factory, { storage, now: clock })(SEASON, "t");
    // 后台请求一直没回来，也立即拿到旧值
    expect(await after.getShards()).toEqual(LIST);
    expect(await after.getShards()).toEqual(LIST);
    expect(second.shards).toHaveLength(1);

    second.shards[0]!.resolve(LIST2);
    await flush();
    expect(await after.getShards()).toEqual(LIST2);
    const third = network();
    expect(await staticCached(third.factory, { storage, now: clock })(SEASON, "t").getShards()).toEqual(LIST2);
    expect(third.shards).toHaveLength(0);
  });

  it("后台刷新失败时照旧用旧值，不报错", async () => {
    const storage = memoryStorage();
    let now = 0;
    const first = network();
    const before = staticCached(first.factory, { storage, now: () => now })(SEASON, "t");
    const got = before.getWorldSize("shardSeason");
    first.sizes[0]!.pending.resolve(SIZE);
    await got;

    now += WORLD_SIZE_FRESH_MS + 1;
    const second = network();
    const after = staticCached(second.factory, { storage, now: () => now })(SEASON, "t");
    expect(await after.getWorldSize("shardSeason")).toEqual(SIZE);
    second.sizes[0]!.pending.reject(new Error("down"));
    await flush();
    expect(await after.getWorldSize("shardSeason")).toEqual(SIZE);
  });

  it("版本信息（含赛季渲染器配置）同样在途去重、持久化，下次启动不发请求（#47）", async () => {
    const storage = memoryStorage();
    const version = await new FixtureSource(bundle, { speed: Infinity }).getVersion();
    expect(version.renderer).toBeDefined();
    const first = network();
    const before = staticCached(first.factory, { storage })(SEASON, "t");
    const a = before.getVersion();
    const b = before.getVersion();
    expect(first.versions).toHaveLength(1);
    first.versions[0]!.resolve(version);
    expect(await Promise.all([a, b])).toEqual([version, version]);

    const second = network();
    expect(await staticCached(second.factory, { storage })(SEASON, "t").getVersion()).toEqual(version);
    expect(second.versions).toHaveLength(0);
  });

  it("旧版缓存里的版本信息没有瓦片根地址：丢弃并重新取，不用旧赛季的瓦片", async () => {
    const storage = memoryStorage();
    const version = await new FixtureSource(bundle, { speed: Infinity }).getVersion();
    expect(version.mapTileRoot).toBe("/season-static/season11/map");
    const first = network();
    const got = staticCached(first.factory, { storage })(SEASON, "t").getVersion();
    first.versions[0]!.resolve(version);
    await got;
    for (const key of storage.keys()) {
      const stored = JSON.parse(storage.getItem(key)!);
      delete stored.version.value.mapTileRoot;
      storage.setItem(key, JSON.stringify(stored));
    }

    const second = network();
    void staticCached(second.factory, { storage })(SEASON, "t").getVersion();
    expect(second.versions).toHaveLength(1);
  });

  it("存储里的内容损坏时当作没有缓存", async () => {
    const storage = memoryStorage();
    const first = network();
    const before = staticCached(first.factory, { storage })(SEASON, "t");
    const got = before.getShards();
    first.shards[0]!.resolve(LIST);
    await got;
    for (const key of storage.keys()) storage.setItem(key, '{"shards":{"at":"x","value":[1]}}');

    const second = network();
    void staticCached(second.factory, { storage })(SEASON, "t").getShards();
    expect(second.shards).toHaveLength(1);
  });

  it("其余方法原样转给底层 Source", async () => {
    const net = network();
    const source = staticCached(net.factory, { storage: memoryStorage() })(SEASON, "t");
    expect(source.server).toBe(SEASON);
    expect(source.mapTiles("shardSeason", undefined).sector("W9N9")).toBe("/map-tiles/shardSeason/zoom1/W9N9.png");
    expect(await source.getTime("shardSeason")).toBeGreaterThan(0);
  });
});
