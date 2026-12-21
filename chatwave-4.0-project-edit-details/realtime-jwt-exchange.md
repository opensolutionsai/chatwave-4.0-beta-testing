# ChatWave 4.0 | Firebase sign-in and Supabase Realtime

**Start here** · [Run the JWT exchange test](https://opensolutionsai.github.io/chatwave-4.0-beta-testing/?test=jwt) · [Open the normal app](https://opensolutionsai.github.io/chatwave-4.0-beta-testing/)

This guide covers the beta site on GitHub Pages, the Supabase function named `realtime-token`, and the client that uses it. The site connects to live backend services. Use designated test accounts, harmless messages and disposable media. Keep your PIN, recovery file, passwords, Authorization headers, raw tokens and signing keys private. A screenshot of the small status panel alone is sufficient for most reports.

## 1. First test on GitHub Pages

**Objective** — prove that a real Firebase session can obtain a short-lived token from the deployed function and use it to subscribe to Supabase Realtime. A working login, a delivered message, or a successful image upload alone cannot prove this.

1. Open the [test link](https://opensolutionsai.github.io/chatwave-4.0-beta-testing/?test=jwt) in a current Chrome or Edge window. Keep the tab in the foreground. Check that the address still contains `?test=jwt` after any redirect.
2. Sign in with a verified ChatWave account. If prompted, unlock the existing vault with the correct PIN. Do not reset the vault to run this test. Wait for the conversation list.
3. Look near the bottom right for **ChatWave JWT test**. The test starts after successful vault boot and the profile write. It runs the real exchange even for an account that already has the Firebase role. No developer console commands are needed.
4. Check the first four rows below. They may appear in a different order. Open an existing unblocked one-to-one chat to add the fifth row. A group thread does not start that peer subscription.
5. Record the status with the tab visible. A background tab may intentionally stop tracking presence. If a status changes, record the sequence and whether it recovered.
6. Open the [normal link](https://opensolutionsai.github.io/chatwave-4.0-beta-testing/) in the same tab when finished. The test panel should disappear. Reloading the test URL deliberately requests another exchange.

| Panel row | Expected | What it proves |
| --- | --- | --- |
| Exchange | HTTP 200 | The function returned a successful HTTP response. Check the next row for token acceptance. |
| Token checks | Passed | The browser accepted the subject, role and expiry for this Firebase session. Local decoding alone does not validate signatures. |
| Presence | SUBSCRIBED | The online-users channel joined. Tracking and peer visibility still need a second account. |
| Call signaling | SUBSCRIBED | The incoming-call channel joined. Media permissions, call state and WebRTC connectivity are separate. |
| Peer updates | SUBSCRIBED | The selected peer's Postgres Changes subscription joined. Check actual events with a second account. |

**Pass criteria** — all five rows reach the expected states on a direct thread, with no recurring channel errors. These rows report the latest observed statuses. They do not certify message privacy, call quality, persistence, or capacity. A previous peer status can remain visible after leaving a chat. Reopen a direct thread before reporting a result.

**If the panel is missing** — confirm you are on the project path, including the trailing slash before the question mark. Hard-refresh once with Ctrl+Shift+R. Check that `app.js` and `realtime-auth.js` load with HTTP 200 and a JavaScript MIME type. Check for a blocked CDN, failed Google redirect, locked vault or failed profile write. Do not clear site storage as a first troubleshooting step. That can remove local state needed to unlock chats.

## 2. Why there are two authentication paths

The [original integration](./69337d4-2026-11-13-17-25-hybrid-auth-and-supabase-rls-fix.md) established Firebase-backed REST and Storage access. Its successful database writes did not establish that Realtime could join. The reported `InvalidJWTToken` error was consistent with a Firebase token that contained an expiry but lacked the database role. Supabase lists missing role or expiry among the causes in its [Realtime errors reference](https://supabase.com/docs/guides/realtime/error_codes).

Firebase Auth remains responsible for identity. Firestore still holds messages, conversations, read positions, account records and part of the call state. The PIN unlocks encrypted material separately. No JWT replaces that PIN or recovers old keys. This change does not migrate messages, add a Cloudflare dependency, rotate vault keys or modify database policies.

| Operation | Client and credential | Reason |
| --- | --- | --- |
| Firebase sign-in and Firestore | Firebase SDK | Existing Firebase identity and security rules remain in force. |
| Presence upsert and initial peer lookup | `firebaseApi` with original Firebase ID token | Existing policies reference Firebase claims. |
| Image and audio uploads | `firebaseApi` with original Firebase ID token | The reviewed Storage INSERT policies require the Firebase project audience and a non-null subject. |
| Offline keepalive request | Original Firebase token, if still valid for this UID | A stale token or another account's token must never be sent. |
| Realtime channels in normal mode | Native Firebase token when it has `role=authenticated`, otherwise the exchanged token | Avoid exchanges for users whose Firebase custom claims already satisfy Realtime. |
| Realtime channels in test mode | Exchanged token, including for native-role accounts | Exercise the function independently of previously provisioned accounts. |

Three pre-existing verified Firebase accounts had their role set directly before this release. New accounts do not automatically acquire a permanent Firebase custom claim from the Edge Function. They can use the exchange after email verification. No account IDs or credentials are needed in this guide.

### Request sequence

1. The Firebase SDK restores the session. ChatWave requests a fresh ID token during verified sign-in, then completes vault boot.
2. The Firestore conversation and incoming-call listeners start independently of the Realtime handshake. This is why one successful call can mask a broken WebSocket subscription.
3. `connectRealtime` asks `createRealtimeAuth` for a usable credential. The test URL skips the native-role shortcut. In ordinary use, the shortcut avoids the Edge Function entirely when the current Firebase JWT already contains the role.
4. If needed, the browser sends a POST to `/functions/v1/realtime-token` with the Firebase bearer token and the public project API key. No user-supplied UID, role or signing material is needed in the request body. The request has a 12-second client timeout.
5. The function validates the Firebase identity. It signs a separate ES256 token for the verified subject and returns `access_token` with cache control set to no-store.
6. The client checks the subject, role and remaining lifetime before creating the Realtime client. It calls `setAuth` before joining presence and call signaling. If a direct chat opened early, its peer listener waits for readiness.
7. WebRTC receives the Realtime client after authentication. Existing Firestore paths remain available while an exchange is pending. A failed exchange can therefore leave a partly functioning app.
8. When the session changes, stale asynchronous work is discarded. On logout the client clears the exchange cache and disconnects the previous channels. Already issued tokens have a finite lifetime and are not remotely revoked by closing a tab.

## 3. Token and security contract

| Property | Inbound Firebase token | Exchanged Realtime token |
| --- | --- | --- |
| Signature | RS256, Google Secure Token public keys | ES256, imported P-256 signing key |
| Issuer | `https://securetoken.google.com/fir-chatwave-4-supa` | `chatwave-realtime` |
| Audience | `fir-chatwave-4-supa` | `authenticated` |
| Subject | Nonempty Firebase UID up to 128 characters | Same verified UID, with no UUID conversion |
| Role | Original role can be absent | Fixed server-side to `authenticated` |
| Verification | Verified email, required time claims, valid signature, exact issuer and audience | Supabase verifies the signature. The browser checks expected claims for cache use. |
| Expiration | More than 30 seconds remaining at exchange | Earlier of Firebase expiration and one hour from signing |

The function uses `jose` with an explicit algorithm allowlist. It rejects future issue or authentication timestamps and unverified email. Its platform setting `verify_jwt = false` delegates authentication to the function's Firebase verifier. The public API key is not proof of identity. Removing the verifier, accepting a UID from a request body or signing an arbitrary role would be a serious security regression.

The handler reads `CHATWAVE_SIGNING_JWK` from Edge Function secrets. It matches the public coordinates against the project's published ES256 verification keys and uses the published key ID. A missing, malformed or unpublished key fails closed. A warm function instance may reuse the matching public key. The private key must never be included in Git, client JavaScript, build variables published by Pages, screenshots or logs. Treat access to project secrets and permission to deploy Edge Functions as privileged.

### Authorization boundaries

- A valid JWT identifies a user. Membership checks and channel permissions still determine which operations that user may perform. The issued token is a project credential. Using it only for Realtime in this client does not enforce a Realtime-only scope on the server.
- Existing Firebase UIDs are strings. The reviewed policies compare the JWT subject as text. Avoid assuming that every Firebase UID is a PostgreSQL UUID.
- The reviewed presence table had overlapping permissive policies, including a SELECT policy accepting anonymous reads. Some write policies compare only the subject. The reviewed media buckets were public. This release does not tighten those policies or certify confidentiality.
- Existing broadcast and presence topics should not be treated as private merely because a client joined with a token. Review [private channel authorization](https://supabase.com/docs/guides/realtime/authorization) separately before relying on channel isolation.
- Signature and expiry verification alone cannot guarantee immediate detection of a disabled Firebase account. Review revocation requirements for sensitive actions. Never reuse this exchange as proof of recent owner verification for destructive key resets.
- The app's existing Firebase token cache uses browser storage. The exchanged token uses tab session storage in normal operation. Same-origin JavaScript can access web storage. Keep third-party scripts under review, guard against XSS, and avoid sharing a browser profile between testers.

## 4. Caching, renewal and function usage

The one-minute timer checks local state. It does not intentionally POST every minute. Calls that overlap within one page and session share a pending exchange. A cached exchanged token needs more than 60 seconds remaining, the same UID and the same Firebase authentication time. Normal reloads can reuse session storage. Test mode uses page memory only. Storage restrictions may force a new exchange on reload.

Firebase token refresh and Supabase token renewal are separate. The app has an existing 45-minute Firebase refresh timer. A fresh Firebase ID token does not automatically invalidate an otherwise usable exchanged token for the same sign-in. When the selected Realtime token changes the client updates the socket credential. An offline browser, suspended tab or network failure can delay renewal. Check recovery after returning to the foreground.

| Action | Expected exchanges |
| --- | --- |
| Normal sign-in with native authenticated role | Zero |
| First eligible session without the role and no usable cache | One successful exchange under normal conditions |
| Second channel on the same page | Reuses the chosen credential |
| Normal refresh, same sign-in and valid session cache | Usually zero |
| Test URL reload | One fresh successful exchange under normal conditions |
| Send, receive, upload or mark as read | No dedicated token exchange per operation |
| Logout | No exchange required for clearing local state |
| Expired credential, a new tab, failed requests or reconnects | Additional exchanges possible |

Failures also consume capacity. A persistent error can cause repeated retries while the page is open. Close the test tab if it fails repeatedly and investigate the first failure. For planning, 1,000 daily users averaging eight calls per day over 30 days would use 240,000 invocations before failures and other functions. [Function usage](https://supabase.com/docs/guides/platform/manage-your-usage/edge-function-invocations) and [Realtime capacity](https://supabase.com/docs/guides/realtime/quotas) are different budgets. A successful smoke test does not demonstrate support for 1,000 simultaneous connections.

## 5. Browser acceptance checklist

Use two separate browser profiles or devices. Two tabs in a single profile may share Firebase authentication. Call them A and B in notes. Keep a separate list of which accounts have the native role, without recording email addresses in issue reports.

### A. Forced exchange on an existing account

- [ ] A opens the test URL, signs in and unlocks the vault. The panel reports HTTP 200 and Passed.
- [ ] Presence and Call signaling reach SUBSCRIBED.
- [ ] Opening an existing direct thread with B adds Peer updates with SUBSCRIBED.
- [ ] Opening and closing the same thread repeatedly does not produce recurring errors or a steadily growing set of sockets. The application may replace a peer channel on the same connection.
- [ ] Reloading the test link repeats the exchange. Switching to the normal link removes the panel.

### B. Normal sign-in and automatic fallback

- [ ] Open the normal app with an existing native-role account. A successful Realtime connection with no `realtime-token` request is expected.
- [ ] Use a verified test account without the custom role, if one is available. No one needs to remove an existing user's role. In DevTools, filter Network by `realtime-token` and check only the method and status. Expect a successful POST on a fresh eligible session. An OPTIONS preflight can precede it.
- [ ] Open several chats. There should be no POST per message or per new channel. Reload within the same tab while the token remains fresh and check for reuse.
- [ ] Sign out, then sign in to another authorized test account. The old identity's channels must stop. No old account messages or call events should appear in the new session.
- [ ] Leave a role-less test session active through a renewal window, then send a fresh message or initiate a call. Verify the session resumes without a manual login and without repeated POST failures. Do not change the system clock.

### C. Two-account regression checks

| Check | Action | Expected evidence |
| --- | --- | --- |
| Direct chat | A sends a unique harmless message to B, B opens it and replies | Both sides stay in the existing thread. Verify read indicators after opening. |
| Presence | Keep B visible, open B's direct chat on A, then sign out of B with no other active tabs | A eventually reflects the transition. Record elapsed time. Do not infer precise disconnect timing from a single background tab. |
| Storage | Send a small test image and a short non-sensitive voice note | Successful upload and readable image on B. Confirm actual audio playback, not just an advancing player. |
| Group | Exchange a test message in a dedicated group | Group chat continues working. Peer status in the panel applies to direct chats only. |
| Call | A starts an audio call, B answers, both speak, then A hangs up | Both ends receive audio and exit. Repeat for video if devices allow. |
| Cancellation | A cancels before B answers | No late ring or persistent overlay. Record whether B was already ringing. |
| Recovery after disconnect | Interrupt connectivity briefly, restore it, then repeat a message and call | No permanent spinner, duplicate thread or repeated sign-in error. A WebRTC transport test requires an actual media-path interruption. |
| Vault gate | On a test account that prompts for the PIN, enter one incorrect PIN and then the correct PIN | No app access through the incorrect PIN. No loss of existing encrypted history. Never trigger a destructive reset as part of this check. |

### D. Safe test report

Copy only this template into the issue tracker. Do not attach a full network export, WebSocket payload, console dump, secret settings screen or token response.

~~~text
Build or commit
Browser and device
Normal URL or test URL
Account category (native role / no role / unknown)
Exchange status
Token checks
Presence
Call signaling
Peer updates after opening direct chat
Observed action and expected result
Actual result and approximate local time with timezone
Did retry or reload recover?
~~~

## 6. Diagnosis by symptom

| Symptom | First checks | Next action |
| --- | --- | --- |
| OPTIONS 204 | Normal browser preflight | Look for the subsequent POST. Preflight alone is not an exchange. |
| No POST | Check test URL, vault, connectivity, native role and cache | Try the explicit test link once. Avoid clearing account data. |
| POST 401 | Missing or invalid bearer token, wrong Firebase project, unverified email or expired session | Confirm the intended account, sign out and back in normally, and verify device time. Do not paste an ID token into chat. |
| POST 404 | Function name, project URL and deployment status | Confirm `realtime-token` exists in the intended project. GitHub Pages does not deploy Edge Functions. |
| POST 405 | The function expects POST | Opening its URL as a web page sends GET and cannot validate an exchange. |
| POST 503 | Identity verification service unavailable or signing configuration missing | Check function health, the secret name, the public JWKS and whether the imported key has propagated. Never rotate keys as a first response. |
| Requesting then retry pending | Offline, timeout, blocked request, CORS or unavailable function | Look at the request status and network timing only. Review sanitized server events. |
| HTTP 200 then token check failure | Unexpected subject, role, expiration or browser clock | Stop and inspect client and function versions. Never weaken the checks to force a pass. |
| HTTP 200 but CHANNEL_ERROR or TIMED_OUT | Issuer, signature acceptance, key propagation, channel permissions, quota or connectivity | Check Realtime logs and [error codes](https://supabase.com/docs/guides/realtime/error_codes). A successful HTTP exchange does not prove a WebSocket join. |
| Only Peer updates fails | Direct chat selection, blocking, table publication, SELECT privileges and RLS | Verify the `user_presence` subscription in isolation. Avoid broadening access for diagnosis. |
| Call connects but panel fails | Firestore may have carried signaling | Record this as a Realtime failure even if the call worked. |
| Storage upload 401 or 403 | Check that the upload used the Firebase client and expected bucket | Inspect the audience and folder policies in the dashboard without exporting credentials. |
| Repeated CLOSED | Distinguish intentional unsubscribe on chat switch or logout from unexpected disconnect | Reproduce with the same thread open and the tab visible. Record just the status and timing. |

## 7. Deployment and key management for maintainers

**Already configured on the beta project.** Do not generate another key, alter the existing current key or run the setup helper to test the live site. Keep the standby key, previous keys and default Edge Function secrets unchanged during testing.

| Component | Location | Deployment boundary |
| --- | --- | --- |
| Browser startup and subscriptions | [app.js](../app.js) | Static site |
| Token selection and cache | [realtime-auth.js](../realtime-auth.js) | Static site, relative ES module |
| WebRTC integration | [webrtc.js](../webrtc.js) | Existing client, receives the authenticated Realtime client |
| Function entry point | [index.ts](../supabase/functions/realtime-token/index.ts) | Supabase Edge runtime |
| Verification and signing | [handler.ts](../supabase/functions/realtime-token/handler.ts) | Supabase Edge runtime |
| Platform setting | [config.toml](../supabase/config.toml) | Supabase CLI configuration |
| Local setup utility | [new-standby-key.mjs](../tools/new-standby-key.mjs) | Interactive Windows terminal only. Contains no generated key. |
| Client tests | [realtime-auth.test.mjs](../tests/realtime-auth.test.mjs) | Node test runner |
| Function tests | [handler_test.ts](../supabase/functions/realtime-token/handler_test.ts) | Deno with temporary test keys |

### Reproducing in a separate environment

1. Review all project-specific values before connecting a second environment. The browser configuration, function issuer and allowed Firebase audience must refer to the same intended Firebase project. The Supabase URL and publishable key must belong to the destination project. Isolate test data and review Firebase authorized domains for the GitHub Pages hostname.
2. Enable the [Supabase Firebase integration](https://supabase.com/docs/guides/auth/third-party/firebase-auth) for that Firebase project. Confirm the intended table, buckets, grants, RLS and publication separately. No schema migration accompanies this release.
3. For a new signing setup only, use a trusted Windows terminal with clipboard sync and history disabled. Run `node .\tools\new-standby-key.mjs` from the repository root. Use the interactive prompts to import the ES256 private JWK into **JWT Keys → Create standby key → Import an existing private key**. Keep the current signing key active.
4. Save the identical JWK as `CHATWAVE_SIGNING_JWK` under **Edge Functions → Secrets** in that same project. Complete the helper and confirm the private clipboard value has cleared. Never place the JWK in the site's directory, a CI log, a screenshot or a support ticket. Treat the project as privileged because its functions can access project secrets.
5. Check the public discovery URL at `<project-url>/auth/v1/.well-known/jwks.json` for the imported public key. Public key IDs and algorithms can be compared without exposing private material. Allow for propagation delay before retesting. A published key alone does not prove that the saved secret matches it.
6. Deploy the entry point and handler together. Keep the function's own Firebase verification in place. An example for an authenticated Supabase CLI, after confirming the target project, is `supabase functions deploy realtime-token --project-ref YOUR_TEST_PROJECT_REF`. Verify the function-specific setting in `supabase/config.toml` is applied. No Firebase CLI deployment is necessary to publish the GitHub Pages frontend.
7. Verify that a request without credentials receives HTTP 401 from the function. Use the beta test sequence above against the intended frontend. A successful positive exchange, subscription and subsequent event are separate acceptance checks.

See [Supabase signing keys](https://supabase.com/docs/guides/auth/signing-keys), [custom JWT support](https://supabase.com/docs/guides/auth/jwts), [function secrets](https://supabase.com/docs/guides/functions/secrets) and [Firebase ID token verification](https://firebase.google.com/docs/auth/admin/verify-id-tokens).

### Local verification

Use a modern Node.js release with ES module support and Deno 2. These tests need no production user credentials, project secrets or account changes. The initial Deno run may download the pinned JOSE package.

~~~powershell
node --check app.js
node --check realtime-auth.js
node --check tools/new-standby-key.mjs
node --test tests/realtime-auth.test.mjs
deno check --no-lock supabase/functions/realtime-token/index.ts
deno test --no-lock supabase/functions/realtime-token
git diff --check
~~~

The Node suite checks native role selection, forced exchange, concurrent calls, session reuse, logout, account switching and invalid returned claims. The Deno suite uses disposable keys to check accepted and rejected identities, fixed privileges, expiration and signing failure. It does not contact Google or validate the production secret.

### Release checks and rollback

- Verify the pushed commit on `v4-hybrid-dev` and confirm the Pages deployment completed. Compare both published modules with the committed files. A 200 response for the home page alone can still serve a previous release.
- For an issue confined to test mode, remove `?test=jwt` before changing infrastructure. For ordinary sign-in failure, compare a native-role session with an exchanged session to isolate the affected path.
- If a frontend regression requires rollback, review the change with the maintainer and restore the last known good browser files together. Reverting the exchange client can reintroduce missing-role failures for accounts without custom claims. Confirm deployed assets and rerun the smoke test appropriate to that version.
- A Git revert cannot undo Firebase custom claims, deployed Edge Functions or dashboard secrets. Preserve the current working signing key. If the signing secret may have leaked, stop using the affected issuer, follow the project's key-compromise procedure and review affected clients before revocation.
- Keep browser acceptance results separate from local tests. The baseline before the first hosted run includes local signing and cache tests, live rejection of an unauthenticated POST and discovery of two ES256 public keys. Positive authenticated exchange, successful channel joins, two-party media and load behavior require actual observations.
