import * as ByteSize from "effect/ByteSize";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";
import {
  HttpIncomingMessage,
  HttpRouter,
  HttpServerRequest,
  HttpServerResponse,
} from "effect/http";

import { timingSafeEqualBase64Url } from "../auth/utils.ts";
import { API_MAX_BODY_BYTES } from "../http.ts";
import { requestUrl } from "../requestUrl.ts";
import { BridgeService } from "./BridgeService.ts";
import { HEALTH_ROUTE, MINT_ROUTE } from "./relayProtocol.ts";

const decodeJson = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown));
const noStore = { "cache-control": "no-store", pragma: "no-cache" };

const handle = Effect.fn("T3ConnectHttp.handle")(function* (name: "health" | "mintCredential") {
  const bridge = yield* BridgeService;
  if (!(yield* bridge.isEnabled)) return HttpServerResponse.empty({ status: 404 });
  const request = yield* HttpServerRequest.HttpServerRequest;
  const secret = Option.getOrUndefined(requestUrl(request))?.searchParams.get("p0_route");
  if (secret == null || !timingSafeEqualBase64Url(secret, bridge.routeSecret))
    return HttpServerResponse.empty({ status: 403, headers: noStore });

  const raw = yield* request.text.pipe(
    Effect.provideService(HttpIncomingMessage.MaxBodySize, ByteSize.bytes(API_MAX_BODY_BYTES)),
  );
  const nonempty = raw.trim().length > 0;
  if (
    nonempty &&
    request.headers["content-type"]?.split(";")[0]?.trim().toLowerCase() !== "application/json"
  )
    return HttpServerResponse.empty({ status: 415 });
  const body = nonempty ? decodeJson(raw) : Option.some(null);
  if (Option.isNone(body)) return HttpServerResponse.empty({ status: 400 });

  const response = yield* bridge.route(name, body.value);
  return yield* HttpServerResponse.json(response.body, {
    status: response.status,
    headers: noStore,
  });
});

export const layer = Layer.effectDiscard(
  Effect.gen(function* () {
    const router = yield* HttpRouter.HttpRouter;
    yield* router.add("POST", HEALTH_ROUTE, handle("health"));
    yield* router.add("POST", MINT_ROUTE, handle("mintCredential"));
  }),
);
