// Decode only for client cache decisions. Supabase and the exchange verify signatures.
export function claims(token) {
  try {
    const payload = token.split(".")[1].replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), c => c.charCodeAt(0)))) ?? {};
  } catch { return {}; }
}

export function usable(token, uid, margin = 30) {
  const data = claims(token);
  return !!uid && data.sub === uid && Number.isFinite(data.exp) && data.exp > Date.now() / 1000 + margin;
}

export function createRealtimeAuth({ current, firebaseToken, exchange, storage, forceExchange = false }) {
  const cacheKey = "cw_realtime_session";
  let cache, pending, generation = 0;
  function clear() {
    generation++;
    cache = pending = undefined;
    try { storage.removeItem(cacheKey); } catch {}
  }
  async function token() {
    const user = current();
    const version = generation;
    if (!user?.emailVerified) throw Error("Verified sign-in required");
    const uid = user.uid;
    const check = () => {
      if (current() !== user || generation !== version) throw Error("Session changed");
    };
    const raw = await firebaseToken();
    check();
    if (!usable(raw, uid)) throw Error("Firebase session expired");
    const identity = claims(raw);
    if (!forceExchange && identity.role === "authenticated") return raw;
    const session = JSON.stringify([uid, identity.auth_time]);
    if (!cache) {
      try { cache = JSON.parse(storage.getItem(cacheKey)); } catch {}
    }
    const valid = jwt => usable(jwt, uid, 60) && claims(jwt).role === "authenticated";
    if (cache?.session === session && valid(cache.token)) return cache.token;
    if (pending?.session === session) return pending.promise;
    const promise = exchange(raw).then(jwt => {
      check();
      if (!valid(jwt) || claims(jwt).exp > identity.exp) throw Error("Invalid realtime session");
      cache = { session, token: jwt };
      try { storage.setItem(cacheKey, JSON.stringify(cache)); } catch {}
      return jwt;
    }).finally(() => {
      if (pending?.promise === promise) pending = undefined;
    });
    pending = { session, promise };
    return promise;
  }
  return { token, clear };
}
