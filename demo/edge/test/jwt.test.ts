import { describe, expect, it } from "vitest";
import { b64url, generateKeySet, sign, verify } from "../src/jwt";

const opts = { iss: "https://x", aud: "https://x/mcp" };

describe("jwt", () => {
  it("round-trips and checks typ, issuer, audience, expiry", async () => {
    const k = await generateKeySet();
    const now = Math.floor(Date.now() / 1000);
    const t = await sign(k, "at+jwt", { iss: "https://x", aud: "https://x/mcp", exp: now + 60 });
    expect((await verify(k, t, "at+jwt", opts)).aud).toBe("https://x/mcp");
    await expect(verify(k, t, "code+jwt", opts)).rejects.toThrow("wrong token type");
    await expect(verify(k, t, "at+jwt", { ...opts, iss: "https://y" })).rejects.toThrow("wrong issuer");
    await expect(verify(k, t, "at+jwt", { ...opts, aud: "https://x/other" })).rejects.toThrow("wrong audience");
    await expect(verify(k, t, "at+jwt", { ...opts, now: now + 3600 })).rejects.toThrow("expired");
  });

  it("rejects other keys, alg none and tampering", async () => {
    const [k1, k2] = [await generateKeySet(), await generateKeySet()];
    const t = await sign(k1, "at+jwt", { iss: "https://x", aud: "https://x/mcp", exp: 2e9 });
    await expect(verify(k2, t, "at+jwt", opts)).rejects.toThrow();
    const [, p] = t.split(".");
    const none = `${b64url(JSON.stringify({ alg: "none", typ: "at+jwt", kid: k1.kid }))}.${p}.`;
    await expect(verify(k1, none, "at+jwt", opts)).rejects.toThrow();
    const tampered = t.replace(/\.([^.]+)\./, (_m, body) => `.${b64url(JSON.stringify({ ...JSON.parse(atob(body.replace(/-/g, "+").replace(/_/g, "/"))), aud: "https://x/mcp", roles: ["Gateway.Admin"] }))}.`);
    await expect(verify(k1, tampered, "at+jwt", opts)).rejects.toThrow("bad signature");
  });
});
