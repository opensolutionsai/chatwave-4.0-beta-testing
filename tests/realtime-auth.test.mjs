import test from "node:test";
import assert from "node:assert/strict";
import { createRealtimeAuth, usable } from "../realtime-auth.js";

const now = Math.floor(Date.now()/1000);
const jwt = (sub, role, exp = now + 3600) =>
  "header." + Buffer.from(JSON.stringify({sub, role, exp, auth_time: now})).toString("base64url") + ".test";

function fixture(role) {
  const user = { uid: "first", emailVerified:true };
  const storage = {
    getItem() { return this.data; },
    setItem(_, v) { this.data = v; },
    removeItem() { delete this.data; }
  };
  let calls = 0;
  const options = {
    current: () => user,
    firebaseToken: async () => jwt(user.uid, role),
    storage,
    exchange: async () => { calls++; return jwt(user.uid, "authenticated"); }
  };
  return { options, user, storage, calls: () => calls };
}

test("native role bypasses exchange", async () => {
  const f = fixture("authenticated");
  assert.equal(await createRealtimeAuth(f.options).token(), jwt("first", "authenticated"));
  assert.equal(f.calls(), 0);
});

test("hosted smoke test exchanges a native session once per page without saving it", async () => {
  const f = fixture("authenticated");
  const session = createRealtimeAuth({...f.options, storage: null, forceExchange: true});
  await Promise.all([session.token(), session.token()]);
  await session.token();
  assert.equal(f.calls(), 1);
  assert.equal(f.storage.data, undefined);
});

test("parallel channels and reload share an exchange; logout clears it", async () => {
  const f = fixture();
  const session = createRealtimeAuth(f.options);
  await Promise.all([session.token(), session.token()]);
  await createRealtimeAuth(f.options).token();
  assert.equal(f.calls(), 1);
  session.clear();
  assert.equal(f.storage.data, undefined);
  await session.token();
  assert.equal(f.calls(), 2);
});

test("account change never reuses another subject", async () => {
  const f = fixture();
  const session = createRealtimeAuth(f.options);
  await session.token();
  f.user.uid = "second";
  assert.equal(await session.token(), jwt("second", "authenticated"));
  assert.equal(f.calls(), 2);
  assert.equal(usable(jwt("first","authenticated",now-1),"first"), false);
});

test("logout cancels a pending exchange", async () => {
  const f = fixture();
  const session = createRealtimeAuth({...f.options, exchange: async () => {
    session.clear();
    return jwt("first","authenticated");
  }});
  await assert.rejects(session.token(), /Session changed/);
  assert.equal(f.storage.data, undefined);
});

test("reject wrong subjects, wrong roles and overly long or expired tokens", async () => {
  for (const value of [jwt("other","authenticated"), jwt("first","other"),
      jwt("first","authenticated",now+7200), jwt("first","authenticated",now-1)]) {
    const session = createRealtimeAuth({...fixture().options, exchange: async () => value});
    await assert.rejects(session.token(), /Invalid realtime session/);
  }
});
