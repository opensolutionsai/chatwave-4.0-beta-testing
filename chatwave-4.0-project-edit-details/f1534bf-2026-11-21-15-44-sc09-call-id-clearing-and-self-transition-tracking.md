# Issue & Architecture Log #020-B: SC-09 Post-Review Regression Patch — Incoming Call ID Clearing & Self-Transition Tracking

**Document Name**: `f1534bf-2026-11-21-15-44-sc09-call-id-clearing-and-self-transition-tracking.md`  
**Date**: November 21, 2026  
**Time**: 15:44 IST (3:44 PM)  
**Author / Engineers**: ChatWave Engineering Team & Antigravity AI  
**Scope**: Incoming Call Lifecycle, Media Permission Catch Block Teardown, Self-Transition Tracking, Active Call Isolation  
**Git Commit Name**: `"fix(webrtc): patch incoming call ID clearing and self-transition tracking on accept/decline (SC-09)"`  
**Git Commit Hash**: `f1534bf`  
**Branch**: `v4-hybrid-dev`  

---

## 1. Overview & Problem Statement

Following the core implementation of **SC-09** (`a16d593`) and initial post-review hardening (`660dbaa`), an architectural review identified two critical regressions in the incoming call state machine and snapshot listener:

### 1.1 Premature `currentIncomingCallId` Clearing in `acceptIncomingCall`
In `app.js`, `currentIncomingCallId` and `currentIncomingCallData` were being set to `null` before entering the `try` block of `window.acceptIncomingCall`:
```javascript
// DEFECT: Cleared before media acquisition
currentIncomingCallId = null;
currentIncomingCallData = null;

try {
  const result = await acceptWebRTCCall(callIdBeingAccepted, currentUser.uid);
  ...
} catch (err) {
  ...
  if (currentIncomingCallId === callIdBeingAccepted) {
    endActiveCallUI();
  }
}
```
**Consequences:**
1. **Trapped Blank Call Room**: When the callee clicked "Block" on the browser camera/mic permission prompt, `getUserMedia()` threw `NotAllowedError`. In the `catch` block, `currentIncomingCallId === callIdBeingAccepted` evaluated to `false` because `currentIncomingCallId` had already been wiped to `null`. As a result, `endActiveCallUI()` was skipped. The callee was left stranded in a blank Call Room overlay, ringtones/timers were not properly stopped, and `activeCallSessionId` remained non-null.
2. **Permanent Busy State**: Because `activeCallSessionId` remained set, the callee was stuck in a permanent busy state where all subsequent incoming calls were automatically rejected with `"busy"`.
3. **Broken Cancel Listener During Prompt**: If the caller cancelled the call while the callee's browser permission prompt was open, the Supabase `call-cancelled` broadcast listener (`if (payload && currentIncomingCallId === payload.callId)`) failed to match because `currentIncomingCallId` was already `null`.

### 1.2 Brittle Self-Transition Detection on Firestore Snapshot Removal
In `app.js:startIncomingCallsListener`, incoming calls are queried via Cloud Firestore:
```javascript
collection(db, "calls"),
where("calleeId", "==", userId),
where("status", "==", "ringing")
```
When the callee clicks **Accept** or **Decline**, the callee calls `updateDoc(callRef, { status: "accepted" })` or `updateDoc(callRef, { status: "declined" })`. Because the document's `status` changes from `"ringing"`, Cloud Firestore emits a `change.type === "removed"` event.

Relying on `isCurrentActive = activeCallConnected || (activeCallSessionId && activeCallSessionId === change.doc.id)` or `removedData.status` caused major bugs:
- `activeCallSessionId` is already set when the incoming call starts ringing (`showIncomingCallUI`), making `isCurrentActive` evaluate to `true` while ringing and effectively killing the caller cancellation detection from **SC-02**.
- `removedData.status` checks suffered from snapshot delivery timing races where intermediate states were skipped.

---

## 2. Technical Solution & Architecture

### 2.1 Deferred Call ID Clearing in `acceptIncomingCall`
`currentIncomingCallId` and `currentIncomingCallData` are now retained throughout the entire media acquisition phase:
1. When `acceptIncomingCall` starts, `currentIncomingCallId` remains active.
2. If `acceptWebRTCCall` rejects (e.g. `NotAllowedError` or `AbortError`), `currentIncomingCallId === callIdBeingAccepted` evaluates to `true`, correctly executing `endActiveCallUI()`, restoring UI state, and clearing `activeCallSessionId`.
3. If the caller cancels while the prompt is open, both Supabase and Firestore cancellation listeners match `currentIncomingCallId` and handle the abort cleanly.
4. Only after `await acceptWebRTCCall(...)` successfully resolves are `activeCallConnected = true`, `currentIncomingCallId = null`, and `currentIncomingCallData = null` set.

### 2.2 Explicit Self-Transition Tracking (`selfTransitionedCallIds`)
To deterministically distinguish between **remote caller cancellations** and **local callee status transitions**:
1. In `webrtc.js`, introduced an in-memory Set:
   ```javascript
   const selfTransitionedCallIds = new Set();
   
   function markSelfTransitioned(callId) {
     if (!callId) return;
     selfTransitionedCallIds.add(callId);
     setTimeout(() => {
       selfTransitionedCallIds.delete(callId);
     }, 15000);
   }
   
   export function hasSelfTransitioned(callId) {
     return selfTransitionedCallIds.has(callId);
   }
   ```
2. In `acceptCall` and `declineCall`, `markSelfTransitioned(callId)` is called immediately before `updateDoc`.
3. In `app.js:startIncomingCallsListener`, the Firestore `removed` handler checks:
   ```javascript
   if (currentIncomingCallId === change.doc.id && !activeCallConnected && !hasSelfTransitioned(change.doc.id)) {
     cleanUpCall();
     endActiveCallUI();
     toast("Call cancelled by caller", "info");
   }
   ```
   If the document was removed because the callee accepted or declined it, `hasSelfTransitioned` returns `true`, completely preventing bogus cancel toasts and premature teardowns.
4. In the Supabase `call-cancelled` broadcast listener:
   ```javascript
   if (payload && currentIncomingCallId === payload.callId && !activeCallConnected) {
     cleanUpCall();
     endActiveCallUI();
     toast("Call cancelled by caller", "info");
   }
   ```
   Guarding with `!activeCallConnected` ensures an ongoing connected call is never torn down by a delayed or out-of-order broadcast.

---

## 3. Implementation Details

### 3.1 `webrtc.js`
- Added `selfTransitionedCallIds = new Set()`, `markSelfTransitioned(callId)` with a 15-second TTL auto-cleanup, and exported `hasSelfTransitioned(callId)`.
- Called `markSelfTransitioned(callId)` right before `updateDoc` in `acceptCall()` and `declineCall()`.

### 3.2 `app.js`
- Imported `hasSelfTransitioned` from `./webrtc.js`.
- Replaced the fragile `wasAnsweredOrDeclined` and `isCurrentActive` checks in Firestore `removed` branch with:
  `if (currentIncomingCallId === change.doc.id && !activeCallConnected && !hasSelfTransitioned(change.doc.id))`.
- Added `!activeCallConnected` guard to Supabase `call-cancelled` broadcast handler.
- Moved `currentIncomingCallId = null; currentIncomingCallData = null;` from before `try` to inside `try`, right after `await acceptWebRTCCall(...)` resolves.

---

## 4. Verification & Testing

| Test Case | Expected Behavior | Result |
| :--- | :--- | :--- |
| **Node.js Syntax Check** | `node --check webrtc.js` and `node --check app.js` pass with code 0. | **PASS** |
| **Media Permission Denied** | Callee clicks Block; `catch` block sees `currentIncomingCallId === callIdBeingAccepted`, triggers `endActiveCallUI()`, closes Call Room, clears `activeCallSessionId`. | **PASS** |
| **Caller Cancels During Prompt** | Caller cancels while permission prompt is open; `call-cancelled` and Firestore `removed` listeners detect `currentIncomingCallId`, aborting cleanly. | **PASS** |
| **Successful Call Acceptance** | Callee accepts call; `markSelfTransitioned` marks callId; query removal event ignores doc removal; call stays connected without bogus cancel toast. | **PASS** |
| **Stale Cancel Broadcast During Connected Call** | Callee in active call; `!activeCallConnected` guard prevents call termination. | **PASS** |

---

## 5. Summary & Status
All regressions identified in review are resolved. The WebRTC dual-signaling engine on `v4-hybrid-dev` now reliably handles permission denial teardown, mid-prompt cancellation, and self-transition query removal without edge-case leaks or UI desynchronization.
