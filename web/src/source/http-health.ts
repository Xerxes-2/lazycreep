/**
 * Server 的 HTTP 接口健康度：在应用装配处观察底层 Source 的真实请求与连接状态，不改 Source 接口。
 *
 * - 包在 `staticCached` 之内：本地缓存命中不会误清降级标记，被缓存层兜底吞掉的刷新失败仍会被记录。
 * - `getHistoryChunk` 走静态历史目录（`/room-history/`），不代表 API 上游恢复，不参与判定。
 * - 任一 API 请求成功，或收到上游非 5xx 的业务响应（401 / 403 / 429 / 200 带 error / 4xx）即清除不可达标记；
 *   网络失败或 5xx（isUnreachableError）记为不可达。
 * - 观察回调内读信号一律 `untrack`，避免在业务 `createEffect` 里调用 Source 方法时意外建立依赖。
 */
import { createSignal, untrack } from "solid-js";
import type { SourceFactory } from "../settings/SettingsPage.tsx";
import { SourceError, isUnreachableError, type ConnectionState, type Source } from "./source.ts";

export interface HttpHealth {
  /** 该 Server 最近一次 API HTTP 请求是否不可达（网络错误或 5xx） */
  down(serverId: string): boolean;
  /** WebSocket 已认证而 HTTP 不可达：即时流正常、HTTP 降级 */
  degraded(serverId: string): boolean;
  /** 观察经它创建的 Source；应包在 staticCached 之内 */
  wrapSources(factory: SourceFactory): SourceFactory;
}

const NON_API_CALLS = new Set(["getHistoryChunk"]);

export function createHttpHealth(): HttpHealth {
  const [downMap, setDownMap] = createSignal<Readonly<Record<string, true>>>({});
  const [connMap, setConnMap] = createSignal<Readonly<Record<string, ConnectionState>>>({});
  const active = new Map<string, Source>();

  const markDown = (id: string, value: boolean) => {
    const current = untrack(downMap)[id] === true;
    if (current === value) return;
    setDownMap((prev) => {
      if (value) return { ...prev, [id]: true };
      const { [id]: _cleared, ...rest } = prev;
      return rest;
    });
  };

  const markConn = (id: string, state: ConnectionState) => {
    if (untrack(connMap)[id] === state) return;
    setConnMap((prev) => ({ ...prev, [id]: state }));
  };

  const observe = (id: string, source: Source): Source => {
    active.set(id, source);
    const off = source.onConnection((state) => {
      if (active.get(id) === source) markConn(id, state);
    });
    return new Proxy(source, {
      get(target, prop) {
        if (prop === "close")
          return () => {
            off();
            if (active.get(id) === source) active.delete(id);
            target.close();
          };
        const value: unknown = Reflect.get(target, prop, target);
        if (typeof value !== "function" || typeof prop !== "string") return value;
        const method = (value as (...args: unknown[]) => unknown).bind(target);
        if (NON_API_CALLS.has(prop)) return method;
        return (...args: unknown[]) => {
          const result = method(...args);
          if (result instanceof Promise) {
            result.then(
              () => markDown(id, false),
              (error: unknown) => {
                if (isUnreachableError(error)) markDown(id, true);
                else if (error instanceof SourceError) markDown(id, false);
              },
            );
          }
          return result;
        };
      },
    });
  };

  return {
    down: (serverId) => downMap()[serverId] === true,
    degraded: (serverId) => connMap()[serverId] === "authenticated" && downMap()[serverId] === true,
    wrapSources: (factory) => (server, token) => observe(server.id, factory(server, token)),
  };
}
