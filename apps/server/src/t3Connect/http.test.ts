import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { HttpRouter } from "effect/http";
import { expect, it, vi } from "vite-plus/test";

import { BridgeService } from "./BridgeService.ts";
import { layer } from "./http.ts";

it("serves existing relay URLs only while enabled and with the ingress bearer", async () => {
  let enabled = false;
  const route = vi.fn(() => Effect.succeed({ status: 200, body: { proof: "signed" } }));
  const { handler, dispose } = HttpRouter.toWebHandler(
    layer.pipe(
      Layer.provideMerge(
        Layer.mock(BridgeService)({
          isEnabled: Effect.sync(() => enabled),
          routeSecret: "test-ingress-secret0",
          route,
        }),
      ),
    ),
    { disableLogger: true },
  );

  const post = (path: string, secret: string) =>
    handler(
      new Request(`http://localhost${path}?p0_route=${secret}`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ proof: "request" }),
      }),
    );

  try {
    for (const [path, action] of [
      ["/api/t3-connect/health", "health"],
      ["/api/t3-connect/mint-credential", "mintCredential"],
    ] as const) {
      enabled = false;
      expect((await post(path, "test-ingress-secret0")).status).toBe(404);
      enabled = true;
      expect((await post(path, "wrong")).status).toBe(403);
      const response = await post(path, "test-ingress-secret0");
      expect(response.status).toBe(200);
      expect(await response.json()).toEqual({ proof: "signed" });
      expect(route).toHaveBeenLastCalledWith(action, { proof: "request" });
    }
    expect(route).toHaveBeenCalledTimes(2);
  } finally {
    await dispose();
  }
});
