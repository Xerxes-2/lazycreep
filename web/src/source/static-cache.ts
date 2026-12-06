/**
 * 静态数据缓存（#35）：包在 Source 工厂外的薄装饰层，只接管 Shard 列表、世界尺寸与版本信息（#47 加入，
 * 带赛季渲染器配置），其余方法原样转发。
 *
 * - 在途去重：同一 Source 内对同一静态请求（Shard 列表；某个 Shard 的世界尺寸）同时只有一个请求，
 *   Top Bar、设置、World Map、Minimap 等各自去要也只发一次。
 * - 持久化：按 Server 存一个键（世界尺寸再按 Shard 分），运行状态、不导出。
 *   新鲜时直接给缓存、不发请求；过期后先给旧值（调用方不等网络），后台刷新一次，结果供之后使用。
 *   请求失败不缓存；后台刷新失败时照旧用旧值。
 *
 * 过期时间：两者都只在开服、合服、赛季切换时才变，但 Shard 列表里还带着房间数、玩家数与 Tick 时长
 * （设置页显示），按一天算；世界尺寸只有赛季重开才会变，按七天算。过期后旧值仍先用着，
 * 所以过期时间只决定“多久核对一次”，不影响首帧快慢。
 *
 * 用在 sharedSources 之内：每个 Server + token 的共享 Source 自带一份，所有调用方自动受益。
 */
import { parseBadge } from "../badge/badge.ts";
import { fallbackShards, fallbackWorldSize, isOfficialServer } from "./servers.ts";
import type { SourceFactory } from "../settings/SettingsPage.tsx";
import { isRecord, readJson, writeJson, type KeyValueStorage, type StoredKey } from "../storage/local-store.ts";
import { rendererFromStored } from "./season-renderer.ts";
import { sharedTime } from "./shared-time.ts";
import { createDecorationCache } from "./decoration-cache.ts";
import { createSnapshotCache } from "./snapshot-cache.ts";
import { createTerrainCache } from "./terrain-cache.ts";
import { decodeTileTerrain, type TilePixels } from "./tile-terrain.ts";
import { roomName, worldOffset, type RoomCoord } from "../map/map-state.ts";
import { SourceError, isUnreachableError, type ServerVersion, type ShardInfo, type Source, type UserInfo, type WorldSize } from "./source.ts";

/** 每个 Server 一个键：`msc.staticCache.<server id>` */
export const STATIC_CACHE_STORAGE: StoredKey = {
  key: "msc.staticCache.",
  kind: "json-object",
  role: "runtime",
  prefix: true,
};

const HOUR = 3_600_000;
export const SHARDS_FRESH_MS = 24 * HOUR;
export const WORLD_SIZE_FRESH_MS = 7 * 24 * HOUR;
/** 版本信息：渲染器配置只在赛季切换时变，包版本随官方发布；按一天核对一次 */
export const VERSION_FRESH_MS = 24 * HOUR;

export interface StaticCacheOptions {
  readonly storage: KeyValueStorage | undefined;
  /** 当前时间（Unix 毫秒）；默认 Date.now */
  readonly now?: () => number;
  /** 取地图瓦片的像素（tile-terrain.ts 的 loadTilePixels）；不给则不从瓦片解地形 */
  readonly tilePixels?: (url: string) => Promise<TilePixels>;
}

interface Entry<T> {
  /** 取得时间（Unix 毫秒） */
  readonly at: number;
  readonly value: T;
}

interface StoredMe extends Entry<UserInfo> {
  /** token 的不可逆短指纹：防止换号串用，且不在运行缓存里存明文 token */
  readonly tokenHash: string;
}

interface Stored {
  readonly shards?: Entry<readonly ShardInfo[]>;
  /** 旧版的 `worldSize`、`world` 可能存着没有锚点时猜的居中：换个键让它重取 */
  readonly worlds?: Readonly<Record<string, Entry<WorldSize>>>;
  readonly version?: Entry<ServerVersion>;
  readonly me?: StoredMe;
}

/** 两个独立种子的 32 位混淆哈希拼成 64 位十六进制指纹：同步、确定、不可逆 */
export function tokenFingerprint(token: string): string {
  const mix = (seed: number) => {
    let h = seed >>> 0;
    for (let i = 0; i < token.length; i++) {
      h = Math.imul(h ^ token.charCodeAt(i), 0x85ebca6b);
      h = Math.imul(h ^ (h >>> 13), 0xc2b2ae35);
    }
    return ((h ^ (h >>> 16)) >>> 0).toString(16).padStart(8, "0");
  };
  return mix(0x9e3779b9) + mix(0x517cc1b7);
}

const isNumber = (value: unknown): value is number => typeof value === "number" && Number.isFinite(value);

function decodeEntry<T>(value: unknown, decode: (raw: unknown) => T | undefined): Entry<T> | undefined {
  if (!isRecord(value) || !isNumber(value["at"])) return undefined;
  const decoded = decode(value["value"]);
  return decoded === undefined ? undefined : { at: value["at"], value: decoded };
}

function decodeShards(value: unknown): readonly ShardInfo[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const ok = value.every(
    (s: unknown) =>
      isRecord(s) &&
      typeof s["name"] === "string" &&
      isNumber(s["rooms"]) &&
      isNumber(s["users"]) &&
      isNumber(s["tickMs"]),
  );
  return ok ? (value as ShardInfo[]) : undefined;
}

function decodeSize(value: unknown): WorldSize | undefined {
  if (!isRecord(value) || !isNumber(value["width"]) || !isNumber(value["height"])) return undefined;
  const origin = value["origin"];
  if (!isRecord(origin) || !isNumber(origin["x"]) || !isNumber(origin["y"])) return { width: value["width"], height: value["height"] };
  return { width: value["width"], height: value["height"], origin: { x: origin["x"], y: origin["y"] } };
}

function decodeVersion(value: unknown): ServerVersion | undefined {
  if (!isRecord(value) || !isNumber(value["package"]) || !isNumber(value["protocol"])) return undefined;
  if (!isNumber(value["historyChunkSize"])) return undefined;
  const renderer = rendererFromStored(value["renderer"]);
  if (value["renderer"] !== undefined && !renderer) return undefined;
  // 旧版缓存没有瓦片根地址：丢弃重取（否则赛季服会用到旧赛季的瓦片）
  const mapTileRoot = value["mapTileRoot"];
  if (mapTileRoot !== null && typeof mapTileRoot !== "string") return undefined;
  return {
    package: value["package"],
    protocol: value["protocol"],
    historyChunkSize: value["historyChunkSize"],
    ...(renderer ? { renderer } : {}),
    mapTileRoot,
  };
}

function decodeUserInfo(value: unknown): UserInfo | undefined {
  if (!isRecord(value) || typeof value["id"] !== "string" || !value["id"] || typeof value["username"] !== "string") return undefined;
  if (!isRecord(value["rooms"])) return undefined;
  const rooms: Record<string, readonly string[]> = {};
  for (const [shard, list] of Object.entries(value["rooms"])) {
    if (!Array.isArray(list) || !list.every((r): r is string => typeof r === "string")) return undefined;
    rooms[shard] = list;
  }
  const badge = value["badge"] === undefined ? undefined : parseBadge(value["badge"]);
  if (value["badge"] !== undefined && !badge) return undefined;
  return { id: value["id"], username: value["username"], ...(badge ? { badge } : {}), rooms };
}

function decodeMe(value: unknown): StoredMe | undefined {
  if (!isRecord(value) || typeof value["tokenHash"] !== "string" || !isNumber(value["at"])) return undefined;
  const decoded = decodeUserInfo(value["value"]);
  return decoded === undefined ? undefined : { tokenHash: value["tokenHash"], at: value["at"], value: decoded };
}

function decodeStored(value: unknown): Stored | undefined {
  if (!isRecord(value)) return undefined;
  const shards = decodeEntry(value["shards"], decodeShards);
  const version = decodeEntry(value["version"], decodeVersion);
  const me = decodeMe(value["me"]);
  const sizes: Record<string, Entry<WorldSize>> = {};
  if (isRecord(value["worlds"])) {
    for (const [shard, raw] of Object.entries(value["worlds"])) {
      const entry = decodeEntry(raw, decodeSize);
      if (entry) sizes[shard] = entry;
    }
  }
  return { ...(shards ? { shards } : {}), ...(version ? { version } : {}), ...(me ? { me } : {}), worlds: sizes };
}

/** 读出该 Server + token 已缓存的用户 id；HTTP 挂掉时供 LiveSource 直接订阅 `user:<id>/*` 频道 */
export function readCachedUserId(
  storage: KeyValueStorage | undefined,
  serverId: string,
  token: string | undefined,
): string | undefined {
  if (!token) return undefined;
  const stored = serverStore(storage, serverId).read().me;
  return stored?.tokenHash === tokenFingerprint(token) ? stored.value.id : undefined;
}

/** 一个 Server 的持久化缓存；每次读写都直接对存储，同一 Server 的多个 Source 互相看得见 */
function serverStore(storage: KeyValueStorage | undefined, serverId: string) {
  const key = STATIC_CACHE_STORAGE.key + serverId;
  const read = (): Stored => readJson(storage, key, decodeStored, {});
  return {
    read,
    update: (change: (stored: Stored) => Stored) => writeJson(storage, key, change(read())),
  };
}

/** 当前用户（getMe）的复用时长：回到 World Map 等短时间内的再次请求不再发 */
export const ME_REUSE_MS = 60_000;

/** 包装一个 Source：getShards / getWorldSize / getVersion / getMe / getTerrain / getRoomDecorations / getRoomSnapshot 走缓存，getTime 去重（#38），其余原样转发 */
export function withStaticCache(source: Source, options: StaticCacheOptions, token?: string): Source {
  const now = options.now ?? Date.now;
  const store = serverStore(options.storage, source.server.id);
  const inFlight = new Map<string, Promise<unknown>>();
  /** 本 Source 取到过的值：存储不可用时也不重复请求 */
  const memory = new Map<string, Entry<unknown>>();

  /** 只发一次的请求：结果写进存储，结束后从在途表移除 */
  const refresh = <T>(slot: string, fetch: () => Promise<T>, save: (entry: Entry<T>) => void): Promise<T> => {
    const running = inFlight.get(slot) as Promise<T> | undefined;
    if (running) return running;
    const started = fetch().then((value) => {
      const entry = { at: now(), value };
      memory.set(slot, entry);
      save(entry);
      return value;
    });
    inFlight.set(slot, started);
    const done = () => inFlight.delete(slot);
    started.then(done, done);
    return started;
  };

  const cached = <T>(
    slot: string,
    stored: Entry<T> | undefined,
    freshMs: number,
    fetch: () => Promise<T>,
    save: (entry: Entry<T>) => void,
    fallback?: (error: unknown) => T | undefined,
  ): Promise<T> => {
    const remembered = memory.get(slot) as Entry<T> | undefined;
    const entry = remembered && (!stored || remembered.at >= stored.at) ? remembered : stored;
    if (!entry) {
      const req = refresh(slot, fetch, save);
      return fallback
        ? req.catch((error: unknown) => {
            const value = fallback(error);
            if (value !== undefined) return value;
            throw error;
          })
        : req;
    }
    if (now() - entry.at >= freshMs) refresh(slot, fetch, save).catch(() => {});
    return Promise.resolve(entry.value);
  };

  const getShards = (): Promise<readonly ShardInfo[]> =>
    cached(
      "shards",
      store.read().shards,
      SHARDS_FRESH_MS,
      () => source.getShards(),
      (entry) => store.update((stored) => ({ ...stored, shards: entry })),
      (error) => (isUnreachableError(error) ? fallbackShards(source.server) : undefined),
    );

  /**
   * 每个 Shard 本 Source 核对一次：缓存的世界与 Server 上的还是不是同一个。
   * 只看左上角不够：fabot sim 从 E0S0 起的 11×11 换成 31×31，左上角还在。核对左上、右下两角在世界里，
   * 四边外一格不在（map-stats 不答的房间算世界外）
   */
  const worldChecks = new Map<string, Promise<boolean>>();
  const worldChanged = (shard: string, size: WorldSize, origin: RoomCoord): Promise<boolean> => {
    const at = (dx: number, dy: number) => roomName({ x: origin.x + dx, y: origin.y + dy });
    const inside = [at(0, 0), at(size.width - 1, size.height - 1)];
    const outside = [at(-1, 0), at(0, -1), at(size.width, 0), at(0, size.height)];
    return source.getMapStats(shard, [...inside, ...outside]).then(
      (stats) => {
        const inWorld = (room: string) => (stats.rooms[room]?.status ?? "out of borders") !== "out of borders";
        return !inside.every(inWorld) || outside.some(inWorld);
      },
      () => false,
    );
  };

  const getWorldSize = async (shard: string): Promise<WorldSize> => {
    const slot = `worldSize:${shard}`;
    const fetch = () => source.getWorldSize(shard);
    const save = (entry: Entry<WorldSize>) => {
      if (entry.value.guessed) return;
      store.update((stored) => ({ ...stored, worlds: { ...stored.worlds, [shard]: entry } }));
    };
    const size = await cached(slot, store.read().worlds?.[shard], WORLD_SIZE_FRESH_MS, fetch, save, (error) =>
      isUnreachableError(error) ? fallbackWorldSize(source.server, shard) : undefined,
    );
    if (size.guessed) return size;
    // 私服可以在同一地址上换一个世界（xxscreeps 换地图重开、sim 换尺寸）：核对不上就重取。
    // 自定义 Server 没有原点的缓存是旧版按居中猜的，核对居中的左上角
    if (memory.has(slot) || (!size.origin && isOfficialServer(source.server))) return size;
    const offset = worldOffset(size);
    let check = worldChecks.get(shard);
    if (!check) worldChecks.set(shard, (check = worldChanged(shard, size, size.origin ?? { x: -offset.x, y: -offset.y })));
    return (await check) ? refresh(slot, fetch, save) : size;
  };

  const getVersion = (): Promise<ServerVersion> =>
    cached(
      "version",
      store.read().version,
      VERSION_FRESH_MS,
      () => source.getVersion(),
      (entry) => store.update((stored) => ({ ...stored, version: entry })),
    );

  /** 本赛季的单房间瓦片 → 地形；版本信息取不到时 terrain-cache 不会调它 */
  const tileTerrain =
    (load: (url: string) => Promise<TilePixels>) =>
    async (shard: string, room: string) =>
      decodeTileTerrain(await load(source.mapTiles(shard, await getVersion()).room(room)));

  /** 房间地形：赛季内不变，长期缓存（terrain-cache.ts） */
  const getTerrain = createTerrainCache({
    storage: options.storage,
    serverId: source.server.id,
    tileRoot: source.server.tileRoot,
    getVersion,
    fetch: (shard, room) => source.getTerrain(shard, room),
    ...(options.tilePixels ? { fromTile: tileTerrain(options.tilePixels) } : {}),
    // 自定义 Server 同一地址可能换了世界，存储里的地形每次打开核对一次；官方 Server 不核对（限额）
    verifyStored: !isOfficialServer(source.server),
  });

  /** 房间装饰：一天核对一次，失败时给“没有装饰”（decoration-cache.ts） */
  const getRoomDecorations = createDecorationCache({
    storage: options.storage,
    serverId: source.server.id,
    now,
    fetch: (shard, room) => source.getRoomDecorations(shard, room),
  });

  /** 房间快照：只在内存里留约 10 秒，并发去重（#63，snapshot-cache.ts） */
  const getRoomSnapshot = createSnapshotCache({ now, fetch: (shard, room) => source.getRoomSnapshot(shard, room) });

  /** 当前时间不持久化，只在途去重与短窗口复用（#38，shared-time.ts） */
  const getTime = sharedTime((shard) => source.getTime(shard), now);

  /**
   * 当前用户：在途去重，有 token 时按 token 指纹持久化到运行缓存（{@link ME_REUSE_MS} 内直接复用，过期后先给旧值、后台刷新；
   * HTTP 挂掉时刷新页面仍能拿到我的房间与徽章；token 被拒 401 时清掉缓存）。
   */
  const tokenHash = token ? tokenFingerprint(token) : undefined;
  let anonymousMe: { at: number; value: Promise<UserInfo> } | undefined;
  const getMe = (): Promise<UserInfo> => {
    if (tokenHash === undefined) {
      if (anonymousMe && now() - anonymousMe.at < ME_REUSE_MS) return anonymousMe.value;
      const entry = { at: now(), value: source.getMe() };
      anonymousMe = entry;
      entry.value.catch(() => {
        if (anonymousMe === entry) anonymousMe = undefined;
      });
      return entry.value;
    }
    const slot = `me:${tokenHash}`;
    const stored = store.read().me;
    const hit = stored?.tokenHash === tokenHash ? { at: stored.at, value: stored.value } : undefined;
    return cached(
      slot,
      hit,
      ME_REUSE_MS,
      () =>
        source.getMe().catch((error: unknown) => {
          if (error instanceof SourceError && error.kind === "unauthorized") {
            memory.delete(slot);
            store.update((current) => {
              if (current.me?.tokenHash !== tokenHash) return current;
              const { me: _dropped, ...rest } = current;
              return rest;
            });
          }
          throw error;
        }),
      (entry) => store.update((current) => ({ ...current, me: { tokenHash, at: entry.at, value: entry.value } })),
    );
  };

  return new Proxy(source, {
    get(target, prop) {
      if (prop === "getShards") return getShards;
      if (prop === "getTerrain") return getTerrain;
      if (prop === "getRoomDecorations") return getRoomDecorations;
      if (prop === "getRoomSnapshot") return getRoomSnapshot;
      if (prop === "getTime") return getTime;
      if (prop === "getMe") return getMe;
      if (prop === "getVersion") return getVersion;
      if (prop === "getWorldSize") return getWorldSize;
      const value: unknown = Reflect.get(target, prop, target);
      return typeof value === "function" ? (value as (...args: unknown[]) => unknown).bind(target) : value;
    },
  });
}

/** 工厂版：经它创建的每个 Source 都带缓存。放在 sharedSources 之内，使每个共享 Source 只包一次 */
export function staticCached(create: SourceFactory, options: StaticCacheOptions): SourceFactory {
  return (server, token) => withStaticCache(create(server, token), options, token);
}
