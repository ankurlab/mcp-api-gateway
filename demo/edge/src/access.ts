// Demo access keys. The public can browse the catalog, but using the MCP server needs a key from Ankurlabs.
//
//  * The secret ACCESS_KEY_HASHES holds comma-separated SHA-256 hex digests of the keys (never the keys).
//    `npm run new-access-key` prints a new key and its hash.
//  * A key is checked wherever a token is issued: the playground (/api/demo/token), the OAuth consent page
//    (/oauth/authorize) and refresh (/oauth/token). Every token carries `akid` (the key id: first 16 hex chars of
//    its hash), and /mcp re-checks that the key id is still configured, so removing a hash revokes its tokens.
//  * No hashes configured means no access (fail closed).

const enc = new TextEncoder();

async function sha256hex(s: string): Promise<string> {
  const d = new Uint8Array(await crypto.subtle.digest("SHA-256", enc.encode(s)));
  return [...d].map((b) => b.toString(16).padStart(2, "0")).join("");
}

function configured(raw: string | undefined): string[] {
  return (raw ?? "").split(",").map((h) => h.trim().toLowerCase()).filter((h) => /^[0-9a-f]{64}$/.test(h));
}

function equal(a: string, b: string): boolean {
  if (a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

export const keyId = (hash: string) => hash.slice(0, 16);

/** The key id if `key` is a configured access key, else null. */
export async function checkAccessKey(env: { ACCESS_KEY_HASHES?: string }, key: unknown): Promise<string | null> {
  if (typeof key !== "string") return null;
  const k = key.trim();
  if (k.length < 8 || k.length > 200) return null;
  const h = await sha256hex(k);
  let found: string | null = null;
  for (const c of configured(env.ACCESS_KEY_HASHES)) if (equal(c, h)) found = keyId(c); // no early exit
  return found;
}

/** Whether a key id taken from a token is still configured. */
export function keyIdActive(env: { ACCESS_KEY_HASHES?: string }, akid: unknown): boolean {
  return typeof akid === "string" && configured(env.ACCESS_KEY_HASHES).some((h) => equal(keyId(h), akid));
}

export const contactUrl = (env: { CONTACT_URL?: string }) => env.CONTACT_URL || "https://ankurlabs.com";
