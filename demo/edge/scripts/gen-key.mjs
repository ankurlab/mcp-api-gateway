// Generate the ES256 signing key for demo tokens and print it as a private JWK (one line).
// Usage: npm run gen-key | npx wrangler secret put SIGNING_JWK
const pair = await crypto.subtle.generateKey({ name: "ECDSA", namedCurve: "P-256" }, true, ["sign", "verify"]);
const jwk = await crypto.subtle.exportKey("jwk", pair.privateKey);
const kid = `demo-${new Date().toISOString().slice(0, 10)}`;
process.stdout.write(JSON.stringify({ kty: jwk.kty, crv: jwk.crv, x: jwk.x, y: jwk.y, d: jwk.d, kid }));
