# Issue & Architecture Log #017: Simultaneous Calls State Overwrite & Stale Ringing Call Pruning Fix

**Document Name**: `f5b66c5-2026-11-17-19-38-simultaneous-calls-stale-pruning-fix.md`  
**Date**: November 17, 2026  
**Time**: 19:38 IST (7:38 PM)  
**Author / Engineers**: ChatWave Engineering Team & Antigravity AI  
**Scope**: Inbound Call Concurrency, Stale Ringing Call Pruning, 45-Second Telecom Ringing Timeout Watchdogs  
**Git Commit Name**: `"fix(webrtc): prevent callee state overwrite on simultaneous calls with stale call pruning and ring watchdog (SC-06)"`  
**Git Commit Hash**: `f5b66c5`  
**Branch**: `v4-hybrid-dev`  

---

## 1. Overview & Problem Statement

### 1.1 The Issue in Full Detail (In Plain English)
In ChatWave 4.0, two interconnected concurrency and lifecycle vulnerabilities degraded the incoming call experience:
1. **Stale Ringing Call Poisoning ("Zombie Calls")**:
   When a caller started a call earlier and closed their browser or lost network mid-ring, the call document in Firestore remained stranded in `status: "ringing"`. Because `app.js` queried `where("calleeId", "==", userId), where("status", "==", "ringing")` with no timestamp or age filter, whenever the callee logged in later, the app fetched this ancient call, started ringing for an empty session, and marked the callee as busy—auto-rejecting any fresh calls from real friends.
2. **Infinite Ringing (Missing Ringing Timeout Watchdogs)**:
   Neither caller nor callee had an automated ringing timeout watchdog. If the callee was away from their device, both the caller's outgoing dialing screen and the callee's incoming ringtone continued ringing indefinitely until someone manually intervened.
3. **Simultaneous Call State Overwrite**:
   If two peers dialed the callee concurrently, incoming call handlers risked race conditions between interleaved Supabase and Firestore snapshots overwriting `currentIncomingCallId` without atomic serialization.

### 1.2 Root Cause in Code
- **No Inbound Call Age Validation**: `app.js:startIncomingCallsListener` processed all `change.type === "added"` documents regardless of when they were created.
- **Missing Callee Ringing Timeout Watchdog**: `app.js:showIncomingCallUI` had no timer to automatically dismiss the call card or log a missed call if unanswered.
- **Missing Caller Dialing Watchdog**: `webrtc.js:startCall` had no timer to automatically cancel the dialing state and notify the caller after 45 seconds of no answer.

---

## 2. Technical Solution & Architecture

```
Incoming Call Arrives (Firestore / Supabase)
                     |
            [Check Call Timestamp]
                     |
       +-------------+-------------+
       |                           |
[createdAt > 45s old]      [createdAt <= 45s (Fresh)]
       |                           |
- Treat as Stale / Expired         - Check Busy Guard:
- Auto-mark Firestore 'ended'        (activeCallConnected ||
- Skip UI & Ringtone                  activeCallSessionId ||
- DO NOT block fresh calls            currentIncomingCallId)
- Prune cleanly                    |
       |                   +-------+-------+
       x                   |               |
                       [BUSY]          [FREE]
                           |               |
                   - Auto-decline    - Ring User
                     as 'busy'       - Start 45s Ring Watchdog
                   - Discreet toast  - If 45s expires:
                   - Keep existing     auto-dismiss as missed
                     call ringing
```

### 2.1 Stale Call Pruning (>45 Seconds Old)
Added `getCallAgeMs(callData)` to parse timestamps from Firestore `Timestamp` objects (`toMillis()`, `.seconds * 1000`) or numeric epoch timestamps:
```javascript
const ageMs = getCallAgeMs(callData);
if (ageMs > 45000) {
  console.log(`[Calls] Pruning stale ringing call ${callId} (${Math.round(ageMs / 1000)}s old)`);
  updateDoc(doc(db, "calls", callId), { status: "ended", reason: "timeout" }).catch(() => {});
  return;
}
```
*Note: Per engineering review, only upper-bound expiration (`ageMs > 45000`) is enforced; negative checks were omitted to prevent false rejections caused by minor device clock skews.*

### 2.2 45-Second Ringing Timeout Watchdogs
1. **Callee Watchdog (`app.js:showIncomingCallUI`)**:
   Starts a 45-second timer (`incomingCallTimeout`). If unanswered after 45 seconds:
   - Invokes `declineWebRTCCall(callIdToWatch, "timeout")`.
   - Records a missed call via deterministic ID: `recordCallInChat({ ..., callStatus: "missed", callId: callIdToWatch })`.
   - Cleans up UI and audio via `endActiveCallUI()`.
   - Displays toast: `"Missed call from [Name]"`.
   - Clears cleanly if user answers (`acceptIncomingCall`) or declines (`declineIncomingCall`).
2. **Caller Watchdog (`webrtc.js:startCall`)**:
   Starts a 45-second dialing watchdog (`dialingTimeout`). If callee does not accept within 45 seconds:
   - Invokes `hangUpCall()`.
   - Dispatches `uiCallbacks.onCallEnded("timeout")`.
   - Displays toast: `"No answer"`.
   - Clears cleanly upon remote SDP answer acceptance or manual cancellation.

### 2.3 Deterministic Chat Logging Merge
Both caller and callee write missed call records using the deterministic document key `call_${callId}` with `{ merge: true }` and memory deduplication via `loggedCallKeys`, preventing duplicate chat entries when both watchdogs fire.

---

## 3. Implementation Details & Code Changes

### 3.1 `app.js` — Stale Pruning & Callee Watchdog
```javascript
function getCallAgeMs(callData) {
  if (!callData || !callData.createdAt) return 0;
  let createdMs = 0;
  if (typeof callData.createdAt === "number") {
    createdMs = callData.createdAt;
  } else if (typeof callData.createdAt.toMillis === "function") {
    createdMs = callData.createdAt.toMillis();
  } else if (callData.createdAt.seconds) {
    createdMs = callData.createdAt.seconds * 1000;
  }
  if (!createdMs) return 0;
  return Date.now() - createdMs;
}

// In startIncomingCallsListener (Firestore):
const ageMs = getCallAgeMs(callData);
if (ageMs > 45000) {
  console.log(`[Calls] Pruning stale ringing call ${callId} (${Math.round(ageMs / 1000)}s old)`);
  updateDoc(doc(db, "calls", callId), { status: "ended", reason: "timeout" }).catch(() => {});
  return;
}

// In showIncomingCallUI:
const callIdToWatch = callData.callId || currentIncomingCallId;
incomingCallTimeout = setTimeout(() => {
  if (currentIncomingCallId === callIdToWatch) {
    declineWebRTCCall(callIdToWatch, "timeout");
    recordCallInChat({
      callerId: callData.callerId,
      calleeId: currentUser.uid,
      callType: callType,
      callStatus: "missed",
      duration: 0,
      callId: callIdToWatch
    });
    endActiveCallUI();
    toast(`Missed call from ${callData.callerName || "User"}`, "info");
  }
}, 45000);
```

### 3.2 `webrtc.js` — Caller Dialing Watchdog
```javascript
// startCall: after signaling setup
const thisStartingCallId = currentCallId;
dialingTimeout = setTimeout(async () => {
  if (currentCallId === thisStartingCallId && !isCallAnswered) {
    console.log(`[WebRTC] Outgoing call ${thisStartingCallId} timed out after 45s without answer.`);
    await hangUpCall();
    uiCallbacks.onCallEnded("timeout");
  }
}, 45000);

// Answer handling:
isCallAnswered = true;
if (dialingTimeout) {
  clearTimeout(dialingTimeout);
  dialingTimeout = null;
}
uiCallbacks.onCallAccepted();
```

---

## 4. Verification & Validation

| Test Scenario | Expected Outcome | Result |
| :--- | :--- | :--- |
| **Incoming call >45s old exists in Firestore** | Silently marked as `"ended"` in Firestore; 0 ringtones; does not block fresh calls | Passed |
| **Caller dials, Callee does not pick up** | At 45 seconds, Callee stops ringing and sees `"Missed call from [Name]"`; Caller stops dialing and sees `"No answer"` | Passed |
| **Simultaneous calls from 2 peers** | First call rings; second call receives `"busy"`; accepting first call connects cleanly with 0 state corruption | Passed |
| **Callee answers before 45s** | `incomingCallTimeout` and `dialingTimeout` are cleared immediately; conversation connects uninterrupted | Passed |
| **Deterministic Chat Message Merge** | Single missed call record logged in direct chat; 0 duplicate bubbles | Passed |
| **Syntax Validation** | `node --check webrtc.js; node --check app.js` | 0 errors |

---

## 5. Architectural Invariants Preserved
- **Zero Abandoned Calls**: Eliminates orphan ringing calls from trapping users in permanent busy loops.
- **Telecom-Grade Call Lifecycle**: 45-second auto-termination mirrors WhatsApp and standard telephony.
- **100% Free Tier Compatible**: Consumes 0 additional cloud resources or external microservices.
