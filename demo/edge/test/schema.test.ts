import { describe, expect, it } from "vitest";
import { bundle } from "../src/bundle";
import { SUPPORTED_KEYWORDS, validate } from "../src/schema";

function keywords(schema: unknown, out = new Set<string>()): Set<string> {
  if (!schema || typeof schema !== "object") return out;
  for (const [k, v] of Object.entries(schema)) {
    out.add(k);
    if (k === "properties") for (const s of Object.values(v as object)) keywords(s, out);
    else if (k === "items" || k === "additionalProperties") keywords(v, out);
    else if (["anyOf", "oneOf", "allOf"].includes(k)) (v as unknown[]).forEach((s) => keywords(s, out));
  }
  return out;
}

describe("schema validator", () => {
  it("supports every keyword used by the generated tools", () => {
    const used = new Set<string>();
    for (const t of bundle.tools) keywords(t.inputSchema, used);
    expect([...used].filter((k) => !SUPPORTED_KEYWORDS.has(k))).toEqual([]);
  });

  it("validates the forecast tool like jsonschema would", () => {
    const s = bundle.tools.find((t) => t.name === "open_meteo__forecast")!.inputSchema;
    expect(validate(s, { latitude: 23.8, longitude: 90.4 })).toEqual([]);
    expect(validate(s, { latitude: 123, longitude: 90.4 })[0]).toContain("greater than the maximum");
    expect(validate(s, { longitude: 1 })[0]).toContain("'latitude' is a required property");
    expect(validate(s, { latitude: 1, longitude: 1, evil: true })[0]).toContain("additional property 'evil'");
    expect(validate(s, { latitude: 1, longitude: 1, hourly: ["nope"] })[0]).toContain("is not one of");
    expect(validate(s, { latitude: "1", longitude: 1 })[0]).toContain("is not of type");
  });

  it("checks patterns", () => {
    const s = bundle.tools.find((t) => t.name === "openlibrary__get_work")!.inputSchema;
    expect(validate(s, { work_id: "OL893414W" })).toEqual([]);
    expect(validate(s, { work_id: "../../admin" })[0]).toContain("does not match");
  });
});
