import { afterEach, describe, expect, it, vi } from "vitest";

import { maintainMediaGatewayAccess, type MediaGatewayAccess } from "./media-gateway";

function access(token: string): MediaGatewayAccess {
  return {
    baseUrl: "https://media.example", repo: "did:plc:alice",
    space: "at://did:plc:alice/space/am.noz.atgallery.alpha.personalLibrary/library",
    token, expiresAt: new Date(Date.now() + 570_000).toISOString(),
  };
}

afterEach(() => { vi.useRealTimers(); });

describe("gateway session renewal", () => {
  it("renews thirty seconds before expiry and cancels scheduled work on disconnect", async () => {
    vi.useFakeTimers();
    const connect = vi.fn(async () => access(`session-${connect.mock.calls.length}`));
    const onAccess = vi.fn();
    const stop = maintainMediaGatewayAccess(connect, { onAccess, onError: vi.fn() });
    await vi.advanceTimersByTimeAsync(0);
    expect(onAccess.mock.calls[0]?.[0].token).toBe("session-1");
    await vi.advanceTimersByTimeAsync(539_999);
    expect(connect).toHaveBeenCalledTimes(1);
    await vi.advanceTimersByTimeAsync(1);
    expect(connect).toHaveBeenCalledTimes(2);
    expect(onAccess.mock.calls[1]?.[0].token).toBe("session-2");
    stop();
    await vi.advanceTimersByTimeAsync(600_000);
    expect(connect).toHaveBeenCalledTimes(2);
  });

  it("retries a failed exchange with a fresh connection attempt", async () => {
    vi.useFakeTimers();
    const error = new Error("temporary gateway failure");
    const connect = vi.fn<() => Promise<MediaGatewayAccess>>()
      .mockRejectedValueOnce(error).mockImplementation(async () => access("renewed-session"));
    const onError = vi.fn();
    const onAccess = vi.fn();
    const stop = maintainMediaGatewayAccess(connect, { onAccess, onError });
    await vi.advanceTimersByTimeAsync(0);
    expect(onError).toHaveBeenCalledWith(error);
    await vi.advanceTimersByTimeAsync(15_000);
    expect(onAccess).toHaveBeenCalledWith(expect.objectContaining({ token: "renewed-session" }));
    stop();
  });

  it("ignores in-flight results after disconnect", async () => {
    vi.useFakeTimers();
    let resolve: (value: MediaGatewayAccess) => void = () => {};
    const connect = vi.fn(() => new Promise<MediaGatewayAccess>((done) => { resolve = done; }));
    const onAccess = vi.fn();
    const stop = maintainMediaGatewayAccess(connect, { onAccess, onError: vi.fn() });
    stop();
    resolve(access("stale-session"));
    await vi.advanceTimersByTimeAsync(600_000);
    expect(onAccess).not.toHaveBeenCalled();
    expect(connect).toHaveBeenCalledTimes(1);
  });
});
