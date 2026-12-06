import { describe, expect, it } from "vitest";
import { FixtureSource, fixtureBundle } from "./fixture-source.ts";
import { createHttpHealth } from "./http-health.ts";
import { SERVER_PRESETS } from "./servers.ts";
import { SourceError, type ConnectionState, type ServerConfig, type Source, type Unsubscribe } from "./source.ts";

const bundle = fixtureBundle(
  Object.values(import.meta.glob<unknown>("../../../fixtures/season/*.json", { eager: true, import: "default" })),
);

function controllable(server: ServerConfig) {
  let state: ConnectionState = "authenticated";
  const listeners = new Set<(s: ConnectionState) => void>();
  const base = new FixtureSource({ ...bundle, server }, { speed: Infinity });
  base.onConnection = (listener): Unsubscribe => {
    listeners.add(listener);
    listener(state);
    return () => listeners.delete(listener);
  };
  return {
    source: base as Source,
    setConnection(next: ConnectionState) {
      state = next;
      for (const l of [...listeners]) l(next);
    },
  };
}

describe("HTTP 健康度观察（http-health）", () => {
  it("5xx 或网络失败置为不可达，与 WebSocket 已认证同时成立时为 degraded；成功或业务状态码（如 429）清除", async () => {
    const health = createHttpHealth();
    let failWith: Error | undefined = SourceError.fromStatus(502, "/game/time");
    const Season = controllable(SERVER_PRESETS.season);
    Season.source.getTime = async () => {
      if (failWith) throw failWith;
      return 1;
    };
    const wrapped = health.wrapSources(() => Season.source)(SERVER_PRESETS.season, "t");

    expect(health.degraded("season")).toBe(false);
    await expect(wrapped.getTime("shardSeason")).rejects.toThrow();
    expect(health.down("season")).toBe(true);
    expect(health.degraded("season")).toBe(true);
    expect(health.degraded("mmo")).toBe(false);

    // 静态历史文件（/room-history/）成功不代表 API 恢复
    await wrapped.getHistoryChunk("shardSeason", "W13S28", 1024900);
    expect(health.degraded("season")).toBe(true);

    // WebSocket 断线时不归为“仅 HTTP 降级”
    Season.setConnection("reconnecting");
    expect(health.degraded("season")).toBe(false);
    Season.setConnection("authenticated");
    expect(health.degraded("season")).toBe(true);

    // 收到 429 说明 API 上游已恢复响应
    failWith = SourceError.fromStatus(429, "/game/map-stats");
    await expect(wrapped.getTime("shardSeason")).rejects.toThrow();
    expect(health.down("season")).toBe(false);
    expect(health.degraded("season")).toBe(false);
  });

  it("换 token 后旧 Source 关闭不会把新 Source 的连接状态冲掉", async () => {
    const health = createHttpHealth();
    const first = controllable(SERVER_PRESETS.season);
    const second = controllable(SERVER_PRESETS.season);
    second.source.getTime = async () => {
      throw new SourceError("network", "fetch failed");
    };
    let index = 0;
    const factory = health.wrapSources(() => (index++ === 0 ? first.source : second.source));
    const s1 = factory(SERVER_PRESETS.season, "t1");
    const s2 = factory(SERVER_PRESETS.season, "t2");
    s1.close();
    first.setConnection("disconnected");

    await expect(s2.getTime("shardSeason")).rejects.toThrow();
    expect(health.degraded("season")).toBe(true);
  });
});
