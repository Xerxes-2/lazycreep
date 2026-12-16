/**
 * LiveSource：连接真实 Server 的 Source。
 * HTTP 走同源 Gateway 路径（ADR 0001），token 放在 X-Token 请求头里转发；
 * WebSocket 流直连官方（Server 配置的 socketUrl），一个 LiveSource 至多一条连接，
 * 第一次订阅流时建立；任何时刻最多一条房间订阅（ADR 0002）由这里保证。
 */
import { roomDecorationsFromWire, type RoomDecorations } from "./room-decorations.ts";
import { parseBadge } from "../badge/badge.ts";
import type {
  WireConsole,
  WireHistoryChunk,
  WireMapStats,
  WireNukes,
  WirePvp,
  WireRoomPayload,
  WireShards,
  WireTerrain,
  WireTime,
  WireVersion,
  WireWorldSize,
} from "./fixture-format.ts";
import {
  SourceError,
  type ConnectionState,
  type ConsoleEvent,
  type CpuUpdate,
  type HistoryChunk,
  type MapStats,
  type Nuke,
  type PlayerProfile,
  type WorldSize,
  type PvpShard,
  type RoomMapOptions,
  type StreamOptions,
  type RoomMapUpdate,
  type RoomSnapshot,
  type RoomTick,
  type ServerConfig,
  type ServerVersion,
  type ShardInfo,
  type Source,
  type StreamErrorListener,
  type Terrain,
  type Unsubscribe,
  type UserInfo,
} from "./source.ts";
import { mapTileUrls, type MapTiles } from "./map-tiles.ts";
import { originOf, originProbe, parseRoomName } from "../map/map-state.ts";
import { isOfficialServer } from "./servers.ts";
import type { VisibilitySignal } from "../power/visibility.ts";
import { browserSocket, ChannelSocket, type ReconnectOptions, type SocketFactory } from "./socket.ts";
import {
  consoleEventFromWire,
  historyChunkFromWire,
  mapStatsFromWire,
  meFromWire,
  nukesFromWire,
  pvpFromWire,
  roomTickFromWire,
  shardsFromWire,
  roomSnapshotFromWire,
  terrainFromWire,
  versionFromWire,
} from "./wire.ts";

export type { ReconnectOptions, SocketFactory, SocketHandlers, RawSocket } from "./socket.ts";

export interface LiveSourceOptions {
  /** 全权限 token（ADR 0003）；不给时只能用匿名接口。 */
  readonly token?: string;
  /** 已缓存的该 token 所属用户 id：给出时 Console 与 CPU 频道不必等 HTTP `auth/me` 就能直接订阅 */
  readonly userId?: string;
  /** 解析相对路径的基准；浏览器里省略即同源，Node 里指向 Gateway。 */
  readonly baseUrl?: string;
  readonly fetch?: typeof fetch;
  /** 建立 WebSocket；测试里换成假 socket。 */
  readonly socket?: SocketFactory;
  readonly reconnect?: ReconnectOptions;
  /**
   * 页面可见性（#14）：不可见时退订 roomMap2（声明 keepWhileHidden 的除外，见 Attack Alert）
   * 与用户频道（Console、CPU），只保留当前房间；
   * 回到前台后重订阅。不给时一直视为可见。
   */
  readonly visibility?: VisibilitySignal;
}

/** 页面不可见时会被暂停的一条频道订阅。 */
interface PausableStream {
  off: Unsubscribe | undefined;
  readonly start: () => void;
}

/** 当前那条房间订阅：同一房间可有多个监听者。 */
interface RoomSubscription {
  readonly channel: string;
  readonly members: Set<{ readonly off: Unsubscribe; readonly onError: StreamErrorListener | undefined }>;
}

type Query = Readonly<Record<string, string>>;

/** `auth/me` 里用到的字段 */
interface WireAuthMe {
  readonly _id: string;
  readonly username: string;
  readonly badge?: unknown;
}

export class LiveSource implements Source {
  readonly server: ServerConfig;
  private readonly token: string | undefined;
  private readonly knownUserId: string | undefined;
  private readonly baseUrl: string | undefined;
  private readonly fetchImpl: typeof fetch;
  /** 玩家资料缓存（user/find）：id → 进行中或已完成的请求；失败的移除 */
  private readonly players = new Map<string, Promise<PlayerProfile>>();
  private readonly aborter = new AbortController();
  private readonly socket: ChannelSocket;
  private room: RoomSubscription | undefined;
  private userId: Promise<string> | undefined;
  /** 在途的 `auth/me`：CPU 频道要用户 id、getMe 要用户资料，打开页面时同时要，只发一次 */
  private authMeInFlight: Promise<WireAuthMe> | undefined;
  private readonly pausable = new Set<PausableStream>();
  private hidden: boolean;
  private readonly offVisibility: Unsubscribe | undefined;

  constructor(server: ServerConfig, options: LiveSourceOptions = {}) {
    this.server = server;
    this.token = options.token === "" ? undefined : options.token;
    this.knownUserId = this.token !== undefined && options.userId ? options.userId : undefined;
    this.baseUrl = options.baseUrl;
    this.fetchImpl = options.fetch ?? globalThis.fetch.bind(globalThis);
    this.socket = new ChannelSocket(server.socketUrl, this.token, options.socket ?? browserSocket, options.reconnect);
    this.hidden = options.visibility ? !options.visibility.visible() : false;
    this.offVisibility = options.visibility?.subscribe((visible) => this.setHidden(!visible));
  }

  private setHidden(hidden: boolean) {
    if (hidden === this.hidden) return;
    this.hidden = hidden;
    for (const entry of this.pausable) {
      if (hidden) {
        entry.off?.();
        entry.off = undefined;
      } else entry.start();
    }
  }

  /** 非必要频道：页面不可见期间不在服务器上订阅。 */
  private pausableStream<T>(channel: string, listener: (data: T) => void, onError?: StreamErrorListener): Unsubscribe {
    const entry: PausableStream = {
      off: undefined,
      start: () => {
        entry.off = this.stream(channel, listener, onError);
      },
    };
    this.pausable.add(entry);
    if (!this.hidden) entry.start();
    return () => {
      if (!this.pausable.delete(entry)) return;
      entry.off?.();
      entry.off = undefined;
    };
  }

  private url(path: string, query: Query = {}): string {
    const search = new URLSearchParams(query).toString();
    const full = search ? `${path}?${search}` : path;
    return this.baseUrl === undefined ? full : new URL(full, this.baseUrl).href;
  }

  private shardQuery(shard: string): Query {
    return this.server.sharded ? { shard } : {};
  }

  /** 发 GET（给了 json 则发 POST），返回 Response；网络失败归为 network。 */
  private async send(path: string, query: Query, withToken: boolean, json?: unknown): Promise<Response> {
    const headers: Record<string, string> = {};
    if (withToken && this.token !== undefined) headers["X-Token"] = this.token;
    const post: RequestInit = {};
    if (json !== undefined) {
      headers["Content-Type"] = "application/json";
      post.method = "POST";
      post.body = JSON.stringify(json);
    }
    try {
      return await this.fetchImpl(this.url(path, query), { ...post, headers, signal: this.aborter.signal });
    } catch (error) {
      throw new SourceError("network", `${path}：${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private async json<T>(response: Response, what: string): Promise<T> {
    if (!response.ok) throw SourceError.fromStatus(response.status, what);
    let body: unknown;
    try {
      body = await response.json();
    } catch {
      throw new SourceError("http", `${what}：响应不是 JSON`, response.status);
    }
    const error = (body as { error?: unknown } | null)?.error;
    if (error !== undefined) throw new SourceError("server", `${what}：${String(error)}`, response.status);
    return body as T;
  }

  private async api<T>(path: string, query: Query = {}): Promise<T> {
    const response = await this.send(this.server.apiRoot + path, query, true);
    return this.json<T>(response, path);
  }

  onConnection(listener: (state: ConnectionState) => void): Unsubscribe {
    return this.socket.onState(listener);
  }

  /** 分 Shard 的 Server 频道名带 `<shard>/`。 */
  private roomChannel(kind: "room" | "roomMap2", shard: string, room: string): string {
    return `${kind}:${this.server.sharded ? `${shard}/` : ""}${room}`;
  }

  private stream<T>(channel: string, listener: (data: T) => void, onError?: StreamErrorListener): Unsubscribe {
    return this.socket.subscribe(channel, {
      data: (payload) => listener(payload as T),
      error: (message) => onError?.({ kind: "server", message }),
    });
  }

  subscribeRoom(
    shard: string,
    room: string,
    listener: (tick: RoomTick) => void,
    onError?: StreamErrorListener,
  ): Unsubscribe {
    const channel = this.roomChannel("room", shard, room);
    if (this.room && this.room.channel !== channel) {
      // 先退订旧房间，再订阅新房间
      const replaced = this.room;
      this.room = undefined;
      for (const member of replaced.members) member.off();
      for (const member of replaced.members) member.onError?.({ kind: "replaced", message: replaced.channel });
      replaced.members.clear();
    }
    this.room ??= { channel, members: new Set() };
    const current = this.room;
    const member = {
      off: this.stream<WireRoomPayload>(channel, (data) => listener(roomTickFromWire(data)), onError),
      onError,
    };
    current.members.add(member);
    return () => {
      if (!current.members.delete(member)) return;
      member.off();
      if (current.members.size === 0 && this.room === current) this.room = undefined;
    };
  }

  subscribeRoomMap(
    shard: string,
    room: string,
    listener: (update: RoomMapUpdate) => void,
    onError?: StreamErrorListener,
    options?: RoomMapOptions,
  ): Unsubscribe {
    const channel = this.roomChannel("roomMap2", shard, room);
    // 频道按监听者计数：可暂停的监听者隐藏时退出，只要还有 keepWhileHidden 的监听者，频道就不退订
    if (options?.keepWhileHidden) return this.stream(channel, listener, onError);
    return this.pausableStream(channel, listener, onError);
  }

  /**
   * `user:<id>/<topic>`：有缓存 id 时直接订阅；否则先发起 WebSocket 连接，同时向 `auth/me` 取 id。
   * 默认随页面隐藏暂停；keepWhileHidden 时一直订阅（频道按监听者计数，同 roomMap2）。
   */
  private userStream<T>(topic: string, listener: (data: T) => void, onError?: StreamErrorListener, options?: StreamOptions): Unsubscribe {
    const subscribe = (channel: string) =>
      options?.keepWhileHidden ? this.stream(channel, listener, onError) : this.pausableStream(channel, listener, onError);
    if (this.knownUserId !== undefined) return subscribe(`user:${this.knownUserId}/${topic}`);
    if (!this.hidden || options?.keepWhileHidden) this.socket.ensureConnected();
    let off: Unsubscribe | undefined;
    let cancelled = false;
    const userId = (this.userId ??= this.authMe().then((me) => me._id));
    userId.then(
      (id) => {
        if (!cancelled) off = subscribe(`user:${id}/${topic}`);
      },
      (error: unknown) => {
        if (this.userId === userId) this.userId = undefined;
        if (!cancelled) onError?.({ kind: "failed", message: error instanceof Error ? error.message : String(error) });
      },
    );
    return () => {
      cancelled = true;
      off?.();
    };
  }

  subscribeConsole(listener: (event: ConsoleEvent) => void, onError?: StreamErrorListener): Unsubscribe {
    return this.userStream<WireConsole>("console", (data) => listener(consoleEventFromWire(data)), onError);
  }

  subscribeCpu(listener: (update: CpuUpdate) => void, onError?: StreamErrorListener, options?: StreamOptions): Unsubscribe {
    return this.userStream<{ cpu: number; memory: number }>(
      "cpu",
      (data) => listener({ cpu: data.cpu, memory: data.memory }),
      onError,
      options,
    );
  }

  /**
   * `POST user/console`，body `{expression, shard}`（字段名同 node-screeps-api 的 userConsole），
   * 经 Gateway 的允许名单（ADR 0003）。服务器只把命令排进队列；执行结果从 Console 频道回来。
   */
  async sendConsole(shard: string, expression: string): Promise<void> {
    const path = "/user/console";
    const response = await this.send(this.server.apiRoot + path, {}, true, { expression, ...this.shardQuery(shard) });
    await this.json<unknown>(response, path);
  }

  async getVersion(): Promise<ServerVersion> {
    return versionFromWire(await this.api<WireVersion>("/version"));
  }

  async getTime(shard: string): Promise<number> {
    return (await this.api<WireTime>("/game/time", this.shardQuery(shard))).time;
  }

  async getShards(): Promise<readonly ShardInfo[]> {
    return shardsFromWire(await this.api<WireShards>("/game/shards/info"));
  }

  async getPvp(interval: number): Promise<readonly PvpShard[]> {
    return pvpFromWire(await this.api<WirePvp>("/experimental/pvp", { interval: String(interval) }), interval);
  }

  async getNukes(): Promise<readonly Nuke[]> {
    return nukesFromWire(await this.api<WireNukes>("/experimental/nukes"));
  }

  async getTerrain(shard: string, room: string): Promise<Terrain> {
    const wire = await this.api<WireTerrain>("/game/room-terrain", { room, encoded: "1", ...this.shardQuery(shard) });
    return terrainFromWire(shard, room, wire);
  }

  async getRoomDecorations(shard: string, room: string): Promise<RoomDecorations> {
    return roomDecorationsFromWire(await this.api<unknown>("/game/room-decorations", { room, ...this.shardQuery(shard) }));
  }

  async getRoomSnapshot(shard: string, room: string): Promise<RoomSnapshot> {
    return roomSnapshotFromWire(await this.api<unknown>("/game/room-objects", { room, ...this.shardQuery(shard) }));
  }

  mapTiles(shard: string, version: ServerVersion | undefined): MapTiles {
    return mapTileUrls(version?.mapTileRoot ?? this.server.tileRoot, shard);
  }

  /** world-size 不说世界在哪：私服（xxscreeps 裁剪的地图、fabot sim 的 E0S0 起）不一定以 W0N0 为中心，以起始房间为锚探出左上角。官服居中，不探。 */
  async getWorldSize(shard: string): Promise<WorldSize> {
    const wire = await this.api<WireWorldSize>("/game/world-size", this.shardQuery(shard));
    const size = { width: wire.width, height: wire.height };
    const start = await this.api<{ room?: unknown }>("/user/world-start-room", this.shardQuery(shard)).catch(() => undefined);
    const anchor = Array.isArray(start?.room) && typeof start.room[0] === "string" ? start.room[0].replace(/^.*[:/]/, "") : "";
    // map-stats 不要 token，却要先知道房间；room-status 在 xxscreeps 上什么房间都答 normal：匿名时没有可用的锚点
    if (!parseRoomName(anchor)) return { ...size, guessed: true };
    if (isOfficialServer(this.server)) return size;
    const probe = originProbe(size, anchor);
    const stats = await this.getMapStats(shard, probe);
    const origin = originOf(Object.entries(stats.rooms).flatMap(([room, s]) => (s.status === "out of borders" ? [] : [room])));
    return origin ? { ...size, origin } : size;
  }

  /** POST，经 Gateway 的允许名单（ADR 0003）。 */
  async getMapStats(shard: string, rooms: readonly string[]): Promise<MapStats> {
    const path = "/game/map-stats";
    // minerals0 与 owner0 同价，且同样带回所有权与区域状态（实测，见 docs/research/screeps-api-facts.md 第 5 节）
    const body = { rooms, statName: "minerals0", ...this.shardQuery(shard) };
    const response = await this.send(this.server.apiRoot + path, {}, true, body);
    return mapStatsFromWire(shard, await this.json<WireMapStats>(response, path), rooms);
  }

  private authMe(): Promise<WireAuthMe> {
    return (this.authMeInFlight ??= this.api<WireAuthMe>("/auth/me").finally(() => {
      this.authMeInFlight = undefined;
    }));
  }

  async getMe(): Promise<UserInfo> {
    const user = await this.authMe();
    const rooms = await this.api<{ shards: Readonly<Record<string, readonly string[]>> }>("/user/rooms", {
      id: user._id,
    });
    return meFromWire({ user: { _id: user._id, username: user.username, badge: user.badge }, rooms: { shards: rooms.shards } });
  }

  async getUsername(id: string): Promise<string> {
    return (await this.getPlayer(id)).username;
  }

  getPlayer(id: string): Promise<PlayerProfile> {
    let found = this.players.get(id);
    if (!found) {
      found = this.api<{ user?: { username?: unknown; gcl?: unknown; badge?: unknown } }>("/user/find", { id }).then(({ user }) => {
        const username = user?.username;
        if (typeof username !== "string") throw new SourceError("server", `/user/find：没有用户 ${id}`);
        const badge = parseBadge(user?.badge);
        return { id, username, ...(typeof user?.gcl === "number" ? { gcl: user.gcl } : {}), ...(badge ? { badge } : {}) };
      });
      this.players.set(id, found);
      found.catch(() => this.players.delete(id));
    }
    return found;
  }

  /** room-history 是公开文件，不带 token。 */
  async getHistoryChunk(shard: string, room: string, base: number): Promise<HistoryChunk | null> {
    const path = `${this.server.historyRoot}/${shard}/${room}/${base}.json`;
    const response = await this.send(path, {}, false);
    if (response.status === 404) return null;
    return historyChunkFromWire(shard, await this.json<WireHistoryChunk>(response, path));
  }

  /** 中止进行中的请求，断开 WebSocket 并停止重连。 */
  close(): void {
    this.aborter.abort();
    this.offVisibility?.();
    this.pausable.clear();
    this.socket.close();
    this.room = undefined;
  }
}
