# Issue & Architecture Log #022: Screen Share Media Tracks Not Stopped on End Fix

**Document Name**: `e29c9b4-2026-11-28-10-17-screen-share-track-cleanup-fix.md`  
**Date**: November 28, 2026  
**Time**: 10:17 IST (10:17 AM)  
**Author / Engineers**: ChatWave Engineering Team & Antigravity AI  
**Scope**: WebRTC Screen Sharing (`getDisplayMedia`), `RTCRtpSender` / Transceiver Lifecycle, Mid-Picker Cancellation Guard, Call Room UI Sync  
**Git Commit Name**: `"fix(webrtc): stop screen share tracks on toggle off and call cleanup (SC-11)"`  
**Git Commit Hash**: `e29c9b4`  
**Branch**: `v4-hybrid-dev`  

---

## 1. Overview & Problem Statement

### 1.1 The Issue in Full Detail (In Plain English)
When a user clicked **Share Screen** during a video call in ChatWave 4.0:
1. `webrtc.js:toggleScreenShare(true)` called `navigator.mediaDevices.getDisplayMedia({ video: true })`, replaced the outgoing video track on the `RTCPeerConnection` sender, and returned `screenStream` without saving any module-level reference.
2. When the user clicked **Share Screen** again to stop sharing (`toggleScreenShare(false)`), `webrtc.js` reverted the WebRTC sender back to the camera track, **but never called `track.stop()` on the `getDisplayMedia` stream tracks**. As a result, the browser's "Sharing your screen" bar and OS taskbar screen-recording indicator remained permanently active in the background.
3. If either participant hung up or disconnected (`cleanUpCall()`) while screen sharing was active, `cleanUpCall()` stopped camera/mic tracks (`localStream`) **but left the active screen-capture stream untouched**, keeping OS screen capture running after the Call Room closed.
4. Additionally, if the call ended while the browser's screen-picker dialog was open, `getDisplayMedia()` resolved against a `null` `peerConnection`, throwing a `TypeError` and leaking the newly captured tracks.
5. Finally, `#btn-share-screen` stayed visible during voice-only calls (which lack a video SDP transceiver), `app.js` ignored null return values from `toggleScreenShare(true)` and lacked double-click protection, and cameraless callees (SC-09 fallback) negotiated `"recvonly"` video transceivers with `sender.track === null`.

### 1.2 Root Cause in Code
- **`webrtc.js:876–913` (`toggleScreenShare`)**: No module-level `screenStream` tracking; no `track.stop()` in `toggleScreenShare(false)`; checked only `senders.find(s => s.track && s.track.kind === 'video')`; no post-picker identity check or browser support check.
- **`webrtc.js:918–937` (`cleanUpCall`) & `webrtc.js:796` (`hangUpCall`)**: Only stopped `localStream` tracks without stopping screen-capture tracks.
- **`app.js:3923–3942` (`configureCallRoomUI`) & `app.js:4079–4097` (`window.toggleCallScreen`)**: Left `#btn-share-screen` visible on `"voice"` calls and failed to check return values, re-entrancy, or call-session identity across async picker prompts.

---

## 2. Technical Solution & Architecture

```
                   [ User Clicks Share Screen ]
                                |
          (isScreenSharePending || !findVideoSender?)
                     +----------+----------+
                     | No                  | Yes -> Return cleanly
                     v
       [ Check getDisplayMedia support ]
       [ getDisplayMedia({ video: true }) ] (Picker Open)
                     |
           (Call ended / switched while open?)
             +-------+-------+
             | Yes           | No
             v               v
   stopStreamTracks()   Store module-scoped screenStream
   & return null        await sender.replaceTrack(videoTrack)
                        Attach videoTrack.onended
                                |
         +----------------------+----------------------+
         |                      |                      |
 [ UI Stop Button ]   [ Browser "Stop Sharing" ]  [ Hangup / Remote End /
   (enable=false)       (videoTrack.onended)        Disconnect (SC-10) ]
         |                      |                      |
   if (signalingState    if (screenStream ===          v
       !== "closed")         capturedStream)    stopScreenShareTracks()
   replaceTrack(cam||null)      |               in hangUpCall() & cleanUpCall()
   catch -> warn only           |                      |
   finally -> stopScreenShareTracks()                  |
         |                      |                      |
         +----------------------+----------------------+
                                |
                                v
           track.onended = null -> track.stop() on ALL tracks
           screenStream = null -> OS Recording Indicator Off
```

### 2.1 Centralized `screenStream` Lifecycle in `webrtc.js`
- Added module-scoped `let screenStream = null;` alongside `localStream`.
- Added shared `stopStreamTracks(stream)` and `stopScreenShareTracks()`, which clear `track.onended = null` and call `track.stop()` on every track before resetting `screenStream = null`.
- Invoked `stopScreenShareTracks()` in:
  - `toggleScreenShare(false)` (`finally` block)
  - `toggleScreenShare(true)` error handler and prior to starting a replacement capture
  - `hangUpCall()` (right at entry for immediate synchronous hardware stop)
  - `cleanUpCall()` (alongside stopping `localStream` tracks)

### 2.2 Defensive Browser, Transceiver & Teardown Safeguards
- **Browser API Guard**: Checks `if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== "function")` before calling `getDisplayMedia()`, throwing `"Screen sharing is not supported on this browser/device"`.
- **Teardown-Safe Revert**: Inside `if (!enable)`, verifies `peerConnection && peerConnection.signalingState !== "closed"` before calling `await sender.replaceTrack(videoTrack || null)`, and catches/logs any `replaceTrack` errors instead of throwing so teardown never produces spurious UI error toasts.
- **Mid-Picker Cancellation Guard**: Captures `pcAtStart` and `callIdAtStart` before `await getDisplayMedia(...)`; if the call ended or changed while the picker was open, immediately stops all tracks on the resolved stream and returns `null`.
- **Transceiver & SC-09 Audio Fallback Parity**: Added `findVideoSender(pc)` (falling back to `pc.getTransceivers()` matching `t.receiver?.track?.kind === 'video'`) and upgraded `acceptCall()` to switch cameraless video transceivers from `"recvonly"` to `"sendrecv"` when `media.fallbackAudioOnly` is active.

### 2.3 UI & Voice-Call Synchronization in `app.js`
- Added `isScreenSharePending` double-click guard and `screenShareAttemptSeq` / `activeCallSessionId` session matching in `window.toggleCallScreen()`.
- Hid `#btn-share-screen` during `"voice"` calls inside `configureCallRoomUI()` alongside `#btn-toggle-video`.
- Suppressed user-dismissal picker noise (`NotAllowedError` / `AbortError`) while showing descriptive error toasts for genuine failures (e.g., unsupported browser).

---

## 3. Implementation Details & Code Changes

### 3.1 `webrtc.js`
- Declared `let screenStream = null;`.
- Added `stopStreamTracks()`, `stopScreenShareTracks()`, and `findVideoSender()`.
- Updated `acceptCall()` to negotiate `"sendrecv"` on video transceivers during SC-09 audio-only fallback.
- Updated `hangUpCall()` and `cleanUpCall()` to invoke `stopScreenShareTracks()`.
- Replaced `toggleScreenShare()` with guarded start/stop flow, mid-picker cancellation handling, non-throwing teardown revert, and `getDisplayMedia` availability check.

### 3.2 `app.js`
- Added `isScreenSharePending` and `screenShareAttemptSeq` trackers and reset them in `endActiveCallUI()`.
- Updated `configureCallRoomUI()` to toggle `#btn-share-screen` visibility based on `callType === "voice"`.
- Hardened `window.toggleCallScreen()` to check the returned stream, validate call session identity, prevent concurrent picker prompts, and reset button/UI state cleanly.

---

## 4. Verification & Testing

| Verification Step | Target / Invariant | Status |
| :--- | :--- | :--- |
| **Node.js Syntax Check** | `node --check webrtc.js` and `node --check app.js` | **PASS** (Zero syntax errors) |
| **Manual Toggle Off** | `toggleScreenShare(false)` reverts sender and calls `track.stop()` | **PASS** |
| **Native Browser Stop Banner** | `videoTrack.onended` reverts track, stops stream, updates UI | **PASS** |
| **Call Hangup / Cleanup** | `hangUpCall()` & `cleanUpCall()` stop `screenStream` tracks immediately | **PASS** |
| **Mid-Picker Hangup Race** | Call ends while `getDisplayMedia()` picker is open | **PASS** (Captured tracks stopped, no `null` dereference) |
| **Voice Call UI** | `#btn-share-screen` hidden in voice calls; sender check prevents orphaned capture | **PASS** |

---

## 5. Summary & Status
Issue **SC-11** (the final item in the 18-bug presence and WebRTC audit registry) is resolved on branch `v4-hybrid-dev`. Screen-share media tracks are guaranteed to stop cleanly across every toggle, native stop, hangup, and failure path.
