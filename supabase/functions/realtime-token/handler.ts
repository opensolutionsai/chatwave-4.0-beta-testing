import {
  createRemoteJWKSet,
  errors,
  importJWK,
  type JWK,
  jwtVerify,
  type JWTVerifyGetKey,
  SignJWT,
} from "npm:jose@6.3.1";

const project = "fir-chatwave-4-supa";
const google = createRemoteJWKSet(
  new URL(
    "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com",
  ),
);
const headers = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "POST, OPTIONS",
  "Access-Control-Allow-Headers":
    "authorization, apikey, content-type, x-client-info",
  "Cache-Control": "no-store",
};
const reply = (status: number, data: object) =>
  Response.json(data, { status, headers });

let publishedKey: JWK | undefined;
async function signingKey(): Promise<JWK> {
  const key = JSON.parse(Deno.env.get("CHATWAVE_SIGNING_JWK") ?? "{}");
  if (!key.d || !key.kid || key.kty !== "EC" || key.crv !== "P-256") {
    throw Error("Missing signing key");
  }
  // Use the ID Supabase actually published, even if import assigned a new ID.
  if (publishedKey && publishedKey.x === key.x && publishedKey.y === key.y) {
    return { ...key, kid: publishedKey.kid };
  }
  const response = await fetch(
    Deno.env.get("SUPABASE_URL") + "/auth/v1/.well-known/jwks.json",
    { signal: AbortSignal.timeout(5000) },
  );
  if (!response.ok) throw Error("Key discovery failed");
  const { keys } = await response.json();
  const match = keys.find((k: JWK) =>
    k.kid && k.alg === "ES256" && k.x === key.x && k.y === key.y
  );
  if (!match) throw Error("Signing key is not published");
  publishedKey = match;
  return { ...key, kid: match.kid };
}

export async function handle(
  req: Request,
  verifyKey: JWTVerifyGetKey = google,
  signer = signingKey,
) {
  if (req.method === "OPTIONS") {
    return new Response(null, { status: 204, headers });
  }
  if (req.method !== "POST") return reply(405, { error: "POST required" });
  const token = req.headers.get("authorization")?.match(/^Bearer ([^\s]+)$/i)
    ?.[1];
  const denied = () =>
    reply(401, { error: "Verified Firebase sign-in required" });
  if (!token || token.length > 8192) return denied();
  let identity;
  try {
    identity = (await jwtVerify(token, verifyKey, {
      algorithms: ["RS256"],
      audience: project,
      issuer: "https://securetoken.google.com/" + project,
      requiredClaims: ["sub", "exp", "iat", "auth_time"],
    })).payload;
  } catch (err) {
    if (
      err instanceof errors.JOSEError && !(err instanceof errors.JWKSTimeout)
    ) return denied();
    return reply(503, { error: "Identity verification unavailable" });
  }
  const now = Math.floor(Date.now() / 1000);
  const { sub, exp, iat, auth_time } = identity;
  if (
    typeof sub !== "string" || !sub || sub.length > 128 ||
    identity.aud !== project ||
    identity.email_verified !== true || !iat || iat > now || !exp ||
    exp <= now + 30 ||
    typeof auth_time !== "number" || auth_time > now
  ) return denied();
  try {
    const key = await signer();
    // Never accept a role, identity or expiry supplied in the request body.
    const jwt = await new SignJWT({ role: "authenticated" })
      .setProtectedHeader({ alg: "ES256", kid: key.kid, typ: "JWT" })
      .setSubject(sub).setAudience("authenticated").setIssuer(
        "chatwave-realtime",
      )
      .setIssuedAt(now).setExpirationTime(Math.min(exp, now + 3600))
      .sign(await importJWK(key, "ES256"));
    return reply(200, { access_token: jwt });
  } catch {
    return reply(503, { error: "Realtime signing unavailable" });
  }
}
