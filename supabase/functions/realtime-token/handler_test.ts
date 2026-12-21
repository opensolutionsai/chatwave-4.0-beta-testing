import {
  createLocalJWKSet,
  exportJWK,
  generateKeyPair,
  jwtVerify,
  SignJWT,
} from "npm:jose@6.3.1";
import { handle } from "./handler.ts";
const now = Math.floor(Date.now() / 1000);
const project = "fir-chatwave-4-supa";
const google = await generateKeyPair("RS256");
const signing = await generateKeyPair("ES256", { extractable: true });
const verify = createLocalJWKSet({
  keys: [{ ...await exportJWK(google.publicKey), kid: "test" }],
});
const key = async () => ({
  ...await exportJWK(signing.privateKey),
  kid: "local",
});
const identity = {
  iss: "https://securetoken.google.com/" + project,
  aud: project,
  email_verified: true,
  sub: "firebase-string-uid",
  auth_time: now - 10,
  iat: now,
  exp: now + 900,
};
async function request(overrides = {}, signer = google.privateKey) {
  const token = await new SignJWT({ ...identity, ...overrides })
    .setProtectedHeader({ alg: "RS256", kid: "test" }).sign(signer);
  return new Request("https://local/", {
    method: "POST",
    headers: { authorization: "Bearer " + token },
    body: JSON.stringify({ role: "service_role", sub: "other" }),
  });
}
Deno.test("verified user gets authenticated role and bounded expiry", async () => {
  const response = await handle(await request(), verify, key);
  if (response.status !== 200) throw Error("Exchange failed");
  const jwt = (await response.json()).access_token;
  const { payload, protectedHeader } = await jwtVerify(jwt, signing.publicKey, {
    audience: "authenticated",
    issuer: "chatwave-realtime",
  });
  if (
    protectedHeader.kid !== "local" || payload.role !== "authenticated" ||
    payload.sub !== identity.sub || payload.exp !== identity.exp
  ) throw Error("Incorrect claims");
});
Deno.test("rejects invalid identities and signatures", async () => {
  const other = await generateKeyPair("RS256");
  for (
    const req of [
      new Request("https://local/", { method: "POST" }),
      await request({}, other.privateKey),
      ...await Promise.all(
        [
          { aud: "other" },
          { iss: "other" },
          { exp: now - 1 },
          { sub: "" },
          { email_verified: false },
          { auth_time: now + 600 },
          { iat: now + 600 },
        ].map((x) => request(x)),
      ),
    ]
  ) {
    if ((await handle(req, verify, key)).status !== 401) {
      throw Error("Expected rejection");
    }
  }
});
Deno.test("fails closed when signing is unavailable", async () => {
  const result = await handle(await request(), verify, async () => {
    throw Error("secret");
  });
  if (result.status !== 503 || (await result.text()).includes("secret")) {
    throw Error("Unsafe failure");
  }
});
