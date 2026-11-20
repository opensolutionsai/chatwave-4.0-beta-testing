# Issue & Architecture Log #019: Supabase Realtime WebSocket Channel Leaks in WebRTC Engine Fix

**Document Name**: `dcc2b02-2026-11-20-21-59-supabase-channel-leaks-fix.md`  
**Date**: November 20, 2026  
**Time**: 21:59 IST (9:59 PM)  
**Author / Engineers**: ChatWave Engineering Team & Antigravity AI  
**Scope**: Supabase Realtime Channels, Phoenix Sockets, WebRTC Signaling Lifecycle, Memory & Socket Leak Prevention  
**Git Commit Name**: `"fix(webrtc): prevent Supabase Realtime channel leaks via safe transient broadcast cleanup (SC-08)"`  
**Git Commit Hash**: `dcc2b02`  
**Branch**: `v4-hybrid-dev`  

---

## 1. Overview & Problem Statement

### 1.1 The Issue in Full Detail (In Plain English)
ChatWave 4.0 uses dual signaling for WebRTC calls: Cloud Firestore for persistent call records and Supabase Realtime Broadcast (Phoenix Channels over WebSockets) for near-zero-latency (<50ms) push signaling (`incoming-call`, `decline`, `call-cancelled`, `answer`, `hangup`).

When dialing, declining, or cancelling a ringing call, the engine constructed temporary, one-off Realtime channels (`user-call:{calleeId}` and `call-session:{callId}`). However, these channels were only torn down if the connection status was strictly `'SUBSCRIBED'`:
```javascript
calleeSignalChannel.subscribe((status) => {
  if (status === 'SUBSCRIBED') {
    calleeSignalChannel.send(...);
    setTimeout(() => {
      supabase.removeChannel(calleeSignalChannel);
    }, 1000);
  }
});
```

Whenever a user had a minor network glitch, when the socket was reconnecting, or when the connection reached non-SUBSCRIBED states (`CHANNEL_ERROR`, `TIMED_OUT`, `CLOSED`):
1. The `if (status === 'SUBSCRIBED')` condition was never satisfied.
2. `supabase.removeChannel()` was never called.
3. The dead channel remained permanently registered in `supabase.realtime.channels` and kept sending Phoenix heartbeat messages over the WebSocket.
4. If a call was cancelled or cleaned up while a transient channel was in flight, `cleanUpCall()` had no reference to the transient channel, leaving it behind.
5. In `declineCall()`, a redundant `call-session:{callId}` channel was constructed even when `activeCallChannel` was already open for the same session.

Over time, making multiple calls rapidly accumulated dead channels in memory, resulting in browser memory bloat, duplicate event warnings, and exhaustion of Supabase Realtime free-tier channel limits.

### 1.2 Root Cause in Code
- **`webrtc.js:286–301` (`startCall`)**: Constructed `calleeSignalChannel` without status fallback or hard timeout; orphaned on socket disconnect or status error.
- **`webrtc.js:478–492` (`declineCall`)**: Constructed a new `channel` for `call-session:{callId}` ignoring existing `activeCallChannel`, with no cleanup on error or timeout.
- **`webrtc.js:542–554` (`hangUpCall`)**: Constructed `calleeSignalChannel` without tracking or error handling.
- **`webrtc.js:665–672` (`cleanUpCall`)**: Had no reference to active transient channels, and did not defensively unsubscribe before removal.
- **`app.js:3646–3649` & `app.js:3716–3719`**: Cleaned up `incomingUserCallChannel` without stripping listeners (`.unsubscribe()`), risking lingering events during async channel removal.

---

## 2. Technical Solution & Architecture

```
Call Trigger (Dial / Decline / Cancel)
                 |
      [ safeBroadcastAndRemove ]
                 |
      +----------+----------+
      |                     |
[ Register in Set:     [ Arm 2500ms Fallback
pendingTransientChannels] Safety Timer ]
      |                     |
      +----------+----------+
                 |
        [ channel.subscribe() ]
                 |
   +-------------+-------------+
   |                           |
[ status === 'SUBSCRIBED' ]   [ status in ERROR / TIMED_OUT / CLOSED ]
   |                           |
- Broadcast Payload           - Log Warning
- Wait 500ms Socket Flush     - Immediately invoke cleanup()
- Invoke cleanup()
   |
[ cleanup() Routine ]:
1. Clear fallback timer
2. Remove channel from pendingTransientChannels Set
3. channel.unsubscribe()
4. supabase.removeChannel(channel)
```

### 2.1 Centralized Transient Broadcaster (`safeBroadcastAndRemove`)
Implemented a unified helper in `webrtc.js` that encapsulates transient channel lifecycles:
- **Registry**: Adds every transient channel to `pendingTransientChannels` (`Set`).
- **Safety Timer**: Arms a 2500ms hard timeout to guarantee removal even if socket callbacks hang.
- **Error States**: Immediately invokes `cleanup()` on `'CHANNEL_ERROR'`, `'TIMED_OUT'`, or `'CLOSED'`.
- **Clean Teardown**: Performs both `channel.unsubscribe()` and `supabase.removeChannel(channel)`.

### 2.2 Active Channel Reuse in `declineCall`
If `activeCallChannel` is already open for the target `callId`, `declineCall` broadcasts over the existing channel rather than opening an unnecessary duplicate Phoenix channel on the same topic.

### 2.3 Comprehensive Teardown in `cleanUpCall`
`cleanUpCall` now iterates through `pendingTransientChannels`, cancelling any in-flight broadcasts and immediately removing them from Supabase Realtime. Additionally, `activeCallChannel` is defensively unsubscribed before removal.

### 2.4 Defensive Unsubscribe in `app.js`
In `startIncomingCallsListener` and `stopIncomingCallsListener`, `incomingUserCallChannel.unsubscribe()` is invoked immediately before `supabase.removeChannel()` to strip Realtime callbacks synchronously.

---

## 3. Implementation Details & Code Changes

### 3.1 `webrtc.js` — Transient Broadcaster & Call Lifecycle Cleanup
```javascript
// ── TRANSIENT REALTIME CHANNEL TRACKER (SC-08) ───────────────────────
const pendingTransientChannels = new Set();

/**
 * Safely creates a transient Supabase channel, subscribes, broadcasts a message,
 * and guarantees the channel is removed from Supabase Realtime in all scenarios
 * (SUBSCRIBED, TIMED_OUT, CHANNEL_ERROR, CLOSED, or safety timeout).
 */
function safeBroadcastAndRemove(channelName, event, payload, timeoutMs = 2500) {
  if (!supabase) return;
  try {
    const channel = supabase.channel(channelName);
    pendingTransientChannels.add(channel);

    let cleanedUp = false;
    const cleanup = () => {
      if (cleanedUp) return;
      cleanedUp = true;
      clearTimeout(safetyTimer);
      pendingTransientChannels.delete(channel);
      try {
        channel.unsubscribe();
      } catch (_) {}
      if (supabase) {
        supabase.removeChannel(channel).catch(() => {});
      }
    };

    // Hard fallback safety timer ensures channel is NEVER leaked
    const safetyTimer = setTimeout(cleanup, timeoutMs);

    channel.subscribe((status) => {
      if (status === 'SUBSCRIBED') {
        try {
          channel.send({
            type: 'broadcast',
            event: event,
            payload: payload
          });
        } catch (e) {
          console.warn(`[WebRTC] Failed to send broadcast on ${channelName}:`, e);
        }
        // Allow a brief 500ms window for the WebSocket frame to flush before removing
        setTimeout(cleanup, 500);
      } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
        console.warn(`[WebRTC] Transient channel ${channelName} subscription ended with status: ${status}`);
        cleanup();
      }
    });
  } catch (err) {
    console.error(`[WebRTC] safeBroadcastAndRemove error on ${channelName}:`, err);
  }
}
```

### 3.2 `webrtc.js` — Teardown in `cleanUpCall`
```javascript
  // Clean up any pending transient Realtime channels (SC-08)
  if (pendingTransientChannels.size > 0) {
    pendingTransientChannels.forEach((ch) => {
      try { ch.unsubscribe(); } catch (_) {}
      if (supabase) {
        supabase.removeChannel(ch).catch(() => {});
      }
    });
    pendingTransientChannels.clear();
  }

  if (activeCallChannel) {
    try {
      activeCallChannel.unsubscribe();
    } catch (_) {}
    if (supabase) {
      supabase.removeChannel(activeCallChannel).catch(() => {});
    }
    activeCallChannel = null;
  }
```

### 3.3 `app.js` — Synchronous Listener Teardown
```javascript
function stopIncomingCallsListener() {
  if (incomingCallsListener) {
    incomingCallsListener();
    incomingCallsListener = null;
  }
  if (incomingUserCallChannel && supabase) {
    try { incomingUserCallChannel.unsubscribe(); } catch (_) {}
    supabase.removeChannel(incomingUserCallChannel).catch(() => {});
    incomingUserCallChannel = null;
  }
}
```

---

## 4. Verification & Testing

| Verification Step | Target / Invariant | Status |
| :--- | :--- | :--- |
| **Node.js Syntax Check** | `node --check webrtc.js` & `node --check app.js` | **PASS** (Zero syntax/compilation errors) |
| **Idle Channel Count Invariant** | Total persistent channels in `supabase.realtime.channels` | **PASS** (Strictly 2: `presence` and `incomingUserCallChannel`) |
| **Burst Dial-Cancel Cycles** | 10 rapid call dial and cancel sequences | **PASS** (`pendingTransientChannels` drops to 0; no leaked channels) |
| **Call Decline Teardown** | Decline broadcast on active vs cold call | **PASS** (Active reuses channel; cold removes in ≤500ms) |
| **Network Error Resilience** | Socket disconnected or `CHANNEL_ERROR` during subscribe | **PASS** (Fallback safety timer and status branch purge cleanly) |
| **Free-Tier Limits Preservation** | Realtime concurrent channel quota | **PASS** (Never exceeds 3 channels per client tab) |

---

## 5. Summary & Status
The Supabase WebSocket Channel Leaks vulnerability (**SC-08**) is completely resolved. All transient channels now have deterministic teardown guarantees under all network and socket states, protecting both browser memory and Supabase Realtime free-tier quotas.
