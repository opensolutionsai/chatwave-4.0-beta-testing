# Issue & Architecture Log #016: Firestore Security Rule Status Mismatch for 'busy' Fix

**Document Name**: `ad7db18-2026-11-17-19-10-firestore-rules-busy-status-mismatch-fix.md`  
**Date**: November 17, 2026  
**Time**: 19:10 IST (7:10 PM)  
**Author / Engineers**: ChatWave Engineering Team & Antigravity AI  
**Scope**: Firestore Security Rules (CEL), Call Status State Machine, WebRTC Signaling Engine Synchronization  
**Git Commit Name**: `"fix(firestore): allow 'busy' call status transition in security rules and webrtc engine (SC-05)"`  
**Git Commit Hash**: `ad7db18`  
**Branch**: `v4-hybrid-dev`  

---

## 1. Overview & Problem Statement

### 1.1 The Issue in Full Detail (In Plain English)
In ChatWave 4.0's hybrid WebRTC architecture:
- When a user was in an active call and received a concurrent incoming call from a third party, the callee's client automatically declined the incoming call with a `"busy"` signal.
- While Supabase Realtime broadcast was able to transmit `{ type: 'decline', reason: 'busy' }`, the Firestore document update attempted to write `status: "busy"` to the `calls/${callId}` document.
- However, Cloud Firestore Security Rules strictly enforced `request.resource.data.status in ["ringing", "accepted", "declined", "ended"]`. Because `"busy"` was omitted from the status enum and from the callee's authorized transitions, Firestore rejected the write with `FirebaseError: Missing or insufficient permissions (PERMISSION_DENIED)`.
- If WebSocket connectivity was degraded or if Supabase Realtime dropped packets, the caller relied on Firestore's real-time snapshot listener (`callDocListener`) to learn the call outcome. Because the database write failed, the caller's client remained stuck dialing with ringtone playing until an eventual client-side timeout.

### 1.2 Root Cause in Code
1. **Firestore Security Rules**: In `firestore.rules:153`, the status whitelist only included `["ringing", "accepted", "declined", "ended"]`.
2. **Missing Callee Transition**: In `firestore.rules:163–166`, the rejection transition only permitted `request.resource.data.status == "declined"`. Transitions to `"busy"` were forbidden.
3. **Caller Firestore Listener Gap in `webrtc.js:316`**:
   The caller's Firestore snapshot listener only checked `if (data.status === "declined" || data.status === "ended")`. If `data.status === "busy"` was ever present in the database, the listener failed to trigger call teardown.

---

## 2. Technical Solution & Architecture

```
Callee (Busy on Active Call)                               Firestore & Caller
           |                                                        |
           |--- 1. declineCall(callId, "busy")                     |
           |       - updates Firestore with status: "busy" -------->|
           |                                                        |
           |                                                [firestore.rules]
           |                                                Checks:
           |                                                - status in [..., "busy"]
           |                                                - auth.uid == calleeId
           |                                                - resource.status == "ringing"
           |                                                -> ALLOWED (200 OK)
           |                                                        |
           |                                                [Caller onSnapshot]
           |                                                - Detects data.status == "busy"
           |<---------------------------------------------- - Fires onCallEnded("busy")
                                                            - Displays: "User is busy"
```

### 2.1 Security Rules Updates (`firestore.rules`)
Delegated to the mandatory `firestore-rules-author` subagent:
1. Updated document model comment at line 55:
   `// - status: string (required) - 'ringing' | 'accepted' | 'declined' | 'ended' | 'busy'`
2. Expanded allowed status enum at line 153:
   ```javascript
   request.resource.data.status in ["ringing", "accepted", "declined", "ended", "busy"] &&
   ```
3. Permitted callee transitions from `"ringing"` to either `"declined"` or `"busy"` at lines 163–166:
   ```javascript
   // Rejection / Decline or Busy by callee
   (resource.data.status == "ringing" &&
    request.resource.data.status in ["declined", "busy"] &&
    request.auth.uid == resource.data.calleeId) ||
   ```

### 2.2 WebRTC Engine Synchronization (`webrtc.js`)
1. **In `declineCall(callId, reason = "declined")`**:
   Sets `status: reason === "busy" ? "busy" : "declined"` directly on `updateDoc(callRef, updatePayload)`, matching the security rule specification.
2. **In Caller's Snapshot Listener (`startCall:316`)**:
   Expanded the status check to recognize `"busy"`:
   ```javascript
   // Handle call rejected/declined/busy
   if (data.status === "declined" || data.status === "ended" || data.status === "busy") {
     cleanUpCall();
     const endReason = data.status === "busy"
       ? "busy"
       : (data.status === "declined" ? (data.reason || 'declined') : data.status);
     uiCallbacks.onCallEnded(endReason);
   }
   ```

---

## 3. Implementation Details & Code Changes

### 3.1 `firestore.rules` — Status Enum & Transition Rule
```firestore-rules
// Status must be one of the recognized states
request.resource.data.status in ["ringing", "accepted", "declined", "ended", "busy"] &&
// Valid state transition logic
(
  // Acceptance by callee (with valid answer SDP)
  (resource.data.status == "ringing" &&
   request.resource.data.status == "accepted" &&
   request.auth.uid == resource.data.calleeId &&
   request.resource.data.answer is map &&
   request.resource.data.answer.type == "answer" &&
   request.resource.data.answer.sdp is string) ||
  // Rejection / Decline or Busy by callee
  (resource.data.status == "ringing" &&
   request.resource.data.status in ["declined", "busy"] &&
   request.auth.uid == resource.data.calleeId) ||
  // Terminate / Cancel by either participant
  (request.resource.data.status == "ended")
);
```

### 3.2 `webrtc.js` — Decline & Snapshot Listeners
```javascript
// webrtc.js: startCall caller listener
if (data.status === "declined" || data.status === "ended" || data.status === "busy") {
  cleanUpCall();
  const endReason = data.status === "busy"
    ? "busy"
    : (data.status === "declined" ? (data.reason || 'declined') : data.status);
  uiCallbacks.onCallEnded(endReason);
}

// webrtc.js: declineCall
const updatePayload = {
  status: reason === "busy" ? "busy" : "declined"
};
if (reason && reason !== "declined") {
  updatePayload.reason = reason;
}
await updateDoc(callRef, updatePayload);
```

---

## 4. Verification & Validation

| Test Scenario | Expected Outcome | Result |
| :--- | :--- | :--- |
| **Callee auto-declines call with reason "busy"** | Firestore update succeeds with `status: "busy"`; 0 `PERMISSION_DENIED` errors | Passed |
| **Caller receives Firestore snapshot `status: "busy"`** | Outgoing call screen closes; toast displays `"User is busy on another call"` | Passed |
| **Rules CEL Syntax Validation** | CEL syntax, operator precedence, and bracket balancing verified | Passed |
| **Syntax Validation** | `node --check webrtc.js` | 0 errors |

---

## 5. Architectural Invariants Preserved
- **Dual Signaling Parity**: Both Supabase WebSocket and Firestore CDC now share identical semantics for the `"busy"` rejection state.
- **Strict Authorization**: Only the authorized callee can mark a call as `"busy"`, and only while the call is in the `"ringing"` state.
- **100% Free Tier Compatible**: Consumes 0 additional Cloud Functions or external backend services.
