import { PluginError } from "@t3tools/plugin-api";
import * as Effect from "effect/Effect";
import * as Schema from "effect/Schema";
import * as Stream from "effect/Stream";
import { output } from "../../sandboxes/output.ts";
import { fail, machineId, remoteName, result, type Lease } from "./model.ts";

const machine = Schema.Struct({ id: machineId, name: Schema.String, state: Schema.NonEmptyString });
const operation = Schema.Struct({ machineId });
const encode = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown));
const isPluginError = Schema.is(PluginError);

export function hosted(apiKey: string, send: typeof fetch) {
  const request = <A>(
    method: "GET" | "POST" | "DELETE",
    path: string,
    schema: Schema.Codec<A, unknown>,
    body?: object,
    headers?: Record<string, string>,
  ) =>
    Effect.tryPromise({
      try: async (signal) => {
        const response = await send("https://api.instabox.sh/v1/machines" + path, {
          method,
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(body && path ? 32000 : 8000)]),
          headers: { "X-API-Key": apiKey, "Content-Type": "application/json", ...headers },
          ...(body ? { body: encode(body) } : {}),
        });
        if (method === "GET" && response.status === 404) return null;
        if (!response.ok)
          throw fail(
            "InstaBox returned HTTP " + response.status + ". Check account access and box status.",
          );
        return (await response.json()) as unknown;
      },
      catch: (e) =>
        isPluginError(e) ? e : fail("InstaBox request failed. Check status before retrying."),
    }).pipe(
      Effect.flatMap((data) =>
        Schema.decodeUnknownEffect(schema)(data).pipe(
          Effect.mapError(() =>
            fail("Unexpected InstaBox response. Check the box in your account."),
          ),
        ),
      ),
    );
  return {
    create: (box: Lease, ttlSeconds: number) =>
      request(
        "POST",
        "",
        operation,
        { name: remoteName(box), deleteAfterSeconds: ttlSeconds, failFast: true },
        { "Idempotency-Key": box.key },
      ).pipe(Effect.map((op) => op.machineId)),
    inspect: (box: Lease) =>
      request("GET", "/" + (box.remoteId ?? remoteName(box)), Schema.NullOr(machine)),
    destroy: (id: string) =>
      request("DELETE", "/" + id, operation, undefined, { "X-Confirm-Delete": id }).pipe(
        Effect.as("deleting"),
      ),
    exec: Effect.fn("instabox.hosted.exec")(function* (id: string, command: string) {
      const data = yield* request("POST", "/" + id + "/exec", result, {
        cmd: command,
        timeoutSeconds: 20,
        noHistory: true,
      });
      const stdout = yield* output(Stream.make(Buffer.from(data.stdout)));
      const stderr = yield* output(Stream.make(Buffer.from(data.stderr)));
      return {
        ...data,
        stdout: stdout.text,
        stderr: stderr.text,
        truncated: data.truncated || stdout.truncated || stderr.truncated,
      };
    }),
  };
}
