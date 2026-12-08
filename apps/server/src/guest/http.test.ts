import * as NodeCrypto from "@effect/platform-node/NodeCrypto";
import * as NodeHttpPlatform from "@effect/platform-node/NodeHttpPlatform";
import * as NodeServices from "@effect/platform-node/NodeServices";
import {
  type OrchestrationV2DomainEvent,
  GUEST_COMMAND_OUTPUT_ROUTE,
  GUEST_HISTORY_ROUTE,
  GUEST_SHARE_PARAM,
  GuestShareId,
  OrchestrationV2ThreadHistoryPage,
  OrchestrationV2TurnItem,
  ThreadId,
  guestSessionCookieName,
} from "@t3tools/contracts";
import { assert, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { HttpRouter } from "effect/http";

import { guestEvent } from "./guestProjection.ts";
import { idleThreadProjection, liveThreadShell } from "../mcp/McpToolAccess.testkit.ts";
import { GuestShareService } from "./GuestShareService.ts";
import * as GuestHttp from "./http.ts";

const decodeHistoryPage = Schema.decodeUnknownSync(
  Schema.toCodecJson(OrchestrationV2ThreadHistoryPage),
);
const decodeTurnItem = Schema.decodeUnknownEffect(OrchestrationV2TurnItem);

it.effect("negotiates compact guest history pages on the wire", () =>
  Effect.scoped(
    Effect.gen(function* () {
      const shareId = GuestShareId.make("share-compact");
      const threadId = ThreadId.make("thread:guest-compact");
      const now = DateTime.makeUnsafe("2026-10-05T00:00:00.000Z");
      const base = idleThreadProjection(liveThreadShell(threadId, { activeRunId: null }));
      const turnItem = yield* decodeTurnItem({
        id: "item:guest-1",
        threadId,
        runId: null,
        nodeId: null,
        providerThreadId: null,
        providerTurnId: null,
        nativeItemRef: null,
        parentItemId: null,
        ordinal: 1,
        type: "assistant_message",
        status: "completed",
        title: null,
        messageId: "msg:guest-1",
        text: "Compact guest wire check",
        streaming: false,
        startedAt: now,
        completedAt: now,
        updatedAt: now,
      });
      const projection = {
        ...base,
        turnItems: [turnItem],
        visibleTurnItems: [
          {
            sourceThreadId: threadId,
            sourceItemId: turnItem.id,
            visibility: "local" as const,
            position: 0,
            item: turnItem,
          },
        ],
      };
      const layerApp = GuestHttp.layer.pipe(
        Layer.provideMerge(
          Layer.mock(GuestShareService)({
            history: () =>
              Effect.succeed({
                snapshotSequence: 4,
                items: projection.visibleTurnItems,
                nextCursor: null,
                hasMoreHistory: false,
              }),
          }),
        ),
        Layer.provideMerge(
          Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer, NodeCrypto.layerDigest),
        ),
      );
      const { handler, dispose } = HttpRouter.toWebHandler(layerApp, { disableLogger: true });
      yield* Effect.addFinalizer(() => Effect.promise(dispose));
      const cookie = `${guestSessionCookieName(shareId)}=session-token`;

      const defaultHistoryResponse = yield* Effect.promise(() =>
        handler(
          new Request(
            `http://localhost${GUEST_HISTORY_ROUTE}?${GUEST_SHARE_PARAM}=${shareId}&cursor=c1`,
            { headers: { cookie } },
          ),
        ),
      );
      assert.strictEqual(defaultHistoryResponse.status, 200);
      const defaultRawHistory = (yield* Effect.promise(() => defaultHistoryResponse.json())) as {
        readonly ids?: ReadonlyArray<string>;
      };
      assert.isUndefined(defaultRawHistory.ids);

      const historyResponse = yield* Effect.promise(() =>
        handler(
          new Request(
            `http://localhost${GUEST_HISTORY_ROUTE}?${GUEST_SHARE_PARAM}=${shareId}&cursor=c1&compactIds=1`,
            { headers: { cookie } },
          ),
        ),
      );
      assert.strictEqual(historyResponse.status, 200);
      const rawHistory = (yield* Effect.promise(() => historyResponse.json())) as {
        readonly ids?: ReadonlyArray<string>;
      };
      assert.isArray(rawHistory.ids);
      const decodedHistory = decodeHistoryPage(rawHistory);
      assert.strictEqual(decodedHistory.items[0]?.item.id, turnItem.id);
    }),
  ),
);

it.effect("refuses command output without ever opening the command stream", () =>
  Effect.gen(function* () {
    const routes = GuestHttp.layer.pipe(
      Layer.provideMerge(
        Layer.mock(GuestShareService)({
          commandOutput: () => Effect.die("Guest output must never be opened"),
        }),
      ),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(
      routes.pipe(
        Layer.provideMerge(
          Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer, NodeCrypto.layerDigest),
        ),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    for (const cookie of ["", "t3_guest_share=session-token"]) {
      const response = yield* Effect.promise(() =>
        handler(
          new Request(`http://localhost${GUEST_COMMAND_OUTPUT_ROUTE}?share=share&item=command`, {
            headers: { cookie },
          }),
        ),
      );
      assert.equal(response.status, 404);
      assert.equal(yield* Effect.promise(() => response.text()), "");
    }
  }).pipe(Effect.scoped),
);

it.effect("drops unknown and private events before encoding the guest HTTP stream", () =>
  Effect.gen(function* () {
    const raw = [
      { type: "future.secret-event", payload: { stdout: "private-output" } },
      { type: "subagent.updated", payload: { prompt: "private-prompt", result: "private-result" } },
    ] as unknown as ReadonlyArray<OrchestrationV2DomainEvent>;
    const routes = GuestHttp.layer.pipe(
      Layer.provideMerge(
        Layer.mock(GuestShareService)({
          stream: () =>
            Effect.succeed(
              Stream.fromIterable(
                raw.flatMap((event) => {
                  const projected = guestEvent(event);
                  return projected === null
                    ? []
                    : [
                        {
                          type: "thread" as const,
                          item: { kind: "event" as const, sequence: 1, event: projected },
                        },
                      ];
                }),
              ),
            ),
        }),
      ),
    );
    const { handler, dispose } = HttpRouter.toWebHandler(
      routes.pipe(
        Layer.provideMerge(
          Layer.mergeAll(NodeHttpPlatform.layer, NodeServices.layer, NodeCrypto.layerDigest),
        ),
      ),
      { disableLogger: true },
    );
    yield* Effect.addFinalizer(() => Effect.promise(dispose));
    const response = yield* Effect.promise(() =>
      handler(new Request("http://localhost/api/guest/stream?share=share")),
    );
    assert.equal(response.status, 200);
    assert.equal(yield* Effect.promise(() => response.text()), "");
  }).pipe(Effect.scoped),
);
