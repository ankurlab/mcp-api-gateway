// Print a new demo access key and its SHA-256 hash.
// Give the key to the person; add the hash to the ACCESS_KEY_HASHES secret (comma-separated):
//   npx wrangler secret put ACCESS_KEY_HASHES
import { createHash, randomBytes } from "node:crypto";
const alphabet = "ABCDEFGHJKLMNPQRSTUVWXYZ23456789";
const bytes = randomBytes(20);
let key = "ankur-";
for (let i = 0; i < 20; i++) key += alphabet[bytes[i] % alphabet.length] + (i % 5 === 4 && i < 19 ? "-" : "");
console.log(`key:  ${key}`);
console.log(`hash: ${createHash("sha256").update(key).digest("hex")}`);
