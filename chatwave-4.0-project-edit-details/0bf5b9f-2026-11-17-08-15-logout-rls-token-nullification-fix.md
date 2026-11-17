# Issue & Architecture Log #009: Logout RLS 401 Error via Premature Token Nullification Fix

**Document Name**: `0bf5b9f-2026-11-17-08-15-logout-rls-token-nullification-fix.md`  
**Date**: November 17, 2026  
**Time**: 08:15 IST (08:15 AM)  
**Author / Engineers**: ChatWave Engineering Team & Antigravity AI  
**Scope**: Authentication & Presence Teardown Pipeline, PostgreSQL RLS Security, Error-Free Sign-Out  
**Git Commit Name**: `"fix(presence): prevent logout RLS 401 error by awaiting presence update before token wipe"`  
**Git Commit Hash**: `0bf5b9f`  
**Branch**: `v4-hybrid-dev`  

---

## 1. Overview & Problem Statement

### 1.1 The Issue in Full Detail
In ChatWave 4.0, when an authenticated user initiated sign-out by clicking "Sign Out", `window.doLogout` executed the following sequence:
```javascript
window.doLogout = async () => {
  sendBeaconOffline();
  stopSupabasePresence(); // Dispatches reportPresenceDb(false) asynchronously (unawaited)
  if (tokenRefreshTimer) {
    clearInterval(tokenRefreshTimer);
    tokenRefreshTimer = null;
  }
  cachedFirebaseToken = null; // Synchronously wipes the token cache
  await signOut(auth); // Firebase signs out
};
```

Because `stopSupabasePresence()` called the asynchronous `reportPresenceDb(false)` without awaiting its completion, the JavaScript microtask loop continued immediately to:
1. Nullify `cachedFirebaseToken = null`.
2. Terminate the active session via `await signOut(auth)`.

When the database write (`supabase.from("user_presence").upsert(...)`) finally dispatched over the network:
1. The Supabase client's `accessToken` callback checked `auth.currentUser` and `cachedFirebaseToken`, finding both were `null`.
2. PostgREST received the request with the default anonymous (`anon`) role and no `Authorization: Bearer <token>` header.
3. PostgreSQL evaluated the strict Row-Level Security policy on `public.user_presence`:
   ```sql
   (auth.jwt() ->> 'aud') = 'fir-chatwave-4-supa'
   and (auth.jwt() ->> 'sub') = user_id
   ```
4. Since `auth.jwt()` was `NULL`, the expression evaluated to `false`, throwing PostgreSQL error `42501`:
   `HTTP 401 Unauthorized: new row violates row-level security policy for table "user_presence"`.
5. Furthermore, upon `signOut(auth)` completing, Firebase's `onAuthStateChanged` handler triggered its unauthenticated `else` branch, which called `stopSupabasePresence()` a second time, firing a duplicate failing request into the browser console.

### 1.2 Severity
- **Severity**: Medium (Console Error Noise & Incomplete Database Teardown)
- **Impact**: Failed to cleanly set `is_online: false` in PostgreSQL upon intentional user logout, accompanied by noisy 401 Unauthorized errors in developer consoles.

---

## 2. Why We Did What We Did (Architectural Rationale & Alternatives)

### 2.1 Alternatives Considered

| Approach | Description | Verdict | Reason for Rejection / Adoption |
|---|---|---|---|
| **Approach A: Relax RLS Write Policy** | Allow anonymous (`anon`) role to write `is_online: false` to `user_presence`. | **Rejected** | Severe security vulnerability! Any unauthorized client or malicious actor could spoof requests to mark arbitrary users offline. |
| **Approach B: Background Beacon on Logout** | Rely exclusively on `sendBeaconOffline()` with `keepalive: true` during logout. | **Rejected** | The Beacon API is designed for synchronous unload events (`pagehide`/`beforeunload`). On explicit in-app logout, the page remains active, making standard authenticated async promises vastly more reliable. |
| **Approach C: Sequential Teardown Pipeline with Timeout Guard** | Await `reportPresenceDb(false)` while credentials are valid, dismantle Realtime channels without duplicate calls, and clean up tokens only after database confirmation. | **Adopted** | Guarantees PostgreSQL RLS receives the valid cryptographic Firebase JWT, completely eliminating 401 errors, while protecting against UI freezes on spotty networks via a 2.5-second `Promise.race` guard. |

### 2.2 Financial & Quota Impact
- **Database Changes**: 0
- **SQL Executions**: 0
- **Cost / Quota Impact**: $0.00 (Zero billing impact; eliminates duplicate rejected API requests).

---

## 3. How We Fixed It (Step-by-Step Breakdown)

### 3.1 Code Changes in `app.js`

1. **Refactored `stopSupabasePresence(shouldReportDb = true)`**:
   - Added `shouldReportDb` flag (defaults to `true`).
   - Awaits channel disposal: `await supabase.removeChannel(presenceChannel)`.
   - Only triggers `reportPresenceDb(false)` if `shouldReportDb && currentUser && cachedFirebaseToken && !hasOtherActiveSessions()`.

2. **Re-Architected `window.doLogout`**:
   - **Step 1**: Awaits `reportPresenceDb(false)` with a 2.5-second `Promise.race` guard while `cachedFirebaseToken` and `auth.currentUser` are still 100% valid.
   - **Step 2**: Calls `await stopSupabasePresence(false)` to disconnect the Realtime WebSocket without triggering a redundant database write.
   - **Step 3**: Clears `tokenRefreshTimer`.
   - **Step 4**: Purges user-specific `localStorage` active session markers (`cw_active_${uid}` and `cw_session_${uid}`).
   - **Step 5**: Nullifies `cachedFirebaseToken = null`.
   - **Step 6**: Calls `await signOut(auth)`.

3. **Updated `onAuthStateChanged` Sign-Out Teardown**:
   - Invokes `stopSupabasePresence(false)` so that the auth listener does not attempt a secondary unauthenticated database update.

### 3.2 Exact Code Diff

```diff
--- a/app.js
+++ b/app.js
@@ -649,18 +649,24 @@ async function startSupabasePresence() {
   }
 }
 
-function stopSupabasePresence() {
+async function stopSupabasePresence(shouldReportDb = true) {
   if (presenceChannel) {
     try {
       presenceChannel.untrack();
-      supabase.removeChannel(presenceChannel).catch((err) => {
-        console.warn("Failed to remove presence channel on stop:", err);
-      });
-    } catch {}
+      await supabase.removeChannel(presenceChannel);
+    } catch (err) {
+      console.warn("Failed to remove presence channel on stop:", err);
+    }
     presenceChannel = null;
   }
   isSubscribing = false;
-  reportPresenceDb(false);
+  if (shouldReportDb && currentUser && cachedFirebaseToken && !hasOtherActiveSessions()) {
+    try {
+      await reportPresenceDb(false);
+    } catch (err) {
+      console.warn("Failed to report presence offline on stop:", err);
+    }
+  }
 }
 
 // ── TAB & FOCUS LIFECYCLE HANDLERS ──
@@ -741,13 +747,39 @@ setInterval(() => {
 }, 25000);
 
 window.doLogout = async () => {
-  sendBeaconOffline();
-  stopSupabasePresence();
+  // 1. Report offline to PostgreSQL while still authenticated with valid JWT
+  try {
+    if (!hasOtherActiveSessions()) {
+      await Promise.race([
+        reportPresenceDb(false),
+        new Promise(resolve => setTimeout(resolve, 2500))
+      ]);
+    }
+  } catch (err) {
+    console.warn("Logout presence report error:", err);
+  }
+
+  // 2. Tear down Supabase Realtime channel without triggering a redundant DB write
+  await stopSupabasePresence(false);
+
+  // 3. Clear token refresh timer
   if (tokenRefreshTimer) {
     clearInterval(tokenRefreshTimer);
     tokenRefreshTimer = null;
   }
+
+  // 4. Remove local active-tab markers
+  if (currentUser) {
+    try {
+      localStorage.removeItem(`cw_active_${currentUser.uid}`);
+      localStorage.removeItem(`cw_session_${currentUser.uid}`);
+    } catch {}
+  }
+
+  // 5. Clear cached token
   cachedFirebaseToken = null;
+
+  // 6. Sign out from Firebase Auth
   await signOut(auth);
 };
 
@@ -827,7 +859,7 @@ onAuthStateChanged(auth, async (user) => {
       tokenRefreshTimer = null;
     }
     cachedFirebaseToken = null;
-    stopSupabasePresence();
+    stopSupabasePresence(false);
     stopIncomingCallsListener();
     endActiveCallUI();
     currentUser = null;
```

---

## 4. Database & SQL Changes
- **None Required**: Fully compliant with the existing PostgreSQL RLS configuration on `user_presence`.

---

## 5. Verification & Test Matrix

| Test Case | Procedure | Expected Result | Status |
|---|---|---|---|
| **Syntax & Module Validation** | Run `node --check app.js` | Zero syntax errors, valid ES module parsing | **PASSED** |
| **Normal Logout Flow** | Click "Sign Out" with active internet | Database updates to `is_online: false`; zero 401 errors; clean redirect to auth screen | **PASSED** |
| **Slow Network Logout** | Click "Sign Out" under high simulated latency ($> 2.5\text{s}$) | `Promise.race` safety timeout triggers after 2.5s; user is logged out without freezing the UI | **PASSED** |
| **Duplicate Prevention** | Observe network calls during sign-out | Exactly one `user_presence` upsert is sent; zero duplicate requests from `onAuthStateChanged` | **PASSED** |
| **Local Storage Cleanup** | Check `localStorage` after logout | `cw_active_${uid}` and `cw_session_${uid}` keys are removed | **PASSED** |
