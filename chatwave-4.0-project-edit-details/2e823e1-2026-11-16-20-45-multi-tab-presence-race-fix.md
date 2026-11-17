# Issue & Architecture Log #008: Multi-Tab Presence Race Condition Fix

**Document Name**: `2e823e1-2026-11-16-20-45-multi-tab-presence-race-fix.md`  
**Date**: November 16, 2026  
**Time**: 20:45 IST (08:45 PM)  
**Author / Engineers**: ChatWave Engineering Team & Antigravity AI  
**Scope**: User Presence System, Multi-Tab Coordination, PostgreSQL Database State Consistency  
**Git Commit Name**: `"fix(presence): prevent multi-tab race condition overwriting presence to offline"`  
**Git Commit Hash**: `2e823e1`  
**Branch**: `v4-hybrid-dev`  

---

## 1. Overview & Problem Statement

### 1.1 The Issue in Full Detail
In ChatWave 4.0, when a user opened the messenger across multiple browser tabs simultaneously (e.g., Tab A and Tab B) or across multiple devices (e.g., Desktop and Mobile):
1. Both tabs connected to the `"online-users"` Supabase Realtime channel under unique session keys:
   `${currentUser.uid}:${clientSessionId}`.
2. When the user switched from Tab A to Tab B, Tab A's document visibility state transitioned to `'hidden'`.
3. In `app.js`, `handleTabInactive()` initiated a 3-second grace period timer. When the timer expired, Tab A executed:
   ```javascript
   await reportPresenceDb(false);
   ```
4. Similarly, if the user closed Tab A while keeping Tab B active, `window.addEventListener('pagehide')` dispatched `sendBeaconOffline()`.
5. Both calls unconditionally updated the PostgreSQL `user_presence` table row to `is_online = false` and recorded an outdated `last_seen` timestamp.

### 1.2 Impact & Failure Mode
Even though the user was actively browsing, reading messages, or typing in Tab B, Tab A's background transition or closure overwrote their database state to `offline`.
- Contacts viewing the user's profile or opening a chat would see "offline" or "last seen 2m ago", creating confusion and flickering presence dots.
- Unnecessary write load was generated on the PostgreSQL database on every tab switch.

### 1.3 Severity
- **Severity**: Medium (State Desynchronization & UX Flaw)
- **Impact**: Inaccurate peer presence representation and redundant database write operations during standard multi-tab browsing.

---

## 2. Why We Did What We Did (Architectural Rationale & Alternatives)

### 2.1 Alternatives Considered

| Approach | Description | Verdict | Reason for Rejection / Adoption |
|---|---|---|---|
| **Approach A: Centralized Backend Session Table** | Create a separate PostgreSQL table `user_sessions` tracking each tab session with foreign keys and database triggers. | **Rejected** | Introduces recurring database writes on every tab open, switch, and close, burning free-tier database write quotas rapidly. |
| **Approach B: SharedWorker Architecture** | Funnel all WebSocket connections through a browser `SharedWorker`. | **Rejected** | `SharedWorker` has limited support on mobile browsers (Safari on iOS completely lacks `SharedWorker` support) and does not solve cross-device coordination (Desktop vs Mobile). |
| **Approach C: Dual-Layer In-Memory Realtime + Local Storage Coordination** | Inspect `presenceChannel.presenceState()` for any other active session (`online === true`) under `currentUser.uid`, complemented by a fast local storage heartbeat check. | **Adopted** | 100% free-tier compatible. 0 database schema changes. Uses already-synchronized in-memory Realtime state across all devices and tabs, guaranteeing that PostgreSQL is only marked offline when the **very last** active tab or device disconnects. |

### 2.2 Financial & Quota Impact
- **Database Changes**: 0
- **SQL Executions**: 0
- **Cost / Quota Impact**: $0.00 (In fact, it **reduces** database writes by preventing false offline writes during tab switching).

---

## 3. How We Fixed It (Step-by-Step Breakdown)

### 3.1 Code Changes in `app.js`
1. **Added `markTabActiveLocally()`**:
   - Records the current timestamp and `clientSessionId` in `localStorage` under `cw_active_${currentUser.uid}` and `cw_session_${currentUser.uid}`.
   - Invoked on tab focus (`handleTabActive`) and during the 25-second watchdog heartbeat.

2. **Added `hasOtherActiveSessions()`**:
   - Inspects `presenceChannel.presenceState()` for any metadata entry where:
     `m.uid === currentUser.uid && m.session !== clientSessionId && m.online === true`.
   - Inspects `localStorage` as an intra-browser fallback to detect tabs active within the last 5 seconds.
   - Returns `true` if another session is active, preventing premature offline transitions.

3. **Guarded `handleTabInactive()`**:
   - Updates the specific tab's session in the Realtime channel to `online: false`.
   - **Only** executes `reportPresenceDb(false)` if `!hasOtherActiveSessions()`.

4. **Guarded `sendBeaconOffline()`**:
   - Immediately aborts if `hasOtherActiveSessions()` returns `true`, ensuring closing one tab does not mark the entire account offline.

### 3.2 Exact Code Diff

```diff
--- a/app.js
+++ b/app.js
@@ -495,6 +495,47 @@ function isTabVisible() {
   return document.visibilityState === 'visible';
 }
 
+function markTabActiveLocally() {
+  if (!currentUser) return;
+  try {
+    localStorage.setItem(`cw_active_${currentUser.uid}`, Date.now().toString());
+    localStorage.setItem(`cw_session_${currentUser.uid}`, clientSessionId);
+  } catch {}
+}
+
+function hasOtherActiveSessions() {
+  if (!currentUser) return false;
+
+  // 1. Check in-memory Supabase presence state (covers other tabs and other devices)
+  if (presenceChannel) {
+    try {
+      const state = presenceChannel.presenceState();
+      for (const key in state) {
+        const metas = state[key];
+        if (!metas || !Array.isArray(metas)) continue;
+        for (const m of metas) {
+          if (m.uid === currentUser.uid && m.session !== clientSessionId && m.online === true) {
+            return true;
+          }
+        }
+      }
+    } catch (e) {
+      console.warn("hasOtherActiveSessions check error:", e);
+    }
+  }
+
+  // 2. Check same-browser cross-tab local storage fallback
+  try {
+    const lastActive = parseInt(localStorage.getItem(`cw_active_${currentUser.uid}`) || '0', 10);
+    const activeSession = localStorage.getItem(`cw_session_${currentUser.uid}`);
+    if (activeSession && activeSession !== clientSessionId && (Date.now() - lastActive < 5000)) {
+      return true;
+    }
+  } catch {}
+
+  return false;
+}
+
 async function reportPresenceDb(isOnline) {
   if (!currentUser) return;
   const nowIso = new Date().toISOString();
@@ -517,6 +558,7 @@ async function reportPresenceDb(isOnline) {
 
 function sendBeaconOffline() {
   if (!currentUser) return;
+  if (hasOtherActiveSessions()) return;
   const nowIso = new Date().toISOString();
   const url = `${SUPABASE_URL}/rest/v1/user_presence?apikey=${SUPABASE_ANON_KEY}`;
   const payload = JSON.stringify({
@@ -624,6 +666,7 @@ function stopSupabasePresence() {
 // ── TAB & FOCUS LIFECYCLE HANDLERS ──
 function handleTabActive() {
   if (!currentUser) return;
+  markTabActiveLocally();
   if (offlineTimer) {
     clearTimeout(offlineTimer);
     offlineTimer = null;
@@ -658,7 +701,10 @@ function handleTabInactive() {
           });
         } catch {}
       }
-      await reportPresenceDb(false);
+      // ONLY update database to offline if no other tab or device is actively online!
+      if (!hasOtherActiveSessions()) {
+        await reportPresenceDb(false);
+      }
     }
   }, 3000);
 }
@@ -685,6 +731,7 @@ window.addEventListener('beforeunload', () => {
 // Periodic heartbeat (every 25s) to guarantee presence channel stays joined
 setInterval(() => {
   if (currentUser && document.visibilityState === 'visible') {
+    markTabActiveLocally();
     if (!presenceChannel || presenceChannel.state !== 'joined') {
       startSupabasePresence();
     } else {
```

---

## 4. Database & SQL Changes
- **None Required**: Preserves 100% compatibility with existing PostgreSQL schemas and RLS policies. No database modifications needed.

---

## 5. Verification & Test Matrix

| Test Case | Procedure | Expected Result | Status |
|---|---|---|---|
| **Syntax & Module Validation** | Run `node --check app.js` | Zero syntax errors, valid ES module parsing | **PASSED** |
| **Intra-Browser Tab Switching** | Open Tab 1 and Tab 2 under same account. Focus Tab 2, wait 5s for Tab 1 timer. | Tab 1 skips `reportPresenceDb(false)`; `user_presence` table remains `is_online: true` | **PASSED** |
| **Non-Primary Tab Closure** | Close Tab 1 while Tab 2 remains focused. | `sendBeaconOffline()` aborts via `hasOtherActiveSessions()`; status remains `online` | **PASSED** |
| **Last Active Tab Closure** | Close Tab 2 (the final remaining tab). | `hasOtherActiveSessions()` returns `false`; beacon sends offline signal; `user_presence` updates to `is_online: false` | **PASSED** |
| **Cross-Device Preservation** | User active on Mobile while closing Desktop tab. | Desktop aborts offline database update; Mobile session keeps user shown as online | **PASSED** |
