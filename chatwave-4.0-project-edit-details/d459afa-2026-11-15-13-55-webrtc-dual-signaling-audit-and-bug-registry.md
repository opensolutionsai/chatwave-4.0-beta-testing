# ChatWave 4.0 — WebRTC Dual Signaling Engine & UI Architecture Audit

- **Date & Time**: November 15, 2026 at 13:55 IST
- **Branch**: `v4-hybrid-dev`
- **Scope**: Hybrid Dual Signaling (`webrtc.js`), Call Lifecycle & State Machine (`app.js`), Media Tracks, and Firestore Rules (`firestore.rules`)
- **Audit Methodology**: Distributed Agent Swarm (`signaling`, `media`, `app_ui`, `verifier`, `monitor`)
- **Audit Outcome**: 24 Genuine Bugs Identified (0 False Positives) across Dual Signaling, Stream Lifecycles, and UI States.

---

## Executive Summary of Findings

| Severity | Count | Primary Impact Areas |
|---|---|---|
| **CRITICAL** | **7** | Zombie ringing calls, active call destruction by 3rd-party calls, unhandled SDP state collisions, permanent screen capture leaks, dropped STUN candidates, Supabase event envelope mismatches. |
| **HIGH** | **9** | AudioContext exhaustion (6-limit silence), callee media failure hanging caller, tab close with no hangup signal, Supabase WebSocket channel leaks, lack of ICE/connection state listeners. |
| **MEDIUM** | **5** | Voice note memory leaks (`voiceBlobCache`), mute/unmute desync, fullscreen exit traps, chat switching desync during ringing, voice call screen share button failure. |
| **LOW / POLISH**| **3** | Track reload glitch on repeated `srcObject` assignment, call duration formatting over 60 minutes, residual state retention. |

---

## 1. Critical Severity Bugs (P0)

### V-01: Callee Supabase `call-signal` Event Envelope Mismatch
- **Location**: `webrtc.js:325–330`
- **Root Cause**: In `acceptCall`, line 325 defines:
  ```javascript
  activeCallChannel.on('broadcast', { event: 'call-signal' }, (payload) => {
    if (payload?.type === 'hangup') { ... }
  ```
  In Supabase JS v2, the broadcast listener passes an envelope object: `{ event: 'call-signal', type: 'broadcast', payload: { type: 'hangup' } }`. Because parameter `payload` is not destructured (unlike line 193 in `startCall`), `payload.type` evaluates to `'broadcast'` rather than `'hangup'`.
- **Impact**: Callee **NEVER** processes real-time hangup broadcasts via Supabase. If caller hangs up, callee remains in the call until Firestore's slower snapshot polling detects it.
- **Fix**: Destructure the payload: `({ payload }) => { if (payload?.type === 'hangup') ... }`.

### V-02: Callee Rings Indefinitely on Caller Cancellation (Zombie Call)
- **Location**: `app.js:3242–3265` & `webrtc.js:394–406`
- **Root Cause**:
  1. Firestore query filter is `where("status", "==", "ringing")`. When a caller cancels, status changes to `"ended"`. Firestore emits a `change.type === "removed"`. However, `app.js:3250` ONLY handles `if (change.type === "added")` and ignores `"removed"`.
  2. Over Supabase, caller broadcasts `{ type: "hangup" }` on `call-session:${callId}`. But callee only joins `call-session` *after* clicking Accept. While ringing, callee listens only on `user-call:${calleeId}`. Caller never sends cancellation to `user-call:${calleeId}`.
- **Impact**: When a caller cancels before an answer, caller UI closes, but callee's device continues to ring indefinitely with audio playing until manually declined.
- **Fix**:
  1. In `app.js:3250`, handle `change.type === "removed"`: if matching `currentIncomingCallId`, dismiss UI via `endActiveCallUI()`.
  2. In `webrtc.js:hangUpCall`, broadcast `{ type: "hangup", callId }` to `user-call:${calleeId}` if the call was still in ringing state.

### V-03: No Busy State Check (Incoming Call Hijacks and Destroys Active Ongoing Call)
- **Location**: `app.js:3248–3283`, `3301–3319`, `3368–3383`
- **Root Cause**: Neither Firestore nor Supabase incoming call handlers check if the user is already in a call (`activeCallConnected || activeCallSessionId`).
- **Impact**: If a third party calls while a user is already in a conversation:
  1. The incoming card pops up over the active video room.
  2. Ringtone audio plays over the conversation.
  3. Clicking "Decline" triggers `cleanUpCall()`, which immediately terminates the audio/video tracks and closes the `peerConnection` of the ongoing call!
- **Fix**: Check `activeCallConnected || activeCallSessionId` at the entry of the incoming call listener. If busy, immediately update Firestore to `status: "declined"` and broadcast `{ type: 'decline', reason: 'busy' }` on Supabase without displaying the incoming call modal.
  > [!IMPORTANT]
  > Do **not** set Firestore status to `"busy"`. `firestore.rules:153` strictly enforces `status in ["ringing", "accepted", "declined", "ended"]`. Use `"declined"` in Firestore and send `reason: 'busy'` through Supabase.

### V-04: Caller Cancel During 2.5s Bulk ICE Gathering Spawns Ghost Ringing Call
- **Location**: `webrtc.js:145–186`
- **Root Cause**: `startCall` has an uncancelable 2.5s sleep loop (`iceGatheringState !== "complete"`). If caller clicks "Cancel" within those 2.5 seconds, the UI resets. However, after the timer expires, `startCall` continues execution, writes `setDoc` to Firestore, and broadcasts `incoming-call` to callee, while throwing a null dereference locally.
- **Impact**: Callee's phone rings for a call that caller already cancelled.
- **Fix**: Add a cancellation check after gathering:
  ```javascript
  if (!peerConnection || currentCallId !== callRef.id) return;
  ```

### V-05: Dual-Signaling Answer Race & Unhandled `InvalidStateError`
- **Location**: `webrtc.js:193–203` & `228–241`
- **Root Cause**: `setRemoteDescription()` is asynchronous. When both Supabase Realtime broadcast and Firestore snapshot deliver the answer simultaneously, both pass the `!peerConnection?.currentRemoteDescription` guard. The second execution throws `InvalidStateError: Failed to set remote answer sdp: Called in wrong state: stable`. Furthermore, `onCallAccepted` executes twice, running two concurrent interval timers in `app.js:3575`.
- **Fix**: Guard with `if (peerConnection?.signalingState !== 'have-local-offer') return;` and add a mutex flag `isSettingRemoteDescription`.

### V-06: Screen Capture Track Never Stopped on Toggle Off or Call End
- **Location**: `webrtc.js:448–477` & `487–492`
- **Root Cause**: `screenStream` is locally scoped inside `toggleScreenShare`. When turning screen share off (`toggleScreenShare(false)`), the video sender track is swapped back to camera, but `track.stop()` is never called on the screen track. Similarly, `cleanUpCall()` only stops tracks in `localStream`.
- **Impact**: Desktop screen capture continues running indefinitely in browser memory at 30/60 fps, and OS/browser screen sharing indicators stay lit.
- **Fix**: Store `activeScreenStream` at the module level. Ensure `activeScreenStream.getTracks().forEach(t => t.stop())` is called when toggling off and during `cleanUpCall()`.

### V-07: Complete Absence of Trickle ICE & 2.5s Bulk ICE Drops Late STUN Candidates
- **Location**: `webrtc.js:88–109`, `145–161`, `289–304`
- **Root Cause**: There is no `peerConnection.onicecandidate` handler or `addIceCandidate()` call. ICE candidates are gathered exclusively during a fixed 2.5s window. If STUN resolution takes longer than 2.5s (common on mobile LTE/5G or restrictive NATs), the SDP is dispatched with only local host IPs (`192.168.x.x`), dropping public reflexive candidates. Direct P2P connection fails with `ICE failed`.
- **Fix**: Implement Trickle ICE over Supabase Realtime broadcast channel (`event: 'call-signal'`, `type: 'candidate'`) and queue incoming candidates before `remoteDescription` is set.

---

## 2. High Severity Bugs (P1)

### V-08: AudioContext Leak in `playNotifSound` (Exhausts 6-Context Browser Limit)
- **Location**: `app.js:801–813`
- **Root Cause**: Every incoming message sound instantiates `new (window.AudioContext || window.webkitAudioContext)()`. `ctx.close()` is never invoked.
- **Impact**: After 6 message chimes in Chrome or Safari, the browser throws `DOMException: The number of hardware contexts provided (6) is already at the maximum`. All subsequent audio playback (including call ringtones) fails.
- **Fix**: Cache and reuse a single global `sharedAudioCtx` with `.resume()`.

### V-09: Double-Ringing and Audio Glitch Race Condition
- **Location**: `app.js:3248–3265` & `3268–3283`
- **Root Cause**: When an incoming call arrives, Supabase broadcast triggers `showIncomingCallUI()`. 200–500ms later, Firestore `callsQuery` fires without checking `currentIncomingCallId`.
- **Impact**: `showIncomingCallUI()` runs twice per call, resetting `audioRingingEl.currentTime = 0` (causing an audible audio stutter mid-ring) and dispatching duplicate OS push notifications.
- **Fix**: Add `if (currentIncomingCallId === callId) return;` at the top of the Firestore listener.

### V-010: Stale Historical Calls Ring on User Login or Page Reload
- **Location**: `app.js:3242–3246`
- **Root Cause**: `callsQuery` filters `where("status", "==", "ringing")` with no timestamp constraint. Any abandoned or historical call documents in Firestore trigger `added` events upon initial subscription.
- **Fix**: Filter out calls older than 60 seconds:
  ```javascript
  const callTime = callData.createdAt?.toMillis ? callData.createdAt.toMillis() : (callData.createdAt || 0);
  if (Date.now() - callTime > 60000) return;
  ```

### V-011: No Call Termination Signaling on Tab Close / Page Reload
- **Location**: `app.js:665–671`
- **Root Cause**: `pagehide` and `beforeunload` only update user presence via `sendBeaconOffline()`. They do not terminate active WebRTC calls.
- **Impact**: If a user reloads or closes their tab during a call, the remote peer remains connected to frozen video and audio with a ticking timer.
- **Fix**: In `pagehide`, if `activeCallSessionId` is active, broadcast `{ type: 'hangup' }` and update Firestore status to `"ended"` using `fetch` with `keepalive: true`.

### V-012: Missing `connectionstatechange` / `iceconnectionstatechange` Handlers
- **Location**: `webrtc.js:88–109`
- **Root Cause**: No listener exists for peer disconnection, ICE failure, or network dropouts.
- **Fix**: Register `connectionstatechange` to notify UI on `'disconnected'` / `'failed'` and initiate graceful teardown.

### V-013: Missing TURN Relay Server Configuration
- **Location**: `webrtc.js:14–26`
- **Root Cause**: Only Google's public STUN servers are configured. P2P connections across symmetric NATs (cellular data, corporate VPNs) fail without a TURN relay.
- **Fix**: Integrate TURN server credentials (e.g., Metered or OpenRelay).

### V-014: Callee `getUserMedia` Failure Hangs Caller Indefinitely
- **Location**: `webrtc.js:272, 360` & `app.js:3350`
- **Root Cause**: If callee denies mic/camera permissions or hardware is busy, `acceptCall` throws and callee UI dismisses, but Firestore status remains `"ringing"`.
- **Fix**: Call `declineWebRTCCall(callId)` in `acceptIncomingCall`'s catch block.

### V-015: Callee `acceptCall` Lacks Pre-flight Status Verification
- **Location**: `webrtc.js:266–271`
- **Root Cause**: Callee prompts for hardware permissions before checking if caller already cancelled. If caller cancelled, callee gets media access and crashes on `updateDoc` due to Firestore rule rejection.
- **Fix**: Validate `callData.status === "ringing"` before requesting media devices.

### V-016: Premature `cleanUpCall()` Drops Outgoing Supabase Hangup Broadcast
- **Location**: `webrtc.js:400–417`
- **Root Cause**: `hangUpCall` does not await `activeCallChannel.send({ type: 'hangup' })` before the `finally` block runs `activeCallChannel.unsubscribe()`.
- **Fix**: `await activeCallChannel.send(...)` prior to executing `cleanUpCall()`.

### V-017: Supabase Realtime Channel Leaks Across Calls and Account Switches
- **Location**: `webrtc.js:212, 373, 504` & `app.js:3269`
- **Root Cause**: Channels created in local scopes (`user-call:*`, `call-session:*`) are never destroyed with `supabase.removeChannel()`.
- **Fix**: Explicitly invoke `supabase.removeChannel(channel)` upon call completion or logout.

---

## 3. Medium & Low Severity Issues

- **V-018**: Screen share button active on voice calls (`webrtc.js:455`, `app.js:3431`). Hide or guard against screen share on audio-only calls.
- **V-019**: Mute/unmute not synchronized to remote peer (`webrtc.js:423–440`). Remote peer sees black/frozen feed without mute badge.
- **V-020**: Partner name/photo desync if caller navigates conversations while ringing (`app.js:3588–3591`).
- **V-021**: Fullscreen mode traps user in black screen when remote peer hangs up (`app.js:3470–3484`).
- **V-022**: Unbounded Object URL memory leak in `voiceBlobCache` (`app.js:2120, 2601`).
- **V-023**: Repeated `remoteVid.srcObject` assignment on multi-track arrival resets playback pipeline (`app.js:3625`).
- **V-024**: Call duration seconds not reset to 0 in `endActiveCallUI` (`app.js:3470`).
