# ChatWave 4.0 — Project Edit Details & Architecture Log

This directory contains in-depth documentation of major architectural decisions, bug investigations, security models, and code modifications made to ChatWave 4.0.

---

### Index of Records

**[Firebase and Supabase Realtime JWT exchange](./realtime-jwt-exchange.md)** · [Run the hosted exchange test](https://opensolutionsai.github.io/chatwave-4.0-beta-testing/?test=jwt) · Browser acceptance checks, token lifecycle, troubleshooting, deployment and rollback.

1. [Issue #001: Hybrid Auth & Supabase RLS Fix](./69337d4-2026-11-13-17-25-hybrid-auth-and-supabase-rls-fix.md)
   - **File**: `69337d4-2026-11-13-17-25-hybrid-auth-and-supabase-rls-fix.md`
   - **Date & Time**: November 13, 2026 at 17:25 IST
   - **Git Commit**: `69337d4` / `71c06f1`
   - **Topic**: Complete resolution of Firebase Auth + Supabase Third-Party Auth integration, eliminating RLS 401 errors, SQL policies, authenticated keepalive tab-close beacons, and zero-Firestore-write presence.

2. [Issue #002: New Group Modal ReferenceError Fix](./7582bac-2026-11-13-18-53-new-group-modal-reference-error-fix.md)
   - **File**: `7582bac-2026-11-13-18-53-new-group-modal-reference-error-fix.md`
   - **Date & Time**: November 13, 2026 at 18:53 IST
   - **Git Commit**: `7582bac`
   - **Topic**: Fixed critical bug in group creation flow caused by missing `newGroupPhotoURL` declaration in ES module strict mode, unblocking the "+ New Group" modal.

3. [Feature #003: End-to-End Encrypted Voice Messaging](./b38ac48-2026-11-13-21-42-end-to-end-encrypted-voice-messaging.md)
   - **File**: `b38ac48-2026-11-13-21-42-end-to-end-encrypted-voice-messaging.md`
   - **Date & Time**: November 13, 2026 at 21:42 IST
   - **Git Commit**: `b38ac48`
   - **Topic**: Full client-side AES-GCM encrypted voice notes with WhatsApp-style smooth recording bar, pause-state waveform synchronization, modern player cards, speed controls, seek bars, and Supabase 7-day auto-purge life cycle.

4. [Bugfix #004: Voice Recording Pause & Resume Support](./e95967e-2026-11-15-13-12-voice-recording-pause-resume-fix.md)
   - **File**: `e95967e-2026-11-15-13-12-voice-recording-pause-resume-fix.md`
   - **Date & Time**: November 15, 2026 at 13:12 IST
   - **Git Commit**: `e95967e`
   - **Topic**: Enabled non-destructive voice recording pause and resume using native MediaRecorder state methods, UI state synchronization, and chunk assembly across paused sessions.

5. [Audit #005: WebRTC Dual Signaling & Media Lifecycle Bug Registry](./d459afa-2026-11-15-13-55-webrtc-dual-signaling-audit-and-bug-registry.md)
   - **File**: `d459afa-2026-11-15-13-55-webrtc-dual-signaling-audit-and-bug-registry.md`
   - **Date & Time**: November 15, 2026 at 13:55 IST
   - **Audit Method**: Distributed Swarm (`signaling`, `media`, `app_ui`, `verifier`, `monitor`)
   - **Topic**: Comprehensive code audit of WebRTC dual signaling (Supabase Realtime Broadcast + Firebase Firestore/RTDB), uncovering 24 verified bugs (7 critical, 9 high) spanning zombie ringing, active call hijack, SDP state collisions, screen capture leaks, and WebSocket leaks.

6. [Issue #006: Peer Presence Realtime Channel Leak Fix](./4b13af5-2026-11-16-18-35-peer-presence-channel-leak-fix.md)
   - **File**: `4b13af5-2026-11-16-18-35-peer-presence-channel-leak-fix.md`
   - **Date & Time**: November 16, 2026 at 18:35 IST
   - **Git Commit**: `4b13af5` (`fix(presence): prevent Realtime channel leak in listenPeerSupabasePresence using supabase.removeChannel`)
   - **Topic**: Replaced incomplete `.unsubscribe()` with `supabase.removeChannel()` in `listenPeerSupabasePresence` cleanup, eliminating permanent channel accumulation and memory bloat during conversation switching.

7. [Issue #007: Duplicate Presence Listeners on Re-subscription Fix](./d6b1949-2026-11-16-20-07-duplicate-presence-listeners-fix.md)
   - **File**: `d6b1949-2026-11-16-20-07-duplicate-presence-listeners-fix.md`
   - **Date & Time**: November 16, 2026 at 20:07 IST
   - **Git Commit**: `d6b1949` (`fix(presence): prevent duplicate presence listeners on reconnection via supabase.removeChannel`)
   - **Topic**: Upgraded `startSupabasePresence` and `stopSupabasePresence` to asynchronously remove stale `"online-users"` channel instances via `supabase.removeChannel()`, preventing event listener stacking and duplicate query storms.

8. [Issue #008: Multi-Tab Presence Race Condition Fix](./2e823e1-2026-11-16-20-45-multi-tab-presence-race-fix.md)
   - **File**: `2e823e1-2026-11-16-20-45-multi-tab-presence-race-fix.md`
   - **Date & Time**: November 16, 2026 at 20:45 IST
   - **Git Commit**: `2e823e1` (`fix(presence): prevent multi-tab race condition overwriting presence to offline`)
   - **Topic**: Introduced multi-session awareness via Supabase Realtime in-memory presenceState and intra-browser localStorage tracking, ensuring background or closing tabs never overwrite an active session's online state in PostgreSQL.

9. [Issue #009: Logout RLS 401 Error via Premature Token Nullification Fix](./0bf5b9f-2026-11-17-08-15-logout-rls-token-nullification-fix.md)
   - **File**: `0bf5b9f-2026-11-17-08-15-logout-rls-token-nullification-fix.md`
   - **Date & Time**: November 17, 2026 at 08:15 IST
   - **Git Commit**: `0bf5b9f` (`fix(presence): prevent logout RLS 401 error by awaiting presence update before token wipe`)
   - **Topic**: Re-ordered logout teardown to await `reportPresenceDb(false)` before clearing authentication credentials, eliminating HTTP 401 RLS errors and redundant sign-out updates.

10. [Issue #010: Database Offline CDC Event Swallowed by Stale In-Memory Presence Fix](./b8cb47d-2026-11-17-10-55-stale-presence-cdc-override-fix.md)
    - **File**: `b8cb47d-2026-11-17-10-55-stale-presence-cdc-override-fix.md`
    - **Date & Time**: November 17, 2026 at 10:55 IST
    - **Git Commit**: `b8cb47d` (`fix(presence): reconcile Postgres CDC offline updates with in-memory presence (UP-05)`)
    - **Topic**: Reconciled PostgreSQL CDC offline events with in-memory Phoenix presence using temporal timestamp checks, eliminating 15–30 second presence ghosting on tab close and initial chat open.

11. [Issue #011: Expired JWT on Tab Unload Beacon (sendBeaconOffline) Fix](./a30e19e-2026-11-17-11-25-unload-beacon-expired-jwt-fix.md)
    - **File**: `a30e19e-2026-11-17-11-25-unload-beacon-expired-jwt-fix.md`
    - **Date & Time**: November 17, 2026 at 11:25 IST
    - **Git Commit**: `a30e19e` (`fix(auth): prevent expired JWT on unload beacon via cross-tab token sync and sleep detection (UP-06)`)
    - **Topic**: Prevented unload beacon HTTP 401 errors using cross-tab localStorage token sharing, OS sleep/wake detection in the 25s watchdog, proactive 10-minute expiry buffer, and native onIdTokenChanged synchronization.

12. [Issue #012: Callee Supabase call-signal Event Envelope Mismatch Fix](./be7f103-2026-11-17-12-55-callee-supabase-envelope-mismatch-fix.md)
    - **File**: `be7f103-2026-11-17-12-55-callee-supabase-envelope-mismatch-fix.md`
    - **Date & Time**: November 17, 2026 at 12:55 IST
    - **Git Commit**: `be7f103` (`fix(webrtc): fix callee Supabase call-signal event envelope mismatch (SC-01)`)
    - **Topic**: Normalized Supabase Realtime broadcast message payload unpacking in acceptCall, enabling instantaneous (<50ms) callee call teardown on caller hangup over WebSocket.

13. [Issue #013: Zombie Ringing Call Cancellation Fix (Dual-Path Signal)](./68a0f87-2026-11-17-17-36-zombie-call-cancellation-fix.md)
    - **File**: `68a0f87-2026-11-17-17-36-zombie-call-cancellation-fix.md`
    - **Date & Time**: November 17, 2026 at 17:36 IST
    - **Git Commit**: `68a0f87` (`fix(webrtc): prevent zombie ringing on caller cancellation via dual-path signal (SC-02)`)
    - **Topic**: Prevented callee from ringing indefinitely on caller cancellation using dual-path cancellation signal (direct Supabase broadcast to user-call and Firestore query removal detection), background push notification dismissal, and channel leak prevention.

14. [Issue #014: Busy State Guard & Ongoing Call Protection Fix](./533a6e3-2026-11-17-18-04-busy-state-guard-fix.md)
    - **File**: `533a6e3-2026-11-17-18-04-busy-state-guard-fix.md`
    - **Date & Time**: November 17, 2026 at 18:04 IST
    - **Git Commit**: `533a6e3` (`fix(webrtc): add busy state guard to prevent incoming calls from destroying active calls (SC-03)`)
    - **Topic**: Prevented incoming third-party calls from hijacking UI and destroying active ongoing calls by introducing busy state detection, auto-decline with "busy" reason over Supabase/Firestore, caller busy feedback, and deduplicated logging.

15. [Issue #015: Prevent Ghost Ringing Call on Early Cancellation During ICE Gathering](./e6103e6-2026-11-17-18-31-ice-gathering-cancel-ghost-call-fix.md)
    - **File**: `e6103e6-2026-11-17-18-31-ice-gathering-cancel-ghost-call-fix.md`
    - **Date & Time**: November 17, 2026 at 18:31 IST
    - **Git Commit**: `e6103e6` (`fix(webrtc): prevent ghost ringing call on early cancellation during ICE gathering (SC-04)`)
    - **Topic**: Prevented early caller cancellation from spawning ghost ringing calls on callee devices by introducing early-abort ICE promise resolution, top-level ID initialization, and in-flight cancellation checkpoints before Firestore/Supabase dispatch.

16. [Issue #016: Firestore Security Rule Status Mismatch for 'busy' Fix](./ad7db18-2026-11-17-19-10-firestore-rules-busy-status-mismatch-fix.md)
    - **File**: `ad7db18-2026-11-17-19-10-firestore-rules-busy-status-mismatch-fix.md`
    - **Date & Time**: November 17, 2026 at 19:10 IST
    - **Git Commit**: `ad7db18` (`fix(firestore): allow 'busy' call status transition in security rules and webrtc engine (SC-05)`)
    - **Topic**: Synchronized Cloud Firestore Security Rules and WebRTC client engine to authorize the 'busy' call status transition for callees, preventing PERMISSION_DENIED errors and ensuring fallback parity for caller busy notifications.

17. [Issue #017: Simultaneous Calls State Overwrite & Stale Ringing Call Pruning Fix](./f5b66c5-2026-11-17-19-38-simultaneous-calls-stale-pruning-fix.md)
    - **File**: `f5b66c5-2026-11-17-19-38-simultaneous-calls-stale-pruning-fix.md`
    - **Date & Time**: November 17, 2026 at 19:38 IST
    - **Git Commit**: `f5b66c5` (`fix(webrtc): prevent callee state overwrite on simultaneous calls with stale call pruning and ring watchdog (SC-06)`)
    - **Topic**: Prevented callee state corruption and ghost ringing on simultaneous and stale calls by introducing >45s stale call pruning, atomic busy serialization, and synchronized 45-second caller and callee ringing timeout watchdogs.

18. [Issue #018: AudioContext 6-Limit Hardware Exhaustion Fix](./c790f05-2026-11-20-21-49-audiocontext-limit-exhaustion-fix.md)
    - **File**: `c790f05-2026-11-20-21-49-audiocontext-limit-exhaustion-fix.md`
    - **Date & Time**: November 20, 2026 at 21:49 IST
    - **Git Commit**: `c790f05` (`fix(audio): prevent AudioContext 6-limit hardware exhaustion via shared singleton context (SC-07)`)
    - **Topic**: Replaced unmanaged per-message and per-ringtone AudioContext allocations with a shared singleton context manager, automatic user gesture unlock, Web Audio node graph cleanup on completion, and immediate in-flight tone cutoff.

19. [Issue #019: Supabase Realtime WebSocket Channel Leaks Fix](./dcc2b02-2026-11-20-21-59-supabase-channel-leaks-fix.md)
    - **File**: `dcc2b02-2026-11-20-21-59-supabase-channel-leaks-fix.md`
    - **Date & Time**: November 20, 2026 at 21:59 IST
    - **Git Commit**: `dcc2b02` (`fix(webrtc): prevent Supabase Realtime channel leaks via safe transient broadcast cleanup (SC-08)`)
    - **Topic**: Prevented WebSocket channel leaks across WebRTC signaling and incoming call listeners through safe transient broadcast tracking, multi-state error/timeout teardown, and defensive synchronous unsubscriptions.

20. [Issue #020: Unhandled Callee Media Permission Rejection Fix](./a16d593-2026-11-21-11-58-callee-media-permission-rejection-fix.md)
    - **File**: `a16d593-2026-11-21-11-58-callee-media-permission-rejection-fix.md`
    - **Date & Time**: November 21, 2026 at 11:58 IST
    - **Git Commits**: `a16d593` (`fix(webrtc): notify caller immediately when callee media permission is rejected (SC-09)`), `660dbaa` (`fix(webrtc): patch decline broadcast flush, query removal guard, and camera fallback UI (SC-09)`), and `f1534bf` ([`f1534bf-2026-11-21-15-44-sc09-call-id-clearing-and-self-transition-tracking.md`](./f1534bf-2026-11-21-15-44-sc09-call-id-clearing-and-self-transition-tracking.md))
    - **Topic**: Prevented caller hanging on callee media permission denial via instant dual-signaling rejection with 'media-failed' reason, dual mid-prompt cancellation guards, callee-only audio fallback with UI synchronization, deferred incoming call ID clearing, explicit self-transition tracking to protect against false query removal cancels, and deduplicated chat logging.

21. [Issue #021: Missing ICE / Peer Connection Disconnect Listeners Fix](./ff85401-2026-11-28-09-56-ice-connection-disconnect-listeners-fix.md)
    - **File**: `ff85401-2026-11-28-09-56-ice-connection-disconnect-listeners-fix.md`
    - **Date & Time**: November 28, 2026 at 09:56 IST
    - **Git Commit**: `ff85401` (`fix(webrtc): add ICE and peer connection disconnect listeners with recovery grace period (SC-10)`)
    - **Topic**: Prevented users from becoming trapped with frozen video and ticking timers on network drop or ICE failure by attaching connection and ICE state listeners, a 5-second reconnection grace period with dual-state health verification, and offline-safe synchronous teardown with dedicated UI toasts.

22. [Issue #022: Screen Share Media Tracks Not Stopped on End Fix](./e29c9b4-2026-11-28-10-17-screen-share-track-cleanup-fix.md)
    - **File**: `e29c9b4-2026-11-28-10-17-screen-share-track-cleanup-fix.md`
    - **Date & Time**: November 28, 2026 at 10:17 IST
    - **Git Commit**: `e29c9b4` (`fix(webrtc): stop screen share tracks on toggle off and call cleanup (SC-11)`)
    - **Topic**: Eliminated leaked desktop screen-capture tracks and persistent OS recording indicators by tracking `screenStream` inside the WebRTC engine, stopping all capture tracks on manual toggle off, native browser stop, hangup, and cleanup, guarding against mid-picker call cancellation and unsupported browsers, and synchronizing Call Room controls.

23. [Issue #023: E2EE Vault Lock Gate, Zero-Knowledge Recovery Key, Verified Key Reset & Per-Conversation Key Cache](./4cf63d4-2026-11-28-15-27-e2ee-vault-lock-recovery-key-and-key-continuity-fix.md)
    - **File**: `4cf63d4-2026-11-28-15-27-e2ee-vault-lock-recovery-key-and-key-continuity-fix.md`
    - **Date & Time**: November 28, 2026 at 15:27 IST
    - **Git Commit**: `4cf63d4` (`fix(e2ee): enforce zero-knowledge vault lock, recovery key, verified reset, and per-conv key cache`)
    - **Topic**: Fixed silent PIN bypass, raw ciphertext exposure, key overwrite hazards, and missing recovery options by enforcing a full-screen Key Vault Lock Screen, migrating wrapped keys to owner-only `users/{uid}/private/vault` (`v: 2` salt/IV/iterations + `deleteField()` cleanup), adding optional/rotatable Crockford Base32 Recovery Keys, identity-verified Key Reset (with Google PWA redirect resume & `publicKeyHistory` continuity), per-conversation `Map` key caching, zero-knowledge encrypted `lastMsg` previews, and updated `firestore.rules` (deployed live to `fir-chatwave-4-supa`).
