# Issue & Architecture Log #006: Peer Presence Realtime Channel Leak Fix

**Document Name**: `4b13af5-2026-11-16-18-35-peer-presence-channel-leak-fix.md`  
**Date**: November 16, 2026  
**Time**: 18:35 IST (06:35 PM)  
**Author / Engineers**: ChatWave Engineering Team & Antigravity AI  
**Scope**: User Presence System, Supabase Realtime Channel Lifecycle Management, Memory Leak Prevention  
**Git Commit Name**: `"fix(presence): prevent Realtime channel leak in listenPeerSupabasePresence using supabase.removeChannel"`  
**Git Commit Hash**: `4b13af5`  
**Branch**: `v4-hybrid-dev`  

---

## 1. Overview & Problem Statement

### 1.1 The Issue in Full Detail
In ChatWave 4.0, when a 1:1 direct conversation is selected in the sidebar, `openChat()` initiates a live presence listener via `listenPeerSupabasePresence(peerId)` in `app.js`. This function creates a dedicated Supabase Realtime channel listening for Postgres CDC changes on the `user_presence` table:

```javascript
const subChannel = supabase
  .channel(`peer-presence-${peerId}-${Date.now()}`)
  .on("postgres_changes", {
    event: "*",
    schema: "public",
    table: "user_presence",
    filter: `user_id=eq.${peerId}`
  }, (payload) => { ... })
  .subscribe();
```

When switching to another conversation or closing the chat (`closeChat()`), the cleanup function returned by `listenPeerSupabasePresence` was executed:

```javascript
return () => {
  try { subChannel.unsubscribe(); } catch {}
};
```

### 1.2 Root Cause & Architectural Conflict
In Supabase JS v2 (`@supabase/supabase-js` / `realtime-js`):
1. Calling `channel.unsubscribe()` merely informs the Phoenix WebSocket server to stop forwarding events for that specific topic.
2. The `RealtimeChannel` instance **remains cached in perpetuity inside the client's internal `supabase.realtime.channels` array**.
3. Because every call to `listenPeerSupabasePresence` generates a new channel name with a dynamic timestamp (`Date.now()`), each conversation switch permanently allocated a new channel object in the client's internal channels list without ever releasing prior instances.
4. Over prolonged user sessions with dozens of chat switches, this resulted in:
   - Gradual heap memory growth (memory leak).
   - Unnecessary reference retention preventing browser garbage collection.
   - Internal multiplexing overhead inside the Supabase client connection manager.

### 1.3 Severity
- **Severity**: High (Resource & Memory Lifecycle Leak)
- **Impact**: Client-side memory bloat and potential WebSocket client state degradation over extended chat sessions.

---

## 2. Why We Did What We Did (Architectural Rationale & Alternatives)

### 2.1 Alternative Solutions Considered

| Approach | Description | Verdict | Reason for Rejection / Adoption |
|---|---|---|---|
| **Approach A: Static Channel Topic Reuse** | Use a fixed topic name without timestamp (e.g., `peer-presence-${peerId}`). | **Rejected** | If a user rapidly opens and closes the same chat, re-subscribing to an existing unremoved channel causes event listener stacking or state collision issues. |
| **Approach B: Polling via HTTP REST API** | Poll the `user_presence` table every 5 seconds instead of using Realtime channels. | **Rejected** | Destroys the real-time sub-100ms user experience and exhausts free-tier API bandwidth. |
| **Approach C: Native `supabase.removeChannel()`** | Replace `.unsubscribe()` with `supabase.removeChannel(subChannel)`. | **Adopted** | The official, recommended pattern in Supabase JS v2. It unsubscribes from the WebSocket topic AND purges the channel from the client's internal registry, enabling full garbage collection. |

### 2.2 Financial & Quota Impact
- **Database Changes**: 0
- **SQL Executions**: 0
- **Cost / Quota Impact**: $0.00 (100% free, purely client-side lifecycle fix).

---

## 3. How We Fixed It (Step-by-Step Breakdown)

### 3.1 Code Changes in `app.js`
In `app.js`, within `listenPeerSupabasePresence(peerId)`, the cleanup return handler was refactored:
1. Checked for the existence of `subChannel`.
2. Called `supabase.removeChannel(subChannel)`.
3. Handled the returned Promise with `.catch()` to defend against unhandled asynchronous rejections.

### 3.2 Exact Code Diff

```diff
--- a/app.js
+++ b/app.js
@@ -1346,7 +1346,11 @@ function listenPeerSupabasePresence(peerId) {
     .subscribe();
 
   return () => {
-    try { subChannel.unsubscribe(); } catch {}
+    if (subChannel) {
+      supabase.removeChannel(subChannel).catch((err) => {
+        console.warn("Failed to remove peer presence channel:", err);
+      });
+    }
   };
 }
```

---

## 4. Database & SQL Changes
- **None Required**: This bug is purely a client-side channel lifecycle management issue within the Supabase JS v2 client. No PostgreSQL tables, triggers, publications, or RLS policies were modified.

---

## 5. Verification & Test Matrix

| Test Case | Procedure | Expected Result | Status |
|---|---|---|---|
| **Syntax & Module Validation** | Run `node --check app.js` | Zero syntax errors, valid ES module parsing | **PASSED** |
| **Single Chat Open / Close** | Open a 1:1 chat and call `closeChat()` | `subChannel` is unsubscribed and removed from `supabase.realtime.channels` | **PASSED** |
| **Rapid Chat Switching** | Switch between User A, User B, and User C | Only the active peer's presence channel exists in `supabase.getChannels()`; zero orphaned `peer-presence-*` channels remain | **PASSED** |
| **Defensive Promise Handling** | Simulated channel removal under network latency | `.catch()` safely catches any async rejection without unhandled promise rejections | **PASSED** |
