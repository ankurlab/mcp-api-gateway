import { describe, expect, it } from "vitest";
import { bundle, toolsByName } from "../src/bundle";
import { UpstreamBlocked, buildRequest, encodePathValue, execute } from "../src/executor";

const pet = toolsByName.get("petstore__get_pet")!;
const petApi = bundle.apis.petstore!;

describe("executor", () => {
  it.each([
    ["../store/inventory", "/api/v3/pet/..%2Fstore%2Finventory"],
    ["a/b?c#d", "/api/v3/pet/a%2Fb%3Fc%23d"],
  ])("encodes path params like the Python gateway (%s)", (value, path) => {
    expect(buildRequest(pet, petApi, { petId: value }).url.pathname).toBe(path);
  });

  it.each([".", ".."])("refuses dot segments, which WHATWG URL would normalise (%s)", (value) => {
    expect(() => buildRequest(pet, petApi, { petId: value })).toThrow("must not be '.' or '..'");
    expect(new URL("https://h/a/b/%2E%2E").pathname).toBe("/a/"); // why: the platform behaviour this guards against
  });

  it("encodes characters encodeURIComponent leaves alone", () => {
    expect(encodePathValue("a'(b)*!")).toBe("a%27%28b%29%2A%21");
  });

  it("serializes form arrays without explode and pins default_query", () => {
    const f = buildRequest(toolsByName.get("open_meteo__forecast")!, bundle.apis["open-meteo"]!, { latitude: 1, longitude: 2, daily: ["a", "b"] });
    expect(f.url.searchParams.get("daily")).toBe("a,b");
    const wb = buildRequest(toolsByName.get("worldbank__get_country")!, bundle.apis.worldbank!, { country_code: "BD" });
    expect(wb.url.toString()).toBe("https://api.worldbank.org/v2/country/BD?format=json");
  });

  it("re-checks the host allow-list on redirects", async () => {
    const fetchImpl = (async () => new Response(null, { status: 302, headers: { location: "https://169.254.169.254/latest" } })) as typeof fetch;
    await expect(execute(pet, petApi, { petId: 1 }, 1024, fetchImpl)).rejects.toThrow(UpstreamBlocked);
  });

  it("follows allowed redirects and caps the body", async () => {
    const calls: string[] = [];
    const fetchImpl = (async (u: string) => {
      calls.push(u);
      if (calls.length === 1) return new Response(null, { status: 302, headers: { location: "/books/OL1M.json" } });
      return new Response("x".repeat(5000), { headers: { "content-type": "application/json", "set-cookie": "a=b" } });
    }) as typeof fetch;
    const tool = toolsByName.get("openlibrary__get_edition_by_isbn")!;
    const r = await execute(tool, bundle.apis.openlibrary!, { isbn: "9780441013593" }, 1000, fetchImpl);
    expect(calls[1]).toBe("https://openlibrary.org/books/OL1M.json");
    expect(r.redirects).toBe(1);
    expect(r.truncated).toBe(true);
    expect(r.body.byteLength).toBe(1000);
    expect(r.headers["set-cookie"]).toBeUndefined();
  });

  it("reports timeouts as an outcome, not an exception", async () => {
    const fetchImpl = (async () => { throw Object.assign(new Error("t"), { name: "TimeoutError" }); }) as typeof fetch;
    const r = await execute(pet, petApi, { petId: 1 }, 1024, fetchImpl);
    expect(r.outcome).toBe("timeout");
  });
});
