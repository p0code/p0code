import { afterEach, describe, expect, it, vi } from "vite-plus/test";

import { api, errorOutput, errorStatus } from "./api";

describe("api error handling", () => {
  afterEach(() => {
    vi.unstubAllGlobals();
  });

  it("preserves HTTP status and startup output from failed deploy responses", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(
            JSON.stringify({
              _tag: "DockerDeployError",
              reason: "failed",
              message: "The new app exited during startup (exit code 1).",
              output: "Error: DATABASE_URL is required",
            }),
            { status: 400, headers: { "Content-Type": "application/json" } },
          ),
      ),
    );

    let caught: unknown;
    try {
      await api("/api/deploy/docker/apps", { name: "demo" });
    } catch (error) {
      caught = error;
    }

    expect(caught).toBeInstanceOf(Error);
    expect((caught as Error).message).toBe("The new app exited during startup (exit code 1).");
    expect(errorStatus(caught)).toBe(400);
    expect(errorOutput(caught)).toBe("Error: DATABASE_URL is required");
  });

  it("dispatches signed-out on 401 except for login", async () => {
    const dispatched: string[] = [];
    vi.stubGlobal("window", {
      dispatchEvent: (event: Event) => {
        dispatched.push(event.type);
        return true;
      },
    });
    vi.stubGlobal(
      "fetch",
      vi.fn(
        async () =>
          new Response(JSON.stringify({ message: "invalid or expired code" }), {
            status: 401,
            headers: { "Content-Type": "application/json" },
          }),
      ),
    );

    await expect(api("/api/auth/login", { code: "BAD" })).rejects.toThrow(
      "invalid or expired code",
    );
    expect(dispatched).toEqual([]);

    await expect(api("/api/portal/session")).rejects.toThrow("invalid or expired code");
    expect(dispatched).toEqual(["signed-out"]);
  });
});
