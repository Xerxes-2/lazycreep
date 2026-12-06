/**
 * World Map 页面（基础版，#16）：当前 Shard 的整张地图，地形瓦片 + 所有权着色。
 * 数据流：Source（world-size、me、map-stats 经所有权加载器）→ MapState → buildMapScene → SceneView。
 * 交互直接用画布上的 DOM Pointer Events（适配层停了 Pixi 的 ticker，Pixi events 不可靠）：
 * 滚轮 / 双指捏合缩放、拖拽平移；放大到 ENTER_ZOOM 以上后点房间进入 Room View，远看时点击只放大。
 * 视口按 Server + Shard 记在组件里：地图隐藏再显示、切走 Shard 再切回来都保持原样。
 * 是 Main View 的一种模式（#24）。
 */
import { createEffect, createMemo, createSignal, on, onCleanup, onMount, Show, untrack, type Accessor } from "solid-js";
import { useI18n } from "../i18n";
import { useVisible } from "../power/use-visible.ts";
import type { VisibilitySignal } from "../power/visibility.ts";
import { createSceneView, type SceneView, type SceneViewOptions, type Viewport } from "../scene/pixi-scene-view.ts";
import type { Scene } from "../scene/scene.ts";
import { DEFAULT_THEME, type Theme } from "../scene/theme.ts";
import { errorMessage, type SourceFactory } from "../settings/SettingsPage.tsx";
import type { Settings } from "../settings/settings.ts";
import { roomOwnership, type ShardInfo, type Source } from "../source/source.ts";
import { roomMapHubFor, type RoomMapHub } from "../source/room-map-hub.ts";
import { attachGestures } from "../scene/pointer-gestures.ts";
import { panBy, screenToWorld } from "../scene/scene-camera.ts";
import { centerOn, fitCamera, sceneRect, sceneZoom, visibleRect, zoomAt } from "./map-camera.ts";
import { buildMapScene, MAP_LAYERS, type MapLayerPainter } from "./map-scene.ts";
import { applyMapStats, mapStateFrom, roomAtWorld, type MapState } from "./map-state.ts";
import { ownershipLimits } from "./ownership-budget.ts";
import { createOwnershipLoader } from "./ownership-loader.ts";
import type { OwnershipHub } from "./ownership-hub.ts";
import { findRoom, useMapInfo } from "./use-map-info.ts";
import type { WorldMapLink } from "./world-map-link.ts";
import { useSharedSource } from "../source/use-shared-source.ts";

/** 每个房间至少这么多 CSS 像素时，点击房间进入 Room View */
export const ENTER_ZOOM = 32;
/** 搜索房间后至少放大到这么多 CSS 像素每房间（够显示矿物与 Power Bank） */
const SEARCH_ZOOM = 64;
const DEFAULT_WIDTH = 600;

export interface MapTarget {
  readonly shard: string;
  readonly room: string;
}

export interface MapViewProps {
  readonly settings: Settings;
  readonly sourceFor: SourceFactory;
  /** 点击房间进入 Room View */
  readonly onOpenRoom: (target: MapTarget) => void;
  /** 默认是 Pixi 适配层；测试里换成记录 Scene 的假实现 */
  readonly createView?: (options: SceneViewOptions) => Promise<SceneView>;
  readonly visibility?: VisibilitySignal;
  /** 视口停止变化多久后才取所有权，默认 600 毫秒 */
  readonly settleMs?: number;
  /**
   * 与其他功能共用的所有权缓存与额度（#3）；须与本组件的 Server + token 一致。
   * 不给时组件自建一个加载器。
   */
  readonly ownership?: OwnershipHub;
  /**
   * 全页共用的 roomMap2 订阅中心（总预算与去重）；须与本组件的 Server + token 一致。
   * 不给时组件按自己的 Source 建一个（只有地图自己用）。
   */
  readonly roomMaps?: RoomMapHub;
  /** 叠加在默认图层之上的额外图层（例如 PvP 热点）；按 Shard 给出，变化时重建 Scene */
  readonly overlays?: (shard: string) => readonly MapLayerPainter[];
  /** Ally List（#17）：玩家用户名，不分大小写 */
  readonly allies?: ReadonlySet<string>;
  /** 地图是否在前台；false 时（例如 Room View 打开）不订阅 roomMap2。默认 true */
  readonly active?: boolean;
  /** Scene 调色板与着色规则（#5）；变化时重建 Scene。默认 DEFAULT_THEME */
  readonly theme?: Theme | undefined;
  /**
   * 全部图层（#28 的图层开关在外面组成）；给出时取代 MAP_LAYERS 与 overlays。按 Shard 给出，变化时重建 Scene。
   */
  readonly layers?: (shard: string) => readonly MapLayerPainter[];
  /** 与 Sidebar 区块的连接（#28）：房间搜索居中、指向房间 */
  readonly link?: WorldMapLink;
  /** WebSocket 已认证而 HTTP 不可达：顶栏已提示降级，这里不再挂重复的所有权报错条 */
  readonly httpDegraded?: Accessor<boolean>;
}

export function MapView(props: MapViewProps) {
  const { t } = useI18n();
  /** Server + Shard → 视口；组件存活期间保留（进入 Room View 时页面只隐藏地图、不卸载） */
  const savedCameras = new Map<string, Viewport>();
  /** 视口仍是“整张世界放进画布”的初始值、用户还没动过的地图（按 cameraKey） */
  const untouched = new Set<string>();
  const settings = props.settings;
  const visible = useVisible(props.visibility);

  const source = useSharedSource(props.sourceFor, settings);

  const [shards, setShards] = createSignal<readonly ShardInfo[]>();
  const [loadError, setLoadError] = createSignal<string>();
  const [ownershipError, setOwnershipError] = createSignal<string>();

  createEffect(() => {
    const src = source();
    setShards(undefined);
    setLoadError(undefined);
    if (!src.server.sharded) return;
    let alive = true;
    src.getShards().then(
      (list) => alive && setShards(list),
      (error: unknown) => alive && setLoadError(errorMessage(t, error)),
    );
    onCleanup(() => (alive = false));
  });

  /**
   * 选过且仍存在的 Shard，否则第一个；不分 Shard 的 Server 为空串；还不知道时 undefined。
   * Shard 列表回来之前先用设置里选过的（#35）：世界尺寸不必等 Shard 列表；列表回来后若它已不存在再换。
   */
  const shard = createMemo<string | undefined>(() => {
    if (!source().server.sharded) return "";
    const list = shards();
    const chosen = settings.shard();
    if (!list) return chosen;
    return chosen !== undefined && list.some((s) => s.name === chosen) ? chosen : list[0]?.name;
  });

  const [me, setMe] = createSignal<string>();
  createEffect(() => {
    const src = source();
    setMe(undefined);
    if (!settings.token()) return;
    let alive = true;
    src.getMe().then(
      (user) => alive && setMe(user.id),
      () => undefined,
    );
    onCleanup(() => (alive = false));
  });

  const [mapState, setMapState] = createSignal<MapState>();
  const [sizeError, setSizeError] = createSignal<string>();
  createEffect(() => {
    const src = source();
    const current = shard();
    setMapState(undefined);
    setSizeError(undefined);
    if (current === undefined) return;
    let alive = true;
    // 瓦片根地址在版本信息里（赛季服的本赛季瓦片）；版本信息取不到时用默认根地址
    Promise.all([src.getWorldSize(current), src.getVersion().catch(() => undefined)]).then(
      ([size, version]) => {
        if (!alive) return;
        setMapState(
          mapStateFrom({
            shard: current,
            size,
            tiles: src.mapTiles(current, version),
            me: untrack(me),
          }),
        );
        const known = props.ownership?.stats(current);
        if (known) setMapState((state) => state && applyMapStats(state, known));
      },
      (error: unknown) => alive && setSizeError(errorMessage(t, error)),
    );
    onCleanup(() => (alive = false));
  });
  createEffect(
    on(me, (id) => setMapState((state) => (state && state.me !== id ? { ...state, ...(id ? { me: id } : {}) } : state))),
  );

  // 所有权：每个 Source（即每个 Server + token）一个加载器，限额按 Server 计
  const loader = createMemo(() => {
    const src: Source = source();
    setOwnershipError(undefined);
    const shared = props.ownership;
    if (shared) {
      onCleanup(
        shared.subscribe(
          (stats) => setMapState((state) => state && applyMapStats(state, stats)),
          (error) => setOwnershipError(errorMessage(t, error)),
        ),
      );
      return shared;
    }
    const created = createOwnershipLoader({
      fetch: (s, rooms) => src.getMapStats(s, rooms),
      onStats: (stats) => setMapState((state) => state && applyMapStats(state, stats)),
      onError: (error) => setOwnershipError(errorMessage(t, error)),
      ...ownershipLimits(src.server),
    });
    onCleanup(() => created.dispose());
    return created;
  });

  // ---- 画布与视口 ----

  let host!: HTMLDivElement;
  const [view, setView] = createSignal<SceneView>();
  const [viewError, setViewError] = createSignal<string>();
  const [canvasSize, setCanvasSize] = createSignal({ width: DEFAULT_WIDTH, height: DEFAULT_WIDTH * 0.75 });
  const [camera, setCamera] = createSignal<Viewport>();

  const cameraKey = () => {
    const state = mapState();
    return state ? `${source().server.id}/${state.shard}` : undefined;
  };

  // 换了地图（Server / Shard / 尺寸）时恢复记住的视口，否则整张放进画布
  createEffect(
    on(mapState, (state, previous) => {
      if (!state) return setCamera(undefined);
      if (previous && previous.shard === state.shard && previous.size === state.size) return;
      const key = cameraKey()!;
      const { width, height } = untrack(canvasSize);
      const saved = savedCameras.get(key);
      if (!saved) untouched.add(key);
      setCamera(saved ?? fitCamera(state.size, width, height));
    }),
  );
  createEffect(() => {
    const cam = camera();
    const key = untrack(cameraKey);
    if (cam && key) savedCameras.set(key, cam);
    if (cam) view()?.setViewport(cam);
  });

  const minScale = () => {
    const state = mapState();
    if (!state) return 0.1;
    const { width, height } = canvasSize();
    return fitCamera(state.size, width, height).scale / 2;
  };

  // Scene 只随“对齐后的可见区域 + 缩放档”变化；视口细微变化只重画
  const sceneInput = createMemo(
    () => {
      const cam = camera();
      if (!cam) return undefined;
      const { width, height } = canvasSize();
      return { rect: sceneRect(visibleRect(cam, width, height)), zoom: sceneZoom(cam.scale) };
    },
    undefined,
    {
      equals: (a, b) =>
        a === b ||
        (!!a &&
          !!b &&
          a.zoom === b.zoom &&
          a.rect.x0 === b.rect.x0 &&
          a.rect.y0 === b.rect.y0 &&
          a.rect.x1 === b.rect.x1 &&
          a.rect.y1 === b.rect.y1),
    },
  );

  const ownRoomMaps = roomMapHubFor(source);
  useMapInfo({
    roomMaps: () => props.roomMaps ?? ownRoomMaps(),
    mapState,
    setMapState,
    allies: () => props.allies,
    focus: sceneInput,
    enabled: () => !!settings.token() && visible() && props.active !== false,
  });

  // 页面不可见时不构建新 Scene（#14）
  const scene = createMemo<Scene | undefined>((previous) => {
    if (!visible()) return previous;
    const state = mapState();
    const input = sceneInput();
    if (!state || !input) return undefined;
    const layers = props.layers
      ? props.layers(state.shard)
      : props.overlays
        ? [...MAP_LAYERS, ...props.overlays(state.shard)]
        : MAP_LAYERS;
    return buildMapScene(state, { theme: props.theme ?? DEFAULT_THEME, zoom: input.zoom, visible: input.rect }, layers);
  });

  createEffect(() => {
    const v = view();
    const s = scene();    if (v && s) v.show(s);
  });

  // 视口停下来一段时间后才取所有权：拖动、缩放过程中不发请求。
  // 只看世界（Shard + 尺寸），不看整个 MapState：roomMap2 每 Tick 都改它，快的私服上计时器会被一直重置
  const world = createMemo(
    () => {
      const state = mapState();
      return state && { shard: state.shard, size: state.size };
    },
    undefined,
    { equals: (a, b) => a === b || (!!a && !!b && a.shard === b.shard && a.size === b.size) },
  );
  let settleTimer: ReturnType<typeof setTimeout> | undefined;
  createEffect(() => {
    const cam = camera();
    const state = world();
    const current = loader();
    clearTimeout(settleTimer);
    if (!cam || !state || !settings.token() || !visible()) return;
    const { width, height } = canvasSize();
    settleTimer = setTimeout(() => {
      if (dragging()) return;
      current.request(state.shard, state.size, visibleRect(cam, width, height));
    }, props.settleMs ?? 600);
  });
  onCleanup(() => clearTimeout(settleTimer));

  // ---- 指针交互（手势识别在 scene/pointer-gestures.ts，与 Room View 共用） ----

  const [dragging, setDragging] = createSignal(false);

  const update = (change: (cam: Viewport) => Viewport) => {
    const cam = camera();
    if (cam) setCamera(change(cam));
    const key = cameraKey();
    if (key) untouched.delete(key);
    // 用户自己拖动 / 缩放了，就不再追着“回到地图时居中的房间”
    props.link?.setFocusRoom(undefined);
  };

  /** 鼠标悬停 / 点按的房间（#28）；所有者随 MapState 更新 */
  const [pointedRoom, setPointedRoom] = createSignal<{ shard: string; room: string }>();
  /** 鼠标在画布上的位置（CSS 像素）；离开画布或触摸时没有。指针旁标出所指的房间名 */
  const [hoverAt, setHoverAt] = createSignal<{ x: number; y: number }>();
  const pointAt = (at: { x: number; y: number }) => {
    const cam = camera();
    const state = mapState();
    if (!cam || !state) return;
    const world = screenToWorld(cam, at.x, at.y);
    const room = roomAtWorld(state, world.x, world.y);
    const current = pointedRoom();
    if (room && (current?.room !== room || current.shard !== state.shard)) setPointedRoom({ shard: state.shard, room });
  };
  createEffect(() => {
    const link = props.link;
    if (!link) return;
    const at = pointedRoom();
    const state = mapState();
    if (!at || !state || state.shard !== at.shard) return link.setPointed(undefined);
    const owner = roomOwnership(state.rooms[at.room]);
    const username = owner.kind === "none" ? undefined : state.users[owner.user]?.username;
    const rcl = owner.kind === "owned" ? owner.level : undefined;
    link.setPointed({ ...at, ...(username ? { owner: { username, rcl } } : {}) });
  });

  const click = (point: { x: number; y: number }) => {
    const cam = camera();
    const state = mapState();
    if (!cam || !state) return;
    if (cam.scale < ENTER_ZOOM) {
      setCamera(zoomAt(cam, point.x, point.y, 2, minScale()));
      const key = cameraKey();
      if (key) untouched.delete(key);
      return;
    }
    const world = screenToWorld(cam, point.x, point.y);
    const room = roomAtWorld(state, world.x, world.y);
    if (room) props.onOpenRoom({ shard: state.shard, room });
  };

  // 房间名搜索（输入框在 Sidebar，#28）：居中到该房间，并至少放大到能看清图标
  const centerOnRoom = (text: string) => {
    const state = mapState();
    const cam = camera();
    if (!state || !cam) return undefined;
    const at = findRoom(state, text);
    if (!at) return false;
    const { width, height } = canvasSize();
    setCamera(centerOn(at.x, at.y, width, height, Math.max(cam.scale, SEARCH_ZOOM)));
    const key = cameraKey();
    if (key) untouched.delete(key);
    return true;
  };
  createEffect(() => {
    const link = props.link;
    if (link) onCleanup(link.bindCenterOn(centerOnRoom));
  });

  // 从 Room View 回到地图：以刚才的房间为中心、保持缩放。意图在用户拖动 / 缩放前一直有效，
  // 所以地图显示后画布尺寸才测出来时会重新对准一次。
  // 地图视口若还是初始的整张世界（例如页面直接在 Room View 打开，地图从没显示过），“保持缩放”就是整个世界，
  // 一眼看不清、所有权图层还要为上万个房间请求 map-stats——这时至少放大到房间搜索的那一档。
  // 只在“有没有视口”变化时通知：世界尺寸晚到时，视口在同一轮里才建立，居中要等它建立后再做一次
  const hasCamera = createMemo(() => camera() !== undefined);
  createEffect(() => {
    const room = props.link?.focusRoom();
    const state = mapState();
    const { width, height } = canvasSize();
    if (!room || !state || props.active === false || !hasCamera()) return;
    const cam = untrack(camera);
    if (!cam) return;
    const at = findRoom(state, room);
    if (!at) return;
    const key = untrack(cameraKey);
    const fresh = key !== undefined && untouched.delete(key);
    setCamera(centerOn(at.x, at.y, width, height, fresh ? Math.max(cam.scale, SEARCH_ZOOM) : cam.scale));
  });

  onMount(() => {
    const size = () => {
      const width = host.clientWidth || DEFAULT_WIDTH;
      return { width, height: host.clientHeight || Math.round(width * 0.75) };
    };
    setCanvasSize(size());
    let alive = true;
    let created: SceneView | undefined;
    let observer: ResizeObserver | undefined;
    let detachGestures: (() => void) | undefined;
    (props.createView ?? createSceneView)({ ...size(), label: "map" }).then(
      (made) => {
        if (!alive) return made.destroy();
        created = made;
        const canvas = made.canvas;
        canvas.style.touchAction = "none";
        detachGestures = attachGestures(canvas, {
          pan: (dx, dy) => update((cam) => panBy(cam, dx, dy)),
          zoom: (x, y, factor) => update((cam) => zoomAt(cam, x, y, factor, minScale())),
          tap: (x, y) => {
            pointAt({ x, y });
            click({ x, y });
          },
          end: () => {},
          press: setDragging,
        });
        // 鼠标（与笔）悬停即更新指向房间，并在指针旁标出房间名；触摸没有悬停，靠点按
        const hover = (event: PointerEvent) => {
          if (event.pointerType === "touch") return;
          const rect = canvas.getBoundingClientRect();
          const at = { x: event.clientX - rect.left, y: event.clientY - rect.top };
          pointAt(at);
          setHoverAt(at);
        };
        const leave = () => setHoverAt(undefined);
        canvas.addEventListener("pointermove", hover);
        canvas.addEventListener("pointerleave", leave);
        const detachDrag = detachGestures;
        detachGestures = () => {
          detachDrag();
          canvas.removeEventListener("pointermove", hover);
          canvas.removeEventListener("pointerleave", leave);
        };
        host.append(canvas);
        setView(made);
        const cam = untrack(camera);
        if (cam) made.setViewport(cam);
        if (typeof ResizeObserver === "function") {
          observer = new ResizeObserver(() => {
            // 隐藏（display: none）时宽度为 0：保持原尺寸，回来时视口不变
            if (host.clientWidth === 0) return;
            const next = size();
            setCanvasSize(next);
            made.resize(next.width, next.height);
          });
          observer.observe(host);
        }
      },
      (error: unknown) => alive && setViewError(error instanceof Error ? error.message : String(error)),
    );
    onCleanup(() => {
      alive = false;
      observer?.disconnect();
      detachGestures?.();
      created?.canvas.remove();
      created?.destroy();
    });
  });

  return (
    <section class="world-map" aria-labelledby="world-map-title">
      <h2 id="world-map-title">{t("worldMap.title")}</h2>
      <Show when={!mapState() && !loadError() && !sizeError()}>
        <p class="settings__muted">{t("worldMap.loading")}</p>
      </Show>
      <Show when={!settings.token()}>
        <p class="settings__muted">{t("worldMap.noToken")}</p>
      </Show>
      <Show when={loadError() ?? sizeError() ?? viewError()}>
        {(message) => (
          <p class="settings__error" role="alert">
            {message()}
          </p>
        )}
      </Show>
      <Show when={!props.httpDegraded?.() ? ownershipError() : undefined}>
        {(message) => (
          <p class="settings__error" role="alert">
            {t("worldMap.ownershipError", { message: message() })}
          </p>
        )}
      </Show>
      {/* 画布由代码插进 host；房间名标签放在旁边一层，免得 Solid 更新 host 的子节点时把画布一起清掉 */}
      <div class="world-map__canvas">
        <div class="world-map__surface" ref={host} />
        <Show when={!dragging() && hoverAt() && pointedRoom()}>
          {(pointed) => (
            <span
              class="world-map__hover-room"
              data-hover-room={pointed().room}
              style={{ transform: `translate(${hoverAt()!.x + 12}px, ${hoverAt()!.y + 12}px)` }}
            >
              {pointed().room}
            </span>
          )}
        </Show>
      </div>
    </section>
  );
}
