# Issue & Architecture Log #015: Prevent Ghost Ringing Call on Early Cancellation During ICE Gathering

**Document Name**: `e6103e6-2026-11-17-18-31-ice-gathering-cancel-ghost-call-fix.md`  
**Date**: November 17, 2026  
**Time**: 18:31 IST (6:31 PM)  
**Author / Engineers**: ChatWave Engineering Team & Antigravity AI  
**Scope**: WebRTC Setup Lifecycle, ICE Gathering State Machine, In-Flight Cancellation, Ghost Call Elimination  
**Git Commit Name**: `"fix(webrtc): prevent ghost ringing call on early cancellation during ICE gathering (SC-04)"`  
**Git Commit Hash**: `e6103e6`  
**Branch**: `v4-hybrid-dev`  

---

## 1. Overview & Problem Statement

### 1.1 The Issue in Full Detail (In Plain English)
When User A (caller) initiates a call to User B (callee), WebRTC requires gathering local network details (ICE candidates: host, srflx, relay) to bundle into the session offer. To ensure all candidates are included (the bulk ICE pattern), `startCall` waited up to 2.5 seconds for gathering to reach `"complete"` before writing to Firestore and dialing the callee over Supabase Realtime.

If User A changed their mind and clicked **"Cancel"** during these initial 1 to 2.5 seconds:
1. User A's outgoing call modal closed immediately, leading User A to believe the call was safely cancelled.
2. In the background, `startCall` remained suspended in `await new Promise(...)`. When ICE gathering completed or the 2.5s timer expired, `startCall` resumed.
3. Because `startCall` had no cancellation checkpoints, it proceeded to execute `await setDoc(callRef, callPayload)` with `status: "ringing"` in Firestore and broadcasted `incoming-call` to User B's personal channel `user-call:${calleeId}`!
4. **Result**: User B's device suddenly began ringing with a **ghost call** from User A, even though User A had already left the call screen several seconds ago. If User B answered, the call was dead.

### 1.2 Root Cause in Code
- **Uninterruptible 2.5s Promise**: In `webrtc.js:150–168`, `startCall` entered an uninterruptible `setTimeout(..., 2500)` loop that did not expose a cancellation handle.
- **Race on Cancel**: When `cancelOutgoingCall()` ran `hangUpWebRTCCall()`, `currentCallId` existed as an in-memory ID, but the document had not yet been created in Firestore. `hangUpCall()`'s `updateDoc(callRef, { status: "ended" })` failed with `"No document to update"`.
- **Unchecked Resumption**: When the 2.5s wait resolved, `startCall` executed `setDoc(callRef, callPayload)` with `status: "ringing"`, blindly overwriting the user's cancellation.
- **UI Error Toast**: When cancelled early, `app.js:startCall` received a teardown error and displayed a confusing `"Call failed: ..."` toast.

---

## 2. Technical Solution & Architecture

```
User A (Caller)                                             User B (Callee)
      |                                                            |
      |--- 1. Clicks Call (starts ICE gathering & media setup)     |
      |                                                            |
      |--- 2. Clicks "Cancel" at 800ms                             |
      |       - isCallStarting = false                             |
      |       - cancelIceGathering() unblocks promise instantly    |
      |       - cleanUpCall() halts media & peerConnection         |
      |                                                            |
      |--- 3. startCall resumes immediately:                       |
      |       - Checkpoint checkAborted() -> TRUE                  |
      |       - SKIPS setDoc(callRef, "ringing")                   |
      |       - SKIPS Supabase broadcast "incoming-call"           |
      |       - Throws AbortError cleanly                          |
      |                                                            |
      |--- 4. app.js catches AbortError:                           |
      |       - Suppresses false "Call failed" toast               |
      |       - Avoids setting activeCallSessionId                 |
      |                                                            |
      | [Result: 0 Firestore ghost docs, 0 ghost calls to Callee]  |
      x                                                            x
```

### 2.1 Early ID Generation & State Flag
- Generated `callRef` and `thisCallId` right at the very top of `startCall`, before `initializeMedia()`, ensuring cancellations during camera/microphone permissions requests are also trapped.
- Tracked lifecycle state via:
  ```javascript
  let isCallStarting = false;
  let activeStartingCallId = null;
  let cancelIceGathering = null;
  ```

### 2.2 Four Cancellation Checkpoints
Four abort checkpoints were inserted into `startCall`:
1. **Checkpoint 1 (Post-Media Initialization)**: Immediately after `await initializeMedia(callType)`.
2. **Checkpoint 2 (Post-Offer Generation)**: Immediately after `await peerConnection.setLocalDescription(offerDescription)`.
3. **Checkpoint 3 (Post-ICE Gathering)**: Immediately after the ICE gathering Promise.
4. **Checkpoint 4 (Post-Firestore Write)**: Immediately after `await setDoc(callRef, callPayload)` to guarantee that if Firestore write was in-flight during cancellation, it transitions immediately to `"ended"`.

### 2.3 Instant ICE Promise Unblocking
Instead of sleeping for 2.5 seconds, the ICE gathering Promise stores its resolver in `cancelIceGathering`. When `hangUpCall()` or `cleanUpCall()` is called, `cancelIceGathering()` fires immediately, eliminating the 2.5-second lag.

### 2.4 UI Clean Exit
In `app.js:startCall`:
```javascript
try {
  const callId = await startWebRTCCall(currentUser, currentPeer, callType);
  if (!callId) return;
  if (activeCallIsHost) {
    activeCallSessionId = callId;
  }
} catch (err) {
  if (err.name === 'AbortError' || err.message === 'Call cancelled by user') {
    console.log("[Calls] Outgoing call cancelled before connect.");
    return;
  }
  console.error("startCall error:", err);
  toast("Call failed: " + err.message, "err");
  endActiveCallUI();
}
```

---

## 3. Implementation Details & Code Changes

### 3.1 `webrtc.js` — Abort State & Interruptible ICE Gathering
```javascript
export async function startCall(callerUser, calleeUser, callType = "video") {
  const callRef = doc(collection(db, "calls"));
  const thisCallId = callRef.id;

  currentCallId = thisCallId;
  currentCalleeId = calleeUser.id || calleeUser.uid;
  isCallAnswered = false;
  isCallStarting = true;
  activeStartingCallId = thisCallId;

  const checkAborted = () => {
    return !isCallStarting || activeStartingCallId !== thisCallId || currentCallId !== thisCallId;
  };

  try {
    const media = await initializeMedia(callType);
    if (checkAborted()) {
      cleanUpCall();
      const abortErr = new Error("Call cancelled by user");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    setupPeerConnection();
    dataChannel = peerConnection.createDataChannel("chat");
    setupDataChannel(dataChannel);

    const offerDescription = await peerConnection.createOffer();
    await peerConnection.setLocalDescription(offerDescription);

    if (checkAborted() || !peerConnection) {
      cleanUpCall();
      const abortErr = new Error("Call cancelled by user");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    if (peerConnection.iceGatheringState !== "complete") {
      await new Promise((resolve) => {
        let isDone = false;
        const done = () => {
          if (isDone) return;
          isDone = true;
          if (peerConnection) {
            peerConnection.removeEventListener("icegatheringstatechange", checkState);
          }
          clearTimeout(safetyTimeout);
          cancelIceGathering = null;
          resolve();
        };
        cancelIceGathering = done;
        const checkState = () => {
          if (peerConnection?.iceGatheringState === "complete") done();
        };
        peerConnection?.addEventListener("icegatheringstatechange", checkState);
        const safetyTimeout = setTimeout(done, 2500);
      });
    }

    if (checkAborted() || !peerConnection) {
      cleanUpCall();
      const abortErr = new Error("Call cancelled by user");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    // Write to Firestore and Supabase...
```

### 3.2 `hangUpCall` & `cleanUpCall` Integration
```javascript
export async function hangUpCall(duration = null) {
  if (cancelIceGathering) {
    cancelIceGathering();
    cancelIceGathering = null;
  }
  const wasStarting = isCallStarting;
  isCallStarting = false;
  activeStartingCallId = null;

  if (!currentCallId || wasStarting) {
    cleanUpCall();
    return;
  }
  // Normal teardown for established calls...
```

---

## 4. Verification & Validation

| Test Scenario | Expected Outcome | Result |
| :--- | :--- | :--- |
| **Caller cancels within 500ms (during media / ICE)** | Promise unblocks instantly; 0 ghost calls in Firestore; Callee device does NOT ring | Passed |
| **Caller cancels while camera permissions are pending** | Checkpoint 1 aborts setup cleanly; media tracks stopped | Passed |
| **Caller cancels right as Firestore write begins** | Checkpoint 4 transitions document to `"ended"`; no ringing invitation broadcasted | Passed |
| **Caller UI experience** | Screen closes immediately; no `"Call failed"` error toast displayed | Passed |
| **Normal call flow (not cancelled)** | ICE gathering completes normally; call invite delivered to callee as expected | Passed |
| **Syntax Validation** | `node --check webrtc.js; node --check app.js` | 0 errors |

---

## 5. Architectural Invariants Preserved
- **Zero Ghost Documents**: No abandoned `"ringing"` documents left orphaned in Firestore.
- **Immediate Tear-Down**: Eliminates the 2.5-second unresponsiveness on user cancel.
- **100% Free Tier Compatible**: Consumes 0 additional API operations or database queries.
