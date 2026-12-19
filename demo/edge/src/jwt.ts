// Minimal ES256 JWS (WebCrypto). Every token type carries its own `typ`, so a code, refresh token or client
// registration can never be presented as an access token.

export type TokenType = "at+jwt" | "rt+jwt" | "code+jwt" | "client+jwt";

const enc = new TextEncoder();
const dec = new TextDecoder();

export function b64url(data: ArrayBuffer | Uint8Array | string): string {
  const bytes = typeof data === "string" ? enc.encode(data) : new Uint8Array(data);
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

export function b64urlDecode(s: string): Uint8Array<ArrayBuffer> {
  if (!/^[A-Za-z0-9_-]*$/.test(s)) throw new Error("bad base64url");
  const pad = s.replace(/-/g, "+").replace(/_/g, "/") + "===".slice((s.length + 3) % 4);
  const bin = atob(pad);
  return Uint8Array.from(bin, (c) => c.charCodeAt(0));
}

export async function sha256b64url(s: string): Promise<string> {
  return b64url(await crypto.subtle.digest("SHA-256", enc.encode(s)));
}

export interface KeySet {
  kid: string;
  privateKey: CryptoKey;
  publicKey: CryptoKey;
  publicJwk: JsonWebKey & { kid: string; alg: string; use: string };
}

const ALG = { name: "ECDSA", namedCurve: "P-256" } as const;
const SIGN = { name: "ECDSA", hash: "SHA-256" } as const;

export async function importKeySet(privateJwk: JsonWebKey): Promise<KeySet> {
  if (privateJwk.kty !== "EC" || privateJwk.crv !== "P-256" || !privateJwk.d) throw new Error("SIGNING_JWK must be an EC P-256 private JWK");
  const { d: _d, key_ops: _o, ext: _e, ...pub } = privateJwk;
  const kid = (privateJwk as { kid?: string }).kid ?? (await sha256b64url(`${pub.x}.${pub.y}`)).slice(0, 16);
  const privateKey = await crypto.subtle.importKey("jwk", { ...privateJwk, key_ops: ["sign"] }, ALG, false, ["sign"]);
  const publicKey = await crypto.subtle.importKey("jwk", { ...pub, key_ops: ["verify"] }, ALG, true, ["verify"]);
  return { kid, privateKey, publicKey, publicJwk: { ...pub, kid, alg: "ES256", use: "sig" } };
}

export async function generateKeySet(): Promise<KeySet> {
  const pair = (await crypto.subtle.generateKey(ALG, true, ["sign", "verify"])) as CryptoKeyPair;
  return importKeySet((await crypto.subtle.exportKey("jwk", pair.privateKey)) as JsonWebKey);
}

export async function sign(keys: KeySet, typ: TokenType, claims: Record<string, unknown>): Promise<string> {
  const head = b64url(JSON.stringify({ alg: "ES256", typ, kid: keys.kid }));
  const body = b64url(JSON.stringify(claims));
  const sig = await crypto.subtle.sign(SIGN, keys.privateKey, enc.encode(`${head}.${body}`));
  return `${head}.${body}.${b64url(sig)}`;
}

export class TokenError extends Error {}

/** Verify signature, alg, typ and time claims. Returns the claims. */
export async function verify(
  keys: KeySet, token: string, typ: TokenType, opts: { iss: string; aud?: string; now?: number },
): Promise<Record<string, unknown>> {
  const parts = token.split(".");
  if (parts.length !== 3 || token.length > 8192) throw new TokenError("malformed token");
  const [h, p, s] = parts as [string, string, string];
  let header: Record<string, unknown>, claims: Record<string, unknown>;
  try {
    header = JSON.parse(dec.decode(b64urlDecode(h)));
    claims = JSON.parse(dec.decode(b64urlDecode(p)));
  } catch {
    throw new TokenError("malformed token");
  }
  if (header.alg !== "ES256") throw new TokenError("unsupported alg");
  if (header.typ !== typ) throw new TokenError("wrong token type");
  if (header.kid !== keys.kid) throw new TokenError("unknown key");
  const ok = await crypto.subtle.verify(SIGN, keys.publicKey, b64urlDecode(s), enc.encode(`${h}.${p}`));
  if (!ok) throw new TokenError("bad signature");
  const now = opts.now ?? Math.floor(Date.now() / 1000);
  if (claims.iss !== opts.iss) throw new TokenError("wrong issuer");
  if (opts.aud !== undefined && claims.aud !== opts.aud) throw new TokenError("wrong audience");
  if (typeof claims.exp === "number" && claims.exp < now - 30) throw new TokenError("token expired");
  if (typ !== "client+jwt" && typeof claims.exp !== "number") throw new TokenError("missing exp");
  if (typeof claims.nbf === "number" && claims.nbf > now + 30) throw new TokenError("token not yet valid");
  return claims;
}
