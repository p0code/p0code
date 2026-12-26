import { describe, expect, it } from "@effect/vitest";
import * as Schema from "effect/Schema";

import { definition } from "./definition.ts";

const id = "382580ab-1368-4e85-bfa3-b02e01400c9f";

describe("Bitwarden definition", () => {
  it("accepts only a bare secret id", () => {
    expect(definition.isReference(id)).toBe(true);
    expect(definition.isReference(id.toUpperCase())).toBe(true);
    for (const reference of [
      "--help",
      "OPENAI_API_KEY",
      `{${id}}`,
      id.replaceAll("-", ""),
      `${id} --access-token=x`,
      `${id}\n`,
    ]) {
      expect(definition.isReference(reference), reference).toBe(false);
    }
  });

  it("refuses a config that carries anything, such as a token", () => {
    const isConfig = Schema.is(definition.configSchema);
    expect(isConfig({})).toBe(true);
    for (const config of [undefined, null, "", { accessToken: "0.token" }]) {
      expect(isConfig(config)).toBe(false);
    }
  });
});
