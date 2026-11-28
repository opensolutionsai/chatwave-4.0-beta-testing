// ChatWave 4.0 Hybrid WebRTC Engine (Firebase Firestore + Supabase Realtime Signaling)
// Based on NexCall WebRTC & P2P Engine with Dual-Engine Signaling

import {
  collection,
  doc,
  setDoc,
  getDoc,
  updateDoc,
  onSnapshot,
  serverTimestamp
} from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";

// STUN configuration
const peerConfiguration = {
  iceServers: [
    {
      urls: [
        'stun:stun.l.google.com:19302',
        'stun:stun1.l.google.com:19302',
        'stun:stun2.l.google.com:19302'
      ],
    },
  ],
  iceCandidatePoolSize: 10,
};

// Database references injected via initWebRTC
let db = null;
let supabase = null;

// State variables
let localStream = null;
let screenStream = null;
let remoteStream = null;
let peerConnection = null;
let currentCallId = null;
let currentCalleeId = null;
let isCallAnswered = false;
let isCallStarting = false;
let activeStartingCallId = null;
let cancelIceGathering = null;
let dialingTimeout = null;
let dataChannel = null;
let activeCallChannel = null;

// ── ICE & CONNECTION STATE MONITORING (SC-10) ────────────────────────
let iceDisconnectTimer = null;
let isTearingDownConnection = false;

// ── SELF-TRANSITIONED CALL TRACKER (SC-09 REGRESSION FIX) ────────────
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

// ── TRANSIENT REALTIME CHANNEL TRACKER (SC-08) ───────────────────────
const pendingTransientChannels = new Set();

/**
 * Safely creates a transient Supabase channel, subscribes, broadcasts a message,
 * and guarantees the channel is removed from Supabase Realtime in all scenarios
 * (SUBSCRIBED, TIMED_OUT, CHANNEL_ERROR, CLOSED, or safety timeout).
 */
function safeBroadcastAndRemove(channelName, event, payload, timeoutMs = 2500) {
  if (!supabase) return Promise.resolve();
  return new Promise((resolve) => {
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
        resolve();
      };

      // Hard fallback safety timer ensures channel is NEVER leaked
      const safetyTimer = setTimeout(() => {
        cleanup();
      }, timeoutMs);

      channel.subscribe((status) => {
        if (status === 'SUBSCRIBED') {
          channel.__isFlushing = true;
          try {
            channel.send({
              type: 'broadcast',
              event: event,
              payload: payload
            });
          } catch (e) {
            console.warn(`[WebRTC] Failed to send broadcast on ${channelName}:`, e);
          }
          // Resolve after a 100ms window so WebSocket transport buffer sends, then cleanup after 500ms
          setTimeout(() => {
            resolve();
          }, 100);
          setTimeout(cleanup, 500);
        } else if (status === 'CHANNEL_ERROR' || status === 'TIMED_OUT' || status === 'CLOSED') {
          console.warn(`[WebRTC] Transient channel ${channelName} subscription ended with status: ${status}`);
          cleanup();
        }
      });
    } catch (err) {
      console.error(`[WebRTC] safeBroadcastAndRemove error on ${channelName}:`, err);
      resolve();
    }
  });
}

// Firebase listeners for cleanup
let callDocListener = null;

// Callbacks to UI (app.js)
let uiCallbacks = {
  onCallAccepted: () => { },
  onCallEnded: () => { },
  onRemoteStream: () => { },
  onChatMessage: () => { },
  onError: () => { }
};

/**
 * Initialize WebRTC with Firestore & Supabase instances
 */
export function initWebRTC(instances) {
  db = instances.db;
  supabase = instances.supabase;
}

/**
 * Register UI callback handlers
 */
export function registerCallbacks(callbacks) {
  uiCallbacks = { ...uiCallbacks, ...callbacks };
}

/**
 * Initialize WebRTC connection with local camera and microphone
 */
async function initializeMedia(callType = "video", allowAudioFallback = false) {
  try {
    localStream = await navigator.mediaDevices.getUserMedia({
      video: callType === "video" ? { width: { ideal: 1280 }, height: { ideal: 720 }, facingMode: "user" } : false,
      audio: { echoCancellation: true, noiseSuppression: true }
    });
    remoteStream = new MediaStream();
    return { localStream, remoteStream, fallbackAudioOnly: false };
  } catch (err) {
    // If video was requested and fallback is explicitly allowed (callee only), attempt audio-only if camera hardware is missing
    if (callType === "video" && allowAudioFallback && err.name === "NotFoundError") {
      try {
        console.warn("[WebRTC] Video capture failed (no camera found), falling back to audio-only:", err);
        localStream = await navigator.mediaDevices.getUserMedia({
          video: false,
          audio: { echoCancellation: true, noiseSuppression: true }
        });
        remoteStream = new MediaStream();
        return { localStream, remoteStream, fallbackAudioOnly: true };
      } catch (audioErr) {
        console.error("Audio fallback also failed:", audioErr);
        err = audioErr;
      }
    }
    console.error("Error accessing media devices:", err);
    throw err;
  }
}

function clearDisconnectTimer() {
  if (iceDisconnectTimer) {
    clearTimeout(iceDisconnectTimer);
    iceDisconnectTimer = null;
  }
}

function handleConnectionRecovery() {
  const connState = peerConnection?.connectionState;
  const iceState = peerConnection?.iceConnectionState;
  // Only cancel the grace timer when both connection and ICE states are in healthy state
  const isHealthy = (!connState || connState === "connected") &&
                    (!iceState || iceState === "connected" || iceState === "completed");
  if (isHealthy && iceDisconnectTimer) {
    console.log("[WebRTC] Peer connection re-established. Disconnect grace timer cancelled.");
    clearDisconnectTimer();
  }
}

function handleConnectionDisconnectPending() {
  if (iceDisconnectTimer || isTearingDownConnection || isCallStarting || !currentCallId) return;
  console.warn("[WebRTC] Peer connection reported disconnected. Arming 5s reconnection grace period...");
  iceDisconnectTimer = setTimeout(() => {
    iceDisconnectTimer = null;
    if (!currentCallId || isTearingDownConnection) return;
    const connState = peerConnection?.connectionState;
    const iceState = peerConnection?.iceConnectionState;
    const isStillDisconnected =
      connState === "disconnected" || connState === "failed" ||
      iceState === "disconnected" || iceState === "failed";
    if (isStillDisconnected) {
      console.warn("[WebRTC] Disconnect grace period expired without recovery. Tearing down call.");
      handleConnectionTermination("disconnected");
    }
  }, 5000);
}

function handleConnectionTermination(reason = "disconnected") {
  clearDisconnectTimer();
  if (!currentCallId || isTearingDownConnection || isCallStarting) return;
  isTearingDownConnection = true;
  console.warn(`[WebRTC] Peer connection terminated with reason '${reason}'. Initiating teardown.`);

  const callIdToEnd = currentCallId;
  const channelToNotify = activeCallChannel;

  // 1. Detach callDocListener first so our own status:"ended" write never self-triggers onCallEnded("ended")
  if (callDocListener) {
    callDocListener();
    callDocListener = null;
  }

  // 2. Best-effort Supabase hangup broadcast (detached from cleanUpCall so the frame can flush)
  if (supabase && channelToNotify) {
    activeCallChannel = null;
    try {
      channelToNotify.send({
        type: 'broadcast',
        event: 'call-signal',
        payload: { type: 'hangup' }
      });
    } catch (_) {}
    setTimeout(() => {
      try { channelToNotify.unsubscribe(); } catch (_) {}
      supabase.removeChannel(channelToNotify).catch(() => {});
    }, 300);
  }

  // 3. Fire-and-forget Firestore update (never await while offline with persistentLocalCache)
  if (db && callIdToEnd) {
    updateDoc(doc(db, "calls", callIdToEnd), { status: "ended" }).catch((err) => {
      console.warn("[WebRTC] Firestore end update failed during connection teardown:", err);
    });
  }

  // 4. Immediately tear down local media/PeerConnection and notify UI exactly once
  cleanUpCall();
  uiCallbacks.onCallEnded(reason);
}

function handleConnectionStateChange(state) {
  if (!state || state === "closed" || state === "new" || isCallStarting) return;

  if (state === "connected") {
    handleConnectionRecovery();
  } else if (state === "disconnected") {
    handleConnectionDisconnectPending();
  } else if (state === "failed") {
    handleConnectionTermination("failed");
  }
}

function handleIceConnectionStateChange(iceState) {
  if (!iceState || iceState === "closed" || iceState === "new" || isCallStarting) return;

  if (iceState === "connected" || iceState === "completed") {
    handleConnectionRecovery();
  } else if (iceState === "disconnected") {
    handleConnectionDisconnectPending();
  } else if (iceState === "failed") {
    handleConnectionTermination("failed");
  }
}

/**
 * Setup RTCPeerConnection and add local tracks
 */
function setupPeerConnection() {
  peerConnection = new RTCPeerConnection(peerConfiguration);

  // Add local tracks to peer connection
  if (localStream) {
    localStream.getTracks().forEach((track) => {
      peerConnection.addTrack(track, localStream);
    });
  }

  // Listen for remote tracks
  peerConnection.ontrack = (event) => {
    if (event.streams && event.streams[0]) {
      event.streams[0].getTracks().forEach((track) => {
        remoteStream.addTrack(track);
      });
    } else if (event.track) {
      remoteStream.addTrack(event.track);
    }
    uiCallbacks.onRemoteStream(remoteStream);
  };

  // Listen for connection state changes (SC-10)
  peerConnection.onconnectionstatechange = () => {
    const state = peerConnection?.connectionState;
    console.log(`[WebRTC] connectionState changed: ${state}`);
    handleConnectionStateChange(state);
  };

  // Listen for ICE connection state changes (SC-10)
  peerConnection.oniceconnectionstatechange = () => {
    const iceState = peerConnection?.iceConnectionState;
    console.log(`[WebRTC] iceConnectionState changed: ${iceState}`);
    handleIceConnectionStateChange(iceState);
  };

  // Diagnostic logging for candidate errors
  peerConnection.onicecandidateerror = (event) => {
    console.warn(`[WebRTC] ICE candidate error: code=${event.errorCode}, text=${event.errorText}`);
  };
}

/**
 * Setup E2EE Data Channel for in-call data
 */
function setupDataChannel(channel) {
  channel.onmessage = (event) => {
    try {
      const messageData = JSON.parse(event.data);
      uiCallbacks.onChatMessage(messageData);
    } catch (err) {
      console.error("Failed to parse incoming chat message", err);
    }
  };
}

/**
 * Initiates an outgoing call using Dual Signaling (Firebase + Supabase)
 */
export async function startCall(callerUser, calleeUser, callType = "video") {
  // Create Call document reference in Firestore right at the top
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
    const media = await initializeMedia(callType, false);

    // Checkpoint 1: User may have cancelled while waiting for camera/mic permissions
    if (checkAborted()) {
      console.log("[WebRTC] Call aborted during media initialization");
      cleanUpCall();
      const abortErr = new Error("Call cancelled by user");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    setupPeerConnection();

    // Create Data Channel
    dataChannel = peerConnection.createDataChannel("chat");
    setupDataChannel(dataChannel);

    // Create SDP Offer
    const offerDescription = await peerConnection.createOffer();
    await peerConnection.setLocalDescription(offerDescription);

    // Checkpoint 2: User may have cancelled during SDP offer creation
    if (checkAborted() || !peerConnection) {
      console.log("[WebRTC] Call aborted during SDP offer creation");
      cleanUpCall();
      const abortErr = new Error("Call cancelled by user");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    // Wait for ICE candidate gathering to finish completely (Bulk ICE pattern from NexCall)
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
          if (peerConnection?.iceGatheringState === "complete") {
            done();
          }
        };

        peerConnection?.addEventListener("icegatheringstatechange", checkState);
        // Safety timeout of 2.5s
        const safetyTimeout = setTimeout(done, 2500);
      });
    }

    // Checkpoint 3: User may have cancelled during 2.5s ICE gathering
    if (checkAborted() || !peerConnection) {
      console.log("[WebRTC] Call aborted during ICE gathering");
      cleanUpCall();
      const abortErr = new Error("Call cancelled by user");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    const offer = {
      sdp: peerConnection.localDescription.sdp,
      type: peerConnection.localDescription.type,
    };

    const callPayload = {
      callId: currentCallId,
      callerId: callerUser.uid,
      callerName: callerUser.displayName || callerUser.name || callerUser.email?.split("@")[0] || "User",
      callerEmail: callerUser.email || "",
      callerPhotoURL: callerUser.photoURL || "",
      calleeId: calleeUser.id || calleeUser.uid,
      calleeName: calleeUser.name || calleeUser.displayName || calleeUser.email?.split("@")[0] || "User",
      calleeEmail: calleeUser.email || "",
      offer: offer,
      status: "ringing",
      callType: callType,
      createdAt: serverTimestamp()
    };

    // 1. Write Call metadata to Firestore RTDB
    await setDoc(callRef, callPayload);

    // Checkpoint 4: User may have cancelled while Firestore write was resolving
    if (checkAborted()) {
      console.log("[WebRTC] Call aborted during Firestore write");
      updateDoc(callRef, { status: "ended" }).catch(() => {});
      cleanUpCall();
      const abortErr = new Error("Call cancelled by user");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    isCallStarting = false;
    activeStartingCallId = null;

    // 2. Broadcast call-invite over Supabase Realtime channel for zero-latency alert
    if (supabase) {
      if (activeCallChannel) {
        try { activeCallChannel.unsubscribe(); } catch (_) {}
        supabase.removeChannel(activeCallChannel).catch(() => {});
        activeCallChannel = null;
      }

      activeCallChannel = supabase.channel(`call-session:${currentCallId}`, {
        config: { broadcast: { self: false } }
      });

      activeCallChannel
        .on('broadcast', { event: 'call-signal' }, async ({ payload }) => {
          if (!payload) return;
          if (payload.type === 'answer' && !peerConnection.currentRemoteDescription && payload.answer) {
            try {
              const answerDescription = new RTCSessionDescription(payload.answer);
              await peerConnection.setRemoteDescription(answerDescription);
              isCallAnswered = true;
              if (dialingTimeout) {
                clearTimeout(dialingTimeout);
                dialingTimeout = null;
              }
              uiCallbacks.onCallAccepted();
            } catch (e) {
              console.warn("Supabase answer error:", e);
            }
          }
          if (payload.type === 'hangup' || payload.type === 'decline') {
            cleanUpCall();
            const endReason = payload.type === 'decline' ? (payload.reason || 'declined') : 'ended';
            uiCallbacks.onCallEnded(endReason);
          }
        })
        .subscribe();

      // Broadcast to callee's personal notification channel safely (SC-08)
      safeBroadcastAndRemove(
        `user-call:${calleeUser.id || calleeUser.uid}`,
        'incoming-call',
        {
          ...callPayload,
          createdAt: Date.now()
        }
      );
    }

    // 3. Listen to changes in the Firestore call document (waiting for answers or hang up)
    callDocListener = onSnapshot(callRef, async (snapshot) => {
      const data = snapshot.data();
      if (!data) return;

      // Handle call accepted
      if (data.status === "accepted" && !peerConnection?.currentRemoteDescription && data.answer) {
        try {
          const answerDescription = new RTCSessionDescription(data.answer);
          await peerConnection.setRemoteDescription(answerDescription);
          isCallAnswered = true;
          if (dialingTimeout) {
            clearTimeout(dialingTimeout);
            dialingTimeout = null;
          }
          uiCallbacks.onCallAccepted();
        } catch (e) {
          console.warn("Firestore answer error:", e);
        }
      }

      // Handle call rejected/declined/busy
      if (data.status === "declined" || data.status === "ended" || data.status === "busy") {
        cleanUpCall();
        const endReason = data.status === "busy"
          ? "busy"
          : (data.status === "declined" ? (data.reason || 'declined') : data.status);
        uiCallbacks.onCallEnded(endReason);
      }
    });

    if (dialingTimeout) {
      clearTimeout(dialingTimeout);
      dialingTimeout = null;
    }
    const thisStartingCallId = currentCallId;
    dialingTimeout = setTimeout(async () => {
      if (currentCallId === thisStartingCallId && !isCallAnswered) {
        console.log(`[WebRTC] Outgoing call ${thisStartingCallId} timed out after 45s without answer.`);
        await hangUpCall();
        uiCallbacks.onCallEnded("timeout");
      }
    }, 45000);

    return currentCallId;
  } catch (err) {
    if (err.name === 'AbortError' || err.message === 'Call cancelled by user') {
      cleanUpCall();
      throw err;
    }
    console.error("Error starting call:", err);
    cleanUpCall();
    throw err;
  }
}

/**
 * Accepts an incoming call using Dual Signaling (Firebase + Supabase)
 */
export async function acceptCall(callId, currentUserId) {
  const callIdToReject = callId;
  try {
    currentCallId = callId;

    const callRef = doc(db, "calls", callId);
    const callDoc = await getDoc(callRef);
    if (!callDoc.exists()) throw new Error("Call session not found.");

    const callData = callDoc.data();
    const callType = callData.callType || "video";

    const media = await initializeMedia(callType, true);

    // Checkpoint: Did caller cancel while permission prompt was open?
    if (currentCallId !== callIdToReject) {
      console.log("[WebRTC] Call was cancelled by caller while waiting for media permissions");
      if (localStream) {
        localStream.getTracks().forEach(t => t.stop());
        localStream = null;
      }
      const abortErr = new Error("Call was cancelled by caller");
      abortErr.name = "AbortError";
      throw abortErr;
    }

    isCallAnswered = true;
    setupPeerConnection();

    // Listen for Data Channel from caller
    peerConnection.ondatachannel = (event) => {
      dataChannel = event.channel;
      setupDataChannel(dataChannel);
    };

    // Set Remote description to Caller's Offer
    const offerDescription = new RTCSessionDescription(callData.offer);
    await peerConnection.setRemoteDescription(offerDescription);

    // Allow audio-only fallback callees (no webcam) in video calls to transmit screen share
    if (media.fallbackAudioOnly && typeof peerConnection.getTransceivers === "function") {
      const videoTransceiver = peerConnection.getTransceivers().find(
        t => t.receiver?.track?.kind === "video"
      );
      if (videoTransceiver && videoTransceiver.direction === "recvonly") {
        videoTransceiver.direction = "sendrecv";
      }
    }

    // Create SDP Answer
    const answerDescription = await peerConnection.createAnswer();
    await peerConnection.setLocalDescription(answerDescription);

    // Wait for ICE candidate gathering to finish completely (Bulk ICE)
    if (peerConnection.iceGatheringState !== "complete") {
      await new Promise((resolve) => {
        const checkState = () => {
          if (peerConnection.iceGatheringState === "complete") {
            peerConnection.removeEventListener("icegatheringstatechange", checkState);
            resolve();
          }
        };
        peerConnection.addEventListener("icegatheringstatechange", checkState);
        setTimeout(() => {
          peerConnection.removeEventListener("icegatheringstatechange", checkState);
          resolve();
        }, 2500);
      });
    }

    const answer = {
      sdp: peerConnection.localDescription.sdp,
      type: peerConnection.localDescription.type,
    };

    // 1. Write answer and status back to Firestore call document
    markSelfTransitioned(callId);
    await updateDoc(callRef, {
      answer: answer,
      status: "accepted"
    });

    // 2. Broadcast answer over Supabase Realtime channel
    if (supabase) {
      if (activeCallChannel && activeCallChannel.topic !== `realtime:call-session:${callId}`) {
        try { activeCallChannel.unsubscribe(); } catch (_) {}
        supabase.removeChannel(activeCallChannel).catch(() => {});
        activeCallChannel = null;
      }
      if (!activeCallChannel) {
        activeCallChannel = supabase.channel(`call-session:${callId}`, {
          config: { broadcast: { self: false } }
        });
      }
      activeCallChannel
        .on('broadcast', { event: 'call-signal' }, (event) => {
          const payload = event?.payload || event;
          if (!payload) return;
          if (payload.type === 'hangup' || payload.type === 'decline') {
            cleanUpCall();
            const endReason = payload.type === 'decline' ? (payload.reason || 'declined') : 'ended';
            uiCallbacks.onCallEnded(endReason);
          }
        })
        .subscribe((status) => {
          if (status === 'SUBSCRIBED') {
            activeCallChannel.send({
              type: 'broadcast',
              event: 'call-signal',
              payload: { type: 'answer', answer }
            });
          }
        });
    }

    // 3. Listen to changes in the call document (listening for hang up)
    callDocListener = onSnapshot(callRef, (snapshot) => {
      const data = snapshot.data();
      if (!data) return;

      if (data.status === "ended") {
        cleanUpCall();
        uiCallbacks.onCallEnded("ended");
      }
    });

    return {
      localStream,
      remoteStream,
      callType,
      fallbackAudioOnly: Boolean(media?.fallbackAudioOnly),
      callerPhotoURL: callData.callerPhotoURL || null,
      callerName: callData.callerName || "User"
    };
  } catch (err) {
    console.error("Error accepting call:", err);
    const alreadyReplacedOrCleaned = (currentCallId !== callIdToReject);
    let wasCancelledByCaller = alreadyReplacedOrCleaned;

    if (!wasCancelledByCaller && callIdToReject) {
      try {
        const snap = await getDoc(doc(db, "calls", callIdToReject));
        if (!snap.exists() || snap.data()?.status !== "ringing") {
          wasCancelledByCaller = true;
        }
      } catch (_) {}
    }

    // 1. Only decline if the call is still active and ringing
    if (callIdToReject && !wasCancelledByCaller && err.name !== "AbortError") {
      const isMediaErr = ["NotAllowedError", "PermissionDeniedError", "NotFoundError", "NotReadableError", "OverconstrainedError"].includes(err.name);
      await declineCall(callIdToReject, isMediaErr ? "media-failed" : "declined").catch((e) => {
        console.warn("[WebRTC] declineCall failed in acceptCall catch:", e);
      });
    }

    // 2. Clean up local state/tracks unless another call/handler already cleaned it up
    if (!alreadyReplacedOrCleaned) {
      cleanUpCall();
    }

    // 3. Convert cancelled-mid-prompt errors to AbortError so app.js won't toast or kill a newer call
    if (wasCancelledByCaller && err.name !== "AbortError") {
      const abortErr = new Error("Call was cancelled by caller");
      abortErr.name = "AbortError";
      abortErr.needsUIClose = !alreadyReplacedOrCleaned;
      throw abortErr;
    }

    throw err;
  }
}

/**
 * Declines an incoming call
 */
export async function declineCall(callId, reason = "declined") {
  try {
    if (supabase) {
      if (activeCallChannel && activeCallChannel.topic === `realtime:call-session:${callId}`) {
        try {
          activeCallChannel.send({
            type: 'broadcast',
            event: 'call-signal',
            payload: { type: 'decline', reason }
          });
        } catch (e) {
          console.warn("[WebRTC] Failed to send decline on activeCallChannel:", e);
        }
      } else {
        await safeBroadcastAndRemove(
          `call-session:${callId}`,
          'call-signal',
          { type: 'decline', reason }
        );
      }
    }
    const callRef = doc(db, "calls", callId);
    const updatePayload = {
      status: reason === "busy" ? "busy" : "declined"
    };
    if (reason && reason !== "declined") {
      updatePayload.reason = reason;
    }
    markSelfTransitioned(callId);
    await updateDoc(callRef, updatePayload);
  } catch (err) {
    console.error("Error declining call:", err);
  }
}

/**
 * Cancels or terminates the active call
 */
export async function hangUpCall(duration = null) {
  stopScreenShareTracks();
  if (dialingTimeout) {
    clearTimeout(dialingTimeout);
    dialingTimeout = null;
  }
  // If ICE gathering or setup is in progress, trip the cancel trigger immediately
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
  const callIdToCancel = currentCallId;
  const calleeIdToNotify = currentCalleeId;
  const wasAnswered = isCallAnswered;

  try {
    if (supabase && activeCallChannel) {
      activeCallChannel.send({
        type: 'broadcast',
        event: 'call-signal',
        payload: { type: 'hangup' }
      });
    }

    // If caller cancels while call is still ringing, notify callee directly (SC-08)
    if (supabase && !wasAnswered && calleeIdToNotify) {
      safeBroadcastAndRemove(
        `user-call:${calleeIdToNotify}`,
        'call-cancelled',
        { callId: callIdToCancel }
      );
    }

    const callRef = doc(db, "calls", callIdToCancel);
    const updates = { status: "ended" };
    if (duration !== null) {
      updates.duration = duration;
    }
    await updateDoc(callRef, updates);
  } catch (err) {
    console.error("Error hanging up call:", err);
  } finally {
    cleanUpCall();
  }
}

/**
 * Mutes or unmutes local microphone track
 */
export function toggleAudio(mute) {
  if (localStream) {
    localStream.getAudioTracks().forEach(track => {
      track.enabled = !mute;
    });
  }
}

/**
 * Enables or disables local camera feed
 */
export function toggleVideo(disable) {
  if (localStream) {
    const videoTracks = localStream.getVideoTracks();
    if (!videoTracks || videoTracks.length === 0) return;
    videoTracks.forEach(track => {
      track.enabled = !disable;
    });
  }
}

/**
 * Stops all tracks on any MediaStream and clears onended handlers
 */
function stopStreamTracks(stream) {
  if (!stream) return;
  stream.getTracks().forEach((track) => {
    try {
      track.onended = null;
      track.stop();
    } catch (_) {}
  });
}

/**
 * Stops all tracks on the active screen-share stream and resets state
 */
function stopScreenShareTracks() {
  stopStreamTracks(screenStream);
  screenStream = null;
}

/**
 * Locates the video RTCRtpSender, falling back to video transceivers
 * (e.g. when local camera track is absent after SC-09 audio fallback)
 */
function findVideoSender(pc) {
  if (!pc) return null;
  const senders = pc.getSenders();
  const trackSender = senders.find(s => s.track && s.track.kind === 'video');
  if (trackSender) return trackSender;
  if (typeof pc.getTransceivers === "function") {
    const videoTransceiver = pc.getTransceivers().find(
      t => t.receiver?.track?.kind === 'video'
    );
    if (videoTransceiver?.sender) return videoTransceiver.sender;
  }
  return null;
}

/**
 * Screen Sharing Implementation (SC-11)
 */
export async function toggleScreenShare(enable, onStopCallback) {
  if (!enable) {
    try {
      if (peerConnection && peerConnection.signalingState !== "closed") {
        const videoTrack = localStream ? localStream.getVideoTracks()[0] : null;
        const sender = findVideoSender(peerConnection);
        if (sender) {
          await sender.replaceTrack(videoTrack || null);
        }
      }
    } catch (err) {
      console.warn("[WebRTC] Failed to revert video sender during screen share stop:", err);
    } finally {
      stopScreenShareTracks();
    }
    return null;
  }

  if (!peerConnection) {
    stopScreenShareTracks();
    return null;
  }

  const senderBefore = findVideoSender(peerConnection);
  if (!senderBefore) {
    console.warn("[WebRTC] Cannot start screen share: no video sender on peer connection.");
    return null;
  }

  if (!navigator.mediaDevices || typeof navigator.mediaDevices.getDisplayMedia !== "function") {
    throw new Error("Screen sharing is not supported on this browser/device");
  }

  const pcAtStart = peerConnection;
  const callIdAtStart = currentCallId;

  // Clean up any previously lingering screen stream before starting a new capture
  stopScreenShareTracks();

  try {
    const capturedStream = await navigator.mediaDevices.getDisplayMedia({
      video: true
    });

    // If call ended or switched while the browser screen-picker dialog was open
    if (!peerConnection || peerConnection !== pcAtStart || !currentCallId || currentCallId !== callIdAtStart) {
      console.warn("[WebRTC] Call ended while screen share picker was open; stopping captured tracks.");
      stopStreamTracks(capturedStream);
      return null;
    }

    const videoTrack = capturedStream.getVideoTracks()[0];
    if (!videoTrack) {
      stopStreamTracks(capturedStream);
      return null;
    }

    screenStream = capturedStream;

    const sender = findVideoSender(peerConnection);
    if (!sender) {
      stopScreenShareTracks();
      return null;
    }

    await sender.replaceTrack(videoTrack);

    // Automatically handle screen sharing stop button of the browser
    videoTrack.onended = () => {
      if (screenStream !== capturedStream) return;
      toggleScreenShare(false, onStopCallback)
        .catch((err) => console.warn("[WebRTC] Failed to revert screen share on track ended:", err))
        .finally(() => {
          if (onStopCallback) onStopCallback();
        });
    };

    return capturedStream;
  } catch (err) {
    stopScreenShareTracks();
    console.error("Screen share failed:", err);
    throw err;
  }
}

/**
 * Clean up local streams, peer connections, and listeners
 */
export function cleanUpCall() {
  clearDisconnectTimer();
  isTearingDownConnection = false;

  if (dialingTimeout) {
    clearTimeout(dialingTimeout);
    dialingTimeout = null;
  }
  if (cancelIceGathering) {
    cancelIceGathering();
    cancelIceGathering = null;
  }
  isCallStarting = false;
  activeStartingCallId = null;

  if (localStream) {
    localStream.getTracks().forEach(track => track.stop());
    localStream = null;
  }
  stopScreenShareTracks();
  remoteStream = null;

  if (peerConnection) {
    peerConnection.onconnectionstatechange = null;
    peerConnection.oniceconnectionstatechange = null;
    peerConnection.onicecandidateerror = null;
    peerConnection.ontrack = null;
    peerConnection.ondatachannel = null;
    peerConnection.close();
    peerConnection = null;
  }

  if (callDocListener) {
    callDocListener();
    callDocListener = null;
  }

  // Clean up any pending transient Realtime channels (SC-08)
  if (pendingTransientChannels.size > 0) {
    pendingTransientChannels.forEach((ch) => {
      if (ch.__isFlushing) return; // Allow in-flight broadcast frame to flush over WebSocket
      try { ch.unsubscribe(); } catch (_) {}
      if (supabase) {
        supabase.removeChannel(ch).catch(() => {});
      }
      pendingTransientChannels.delete(ch);
    });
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

  if (dataChannel) {
    dataChannel.close();
    dataChannel = null;
  }

  currentCallId = null;
  currentCalleeId = null;
  isCallAnswered = false;
}

/**
 * Returns the active local stream
 */
export function getLocalStream() {
  return localStream;
}
