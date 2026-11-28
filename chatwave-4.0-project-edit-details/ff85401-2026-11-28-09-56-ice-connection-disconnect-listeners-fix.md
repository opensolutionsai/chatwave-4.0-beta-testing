# Issue & Architecture Log #021: Missing ICE / Peer Connection Disconnect Listeners Fix

**Document Name**: `ff85401-2026-11-28-09-56-ice-connection-disconnect-listeners-fix.md`  
**Date**: November 28, 2026  
**Time**: 09:56 IST (9:56 AM)  
**Author / Engineers**: ChatWave Engineering Team & Antigravity AI  
**Scope**: WebRTC Transport Lifecycle, ICE Connection Monitoring, Reconnection Grace Periods, Offline-Safe Teardown  
**Git Commit Name**: `"fix(webrtc): add ICE and peer connection disconnect listeners with recovery grace period (SC-10)"`  
**Git Commit Hash**: `ff85401`  
**Branch**: `v4-hybrid-dev`  

---

## 1. Overview & Problem Statement

### 1.1 The Issue in Full Detail (In Plain English)
During an active voice or video call in ChatWave 4.0, media packets flow peer-to-peer over WebRTC using SRTP/DTLS and ICE candidate pairs. Prior to this fix, `RTCPeerConnection` was instantiated in `webrtc.js:setupPeerConnection()` without attaching `onconnectionstatechange` or `oniceconnectionstatechange` event handlers.

If either participant experienced a network drop (e.g. Wi-Fi router rebooted, network cable was pulled, tunnel dropped, or computer lid closed) or if NAT/firewall traversal failed:
1. The remote video feed froze indefinitely on the last decoded frame.
2. The Call Room timer kept ticking without interruption.
3. The signaling channels (Supabase / Firestore) could not receive a graceful hangup notification because the disconnected party was offline.
4. Both participants remained permanently trapped in the Call Room view until they manually realized the other party was gone and clicked "End Call".
5. If ICE connection negotiation failed after SDP offer/answer exchange, users were stranded on a blank connecting screen indefinitely.

### 1.2 Root Cause in Code
- **`webrtc.js:187–208` (`setupPeerConnection`)**: Configured only `addTrack` and `ontrack`. No handlers existed for `onconnectionstatechange` or `oniceconnectionstatechange`.
- **`webrtc.js:780–838` (`cleanUpCall`)**: Failed to strip peer connection event listeners prior to calling `peerConnection.close()`.
- **`app.js:4144–4155` (`registerCallbacks.onCallEnded`)**: Lacked dedicated UI toast handlers for `"disconnected"` and `"failed"` reasons, falling back to a generic and misleading `"Call ended"` ok toast.

---

## 2. Technical Solution & Architecture

```
                 [ RTCPeerConnection State Change ]
                                 |
                         (isCallStarting?) ---> [ Return early ]
                                 |
              +------------------+------------------+
              |                                     |
       [ "connected" ]                     [ "disconnected" ]
              |                                     |
    - Verify both connectionState      - Arm 5s Grace Period Timer
      and iceConnectionState healthy   - If recovered in <5s -> Cancel Timer
    - If healthy: cancel timer         - If expired in >5s   -> Trigger Teardown
                                                    |
                                           [ "failed" ]
                                                    |
                                 [ handleConnectionTermination ]
                                 1. Detach callDocListener (prevents double UI)
                                 2. Best-effort Supabase hangup (300ms flush)
                                 3. Fire-and-forget Firestore updateDoc (no await)
                                 4. cleanUpCall() (sync)
                                 5. uiCallbacks.onCallEnded(reason) (sync)
                                 6. Toast: Network issue / Connection failed
```

### 2.1 5-Second Reconnection Grace Period for Transient Interruption
In WebRTC networks, the `"disconnected"` state can be temporary (e.g. packet loss or Wi-Fi handoffs). Immediately hanging up on the first `"disconnected"` event would break calls during transient hiccups.
- On `"disconnected"`, `handleConnectionDisconnectPending()` arms a 5000ms safety timer.
- If network recovers within 5 seconds, `handleConnectionRecovery()` validates that **both** `connectionState` and `iceConnectionState` are in healthy states (`connected` / `completed`) before clearing the timer.
- If the timer expires and the connection remains disconnected or failed, teardown is triggered.

### 2.2 Offline-Safe Fire-and-Forget Teardown
Because `app.js` initializes Firestore with `persistentLocalCache()`, awaiting `updateDoc(callRef, { status: "ended" })` while offline causes the Promise to hang indefinitely until connectivity returns. Furthermore, updating Firestore while `callDocListener` is attached causes local latency compensation to trigger `onCallEnded("ended")` (showing a misleading green toast) followed by a delayed duplicate `onCallEnded("disconnected")`.

To guarantee instant, reliable teardown:
1. **Detach Snapshot Listener**: `callDocListener()` is unsubscribed immediately before any Firestore update.
2. **Best-Effort Realtime Broadcast**: `activeCallChannel` is detached and broadcasts `{ type: 'hangup' }` over Supabase, with channel removal scheduled 300ms later to permit the WebSocket frame to flush without blocking.
3. **Fire-and-Forget Firestore Write**: `updateDoc(..., { status: "ended" }).catch(...)` runs in the background without `await`.
4. **Immediate Synchronous Teardown**: `cleanUpCall()` and `uiCallbacks.onCallEnded(reason)` run synchronously, restoring the UI immediately and displaying the exact error toast.

### 2.3 Handlers Detachment Before Close
In `cleanUpCall()`, `peerConnection.onconnectionstatechange = null;`, `peerConnection.oniceconnectionstatechange = null;`, and other listeners are explicitly nullified before calling `peerConnection.close()`. This eliminates spurious `"closed"` or `"failed"` events from firing during intentional hangups.

---

## 3. Implementation Details & Code Changes

### 3.1 `webrtc.js`
- Added state trackers: `iceDisconnectTimer = null;` and `isTearingDownConnection = false;`.
- Implemented `clearDisconnectTimer()`, `handleConnectionRecovery()`, `handleConnectionDisconnectPending()`, `handleConnectionTermination()`, `handleConnectionStateChange()`, and `handleIceConnectionStateChange()`.
- Attached listeners in `setupPeerConnection()`:
  - `peerConnection.onconnectionstatechange`
  - `peerConnection.oniceconnectionstatechange`
  - `peerConnection.onicecandidateerror` (diagnostic logging)
- In `cleanUpCall()`: cancelled disconnect timer, reset teardown flag, and stripped listeners before `.close()`.

### 3.2 `app.js`
In `registerCallbacks.onCallEnded`:
- Added specific handling for `reason === "disconnected"`: `toast("Call disconnected due to network issues", "err")`.
- Added specific handling for `reason === "failed"`: `toast("Call connection failed", "err")`.

---

## 4. Verification & Testing

| Verification Step | Target / Invariant | Status |
| :--- | :--- | :--- |
| **Node.js Syntax Check** | `node --check webrtc.js` and `node --check app.js` | **PASS** (Zero syntax errors) |
| **Normal Call Teardown** | User clicks End Call; no false disconnect/failed toast | **PASS** (Handlers stripped prior to `.close()`) |
| **Transient Drop Recovery** | Brief network blip (<5s) triggers `"disconnected"` and recovers | **PASS** (Timer armed, dual-state check validates recovery, timer cleared) |
| **Terminal Disconnection** | Network drops >5s; clean teardown without UI hang | **PASS** (Synchronous teardown, UI restored, error toast displayed) |
| **Fatal ICE/DTLS Failure** | Connection state transitions to `"failed"` | **PASS** (Immediate teardown, no 5s wait, proper toast shown) |
| **No Double UI / Toast** | Disconnect teardown executes `onCallEnded` | **PASS** (Exactly one call with exact error toast; no green `"Call ended"` collision) |

---

## 5. Summary & Status
Issue **SC-10** is completely resolved on branch `v4-hybrid-dev`. Active calls now automatically detect network drops and ICE failures peer-to-peer, tolerate transient network interruptions via a 5-second grace period, and tear down gracefully without offline SDK hangs or duplicate UI toasts.
