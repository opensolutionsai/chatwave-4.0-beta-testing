import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-app.js";
import { getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword, signOut, onAuthStateChanged, onIdTokenChanged, sendEmailVerification, sendPasswordResetEmail, updateProfile, GoogleAuthProvider, signInWithPopup, deleteUser, EmailAuthProvider, reauthenticateWithCredential, reauthenticateWithPopup, reauthenticateWithRedirect, getRedirectResult } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-auth.js";
import { initializeFirestore, persistentLocalCache, doc, setDoc, getDoc, getDocFromServer, getDocs, updateDoc, deleteDoc, deleteField, collection, query, where, orderBy, onSnapshot, addDoc, serverTimestamp, writeBatch, limit, Timestamp, increment, arrayUnion, arrayRemove } from "https://www.gstatic.com/firebasejs/10.12.0/firebase-firestore.js";
import { createClient } from "https://cdn.jsdelivr.net/npm/@supabase/supabase-js@2/+esm";
import { createRealtimeAuth, usable } from "./realtime-auth.js";
import {
  initWebRTC,
  startCall as startWebRTCCall,
  acceptCall as acceptWebRTCCall,
  declineCall as declineWebRTCCall,
  hangUpCall as hangUpWebRTCCall,
  toggleAudio as toggleWebRTCAudio,
  toggleVideo as toggleWebRTCVideo,
  toggleScreenShare as toggleWebRTCScreenShare,
  getLocalStream,
  cleanUpCall,
  registerCallbacks,
  hasSelfTransitioned
} from "./webrtc.js";

const FB = initializeApp({
  apiKey: "AIzaSyB5LZyLk27DTdTn655mYWd1F3q2LkPs9_8",
  authDomain: "fir-chatwave-4-supa.firebaseapp.com",
  projectId: "fir-chatwave-4-supa",
  storageBucket: "fir-chatwave-4-supa.firebasestorage.app",
  messagingSenderId: "1099317711681",
  appId: "1:1099317711681:web:0c89f8fb2eb51bb47bc7c0"
});
const auth = getAuth(FB);
// Enable IndexedDB persistence so re-opening a chat costs 0 Firestore reads (served from cache)
const db = initializeFirestore(FB, { localCache: persistentLocalCache() });

// ── SUPABASE CLIENT (HYBRID PRESENCE & REALTIME) ──
const SUPABASE_URL = "https://cejtngzybawccjqlaabq.supabase.co";
const SUPABASE_ANON_KEY = "sb_publishable_JRfPBYe9BFV5VWKno1km5A_kfwoXyDZ";

// ── SYNCHRONOUS FIREBASE TOKEN CACHE & CROSS-TAB SYNC ──
let cachedFirebaseToken = null;
let cachedTokenExpMs = 0;
let tokenRefreshTimer = null;
let lastHeartbeatTick = Date.now();

function parseJwtExpMs(token) {
  if (!token || typeof token !== "string") return 0;
  try {
    const parts = token.split(".");
    if (parts.length !== 3) return 0;
    const payload = JSON.parse(atob(parts[1].replace(/-/g, "+").replace(/_/g, "/")));
    return (payload.exp || 0) * 1000;
  } catch {
    return 0;
  }
}

function isTokenFresh(token, bufferMs = 10 * 60 * 1000) {
  const expMs = parseJwtExpMs(token);
  return expMs > (Date.now() + bufferMs);
}

function saveTokenLocally(uid, token) {
  if (auth.currentUser?.uid !== uid || !usable(token, uid)) return;
  cachedFirebaseToken = token;
  cachedTokenExpMs = parseJwtExpMs(token);
  try {
    localStorage.setItem(`cw_jwt_${uid}`, JSON.stringify({
      token,
      exp: cachedTokenExpMs
    }));
  } catch {}
}

function getSynchronousToken(uid) {
  // 1. If in-memory token is valid (with 30s grace buffer), use it
  if (usable(cachedFirebaseToken, uid)) {
    return cachedFirebaseToken;
  }
  // 2. Try loading from cross-tab localStorage (another tab might have refreshed it)
  if (uid) {
    try {
      const raw = localStorage.getItem(`cw_jwt_${uid}`);
      if (raw) {
        const parsed = JSON.parse(raw);
        if (usable(parsed.token, uid)) {
          cachedFirebaseToken = parsed.token;
          cachedTokenExpMs = parsed.exp;
          return cachedFirebaseToken;
        }
      }
    } catch {}
  }
  return null;
}

async function getFirebaseToken(forceRefresh = false) {
  if (!auth.currentUser) {
    cachedFirebaseToken = null;
    cachedTokenExpMs = 0;
    return null;
  }

  // If not forcing refresh and in-memory token has >= 5 minutes remaining, reuse
  const user = auth.currentUser;
  if (!forceRefresh && usable(cachedFirebaseToken, user.uid, 300)) {
    return cachedFirebaseToken;
  }

  // Check cross-tab storage before forcing a network roundtrip
  if (!forceRefresh) {
    const synced = getSynchronousToken(auth.currentUser.uid);
    if (synced && isTokenFresh(synced, 5 * 60 * 1000)) {
      return synced;
    }
  }

  try {
    const token = await user.getIdToken(forceRefresh);
    if (auth.currentUser !== user || !usable(token, user.uid)) return null;
    saveTokenLocally(user.uid, token);
    return token;
  } catch (err) {
    console.warn("Could not retrieve Firebase ID token:", err);
    return auth.currentUser === user ? getSynchronousToken(user.uid) : null;
  }
}

// Storage and REST policies require the original Firebase audience.
const firebaseApi = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
  auth: {
    persistSession: false,
    autoRefreshToken: false,
  },
  accessToken: async () => {
    return (await getFirebaseToken(false)) ?? null;
  }
});

// Opt-in smoke test for existing users who would otherwise bypass the exchange.
// Never show raw errors, credentials, channel names, or user identifiers.
const testExchange = new URLSearchParams(location.search).get("test") === "jwt";
const testResults = new Map();
function reportTest(step, status) {
  if (!testExchange || !currentUser) return;
  let panel = document.getElementById("jwt-test-status");
  if (!panel) {
    panel = document.createElement("output");
    panel.id = "jwt-test-status";
    panel.style.cssText = "position:fixed;bottom:5rem;right:1rem;z-index:9999;padding:12px 16px;background:#101827;color:#fff;border:1px solid #818cf8;border-radius:10px;font:14px/1.6 system-ui;white-space:pre-line;pointer-events:none";
    document.body.append(panel);
  }
  testResults.set(step, status);
  panel.textContent = ["ChatWave JWT test", ...Array.from(testResults, pair => pair.join(" · "))].join("\n");
}

const realtimeAuth = createRealtimeAuth({
  forceExchange: testExchange,
  current: () => auth.currentUser,
  firebaseToken: () => getFirebaseToken(false),
  get storage() { try { return testExchange ? null : window.sessionStorage; } catch { return null; } },
  async exchange(raw) {
    const session = auth.currentUser;
    reportTest("Exchange", "Requesting");
    const response = await fetch(SUPABASE_URL + "/functions/v1/realtime-token", {
      method: "POST",
      headers: { apikey: SUPABASE_ANON_KEY, Authorization: "Bearer " + raw },
      signal: AbortSignal.timeout(12000),
      cache: "no-store"
    });
    if (session === auth.currentUser) reportTest("Exchange", "HTTP " + response.status);
    if (!response.ok) throw Error("Realtime authentication failed (" + response.status + ")");
    return (await response.json()).access_token;
  }
});
// Never join as anon while the vault is locked or the exchange is unavailable.
let supabase = null;
let realtimeTimer;
initWebRTC({ db, supabase });

function resetRealtime() {
  testResults.clear();
  document.getElementById("jwt-test-status")?.remove();
  clearInterval(realtimeTimer);
  realtimeAuth.clear();
  if (!supabase) return;
  const previous = supabase;
  presenceChannel = null;
  incomingUserCallChannel = null;
  isSubscribing = false;
  supabase = null;
  initWebRTC({ db, supabase });
  previous.removeAllChannels().catch(() => {}).finally(() => previous.realtime.disconnect());
}

function connectRealtime(user, seq) {
  let applied, busy = false, warned = false;
  const active = () => seq === activeAuthSessionSeq && auth.currentUser === user;
  async function sync() {
    if (!active() || busy || !navigator.onLine) return;
    busy = true;
    try {
      const jwt = await realtimeAuth.token();
      if (!active() || jwt === applied) return;
      reportTest("Token checks", "Passed");
      if (!supabase) {
        const client = createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
          accessToken: realtimeAuth.token,
          auth: { persistSession: false, autoRefreshToken: false }
        });
        await client.realtime.setAuth(jwt);
        if (!active()) return;
        supabase = client;
        initWebRTC({ db, supabase });
        startSupabasePresence();
        startRealtimeCalls(user.uid);
        window.dispatchEvent(new Event("cw-realtime-ready"));
      } else {
        await supabase.realtime.setAuth(jwt);
      }
      applied = jwt;
      warned = false;
    } catch {
      if (active()) reportTest("Token checks", "Failed · retry pending");
      if (active() && !warned) {
        console.warn("Realtime sign-in unavailable. Retrying while Firestore remains active.");
        warned = true;
      }
    } finally { busy = false; }
  }
  clearInterval(realtimeTimer);
  // The token cache keeps these local checks from invoking the function each minute.
  realtimeTimer = setInterval(sync, 60000);
  sync();
}

// Automatically sync Firebase SDK token refreshes across tabs & memory
onIdTokenChanged(auth, (user) => {
  if (user) {
    user.getIdToken().then(token => {
      saveTokenLocally(user.uid, token);
    }).catch(() => {});
  } else {
    cachedFirebaseToken = null;
    cachedTokenExpMs = 0;
  }
});



// ── STATE ──
let currentUser = null;
let currentConvId = null;
let currentConv = null;
let currentPeer = null;
let unsubMsgs = null;
let unsubConvs = null;
let unsubPeerPresence = null; // Firestore peer presence listener
let ctxMsgId = null;
let ctxMsgData = null;
let allConvs = [];
let swRegistration = null;
let totalUnread = 0;
let knownMsgIds = new Set();
let myClearedAt = null; // Firestore Timestamp — messages older than this are hidden for me
let myBlockedUsers = [];  // list of UIDs blocked by current user
let amIBlocked = false;   // true when the PEER has blocked ME (shadow-block mode)
let currentLinkPreview = null; // { url, title, description, image, domain } | null
let linkPreviewTimer = null;
let replyingTo = null;

// ── USER CACHE FOR FIRESTORE (Minimizes Reads) ──
const usersCache = new Map();

async function fetchUserCached(uid) {
  if (!uid) return null;
  if (usersCache.has(uid)) {
    return usersCache.get(uid);
  }
  try {
    const snap = await getDoc(doc(db, "users", uid));
    if (snap.exists()) {
      const data = snap.data();
      usersCache.set(uid, data);
      return data;
    }
  } catch (err) {
    console.warn("Failed to fetch user data for cache", err);
  }
  return null;
}

// ── E2EE CRYPTO & ZERO-KNOWLEDGE VAULT UTILITIES ──
const VAULT_KDF_ITERATIONS = 210000;
const LEGACY_KDF_ITERATIONS = 100000;
const CROCKFORD_ALPHABET = "0123456789ABCDEFGHJKMNPQRSTVWXYZ";
const PENDING_KEY_RESET_STORAGE = "cw_pending_key_reset";
const MAX_PIN_ATTEMPTS = 5;
const PIN_COOLDOWN_MS = 15000;

let myPrivateKey = null;
let myKeyId = null;
const myPrivateKeysById = new Map();        // keyId -> CryptoKey
const myPrivateKeyStringsById = new Map(); // keyId -> serialized JWK string
const convSharedKeysCache = new Map();     // convId -> Map<`${myKeyId}:${peerKeyId}`, CryptoKey>
let activeAuthSessionSeq = 0;

let currentVaultContext = {
  userDbData: null,
  vaultData: null,
  serverVerified: false,
  pendingResolve: null,
  mode: "unlock",            // "unlock" | "new-account" | "verified-reset" | "post-reset-setup"
  unlockedPrivKeyStr: null,
  unlockedKeyId: null,
  generatedRecoveryKey: null,
  recoveryKeyMode: "setup",  // "setup" | "settings-create" | "settings-rotate"
  recoverySettingsPin: null,
  wrongAttempts: 0,
  cooldownUntil: 0,
  cooldownTimer: null
};

// ── IN-APP PIN MODAL CONTROLLER (HARDENED FOR SETTINGS FLOWS) ──
let pinResolve = null;
let pinModalOptions = {};
let pinModalBusy = false;

window.askPin = (title, desc, options = {}) => {
  return new Promise((resolve) => {
    const modal = document.getElementById("pin-modal");
    document.getElementById("pin-title").textContent = title;
    document.getElementById("pin-desc").textContent = desc;
    const inp = document.getElementById("pin-input");
    const errEl = document.getElementById("pin-modal-err");
    const submitBtn = document.getElementById("pin-submit");
    const cancelBtn = document.getElementById("pin-cancel");

    inp.value = "";
    inp.disabled = false;
    if (submitBtn) submitBtn.disabled = false;
    if (cancelBtn) cancelBtn.disabled = false;
    if (errEl) {
      errEl.textContent = "";
      errEl.classList.add("hidden");
    }

    pinModalOptions = {
      minLength: options.minLength ?? 6,
      maxLength: options.maxLength ?? 6,
      verifyFn: typeof options.verifyFn === "function" ? options.verifyFn : null
    };
    inp.maxLength = pinModalOptions.maxLength;

    modal.classList.remove("hidden");
    const splash = document.getElementById("splash-screen");
    if (splash) splash.style.zIndex = "999";
    setTimeout(() => inp.focus(), 100);

    pinResolve = resolve;
  });
};

function setPinModalBusy(busy) {
  pinModalBusy = busy;
  const inp = document.getElementById("pin-input");
  const submitBtn = document.getElementById("pin-submit");
  const cancelBtn = document.getElementById("pin-cancel");
  if (inp) inp.disabled = busy;
  if (submitBtn) submitBtn.disabled = busy;
  if (cancelBtn) cancelBtn.disabled = busy;
}

function showPinModalError(msg) {
  const errEl = document.getElementById("pin-modal-err");
  if (!errEl) return;
  errEl.textContent = msg;
  errEl.classList.remove("hidden");
}

document.getElementById("pin-submit")?.addEventListener("click", async () => {
  if (pinModalBusy || !pinResolve) return;
  const inp = document.getElementById("pin-input");
  const val = (inp?.value || "").trim();
  const minLen = pinModalOptions.minLength || 6;

  if (!val || !/^\d+$/.test(val) || val.length < minLen) {
    showPinModalError(`Enter a valid ${minLen === 6 ? "6-digit" : `${minLen}-to-6 digit`} numeric PIN.`);
    inp?.focus();
    return;
  }

  if (pinModalOptions.verifyFn) {
    setPinModalBusy(true);
    try {
      const result = await pinModalOptions.verifyFn(val);
      const resolver = pinResolve;
      pinResolve = null;
      document.getElementById("pin-modal").classList.add("hidden");
      setPinModalBusy(false);
      resolver(result);
    } catch (err) {
      setPinModalBusy(false);
      showPinModalError(err?.message || "Incorrect PIN. Please try again.");
      if (inp) {
        inp.value = "";
        inp.focus();
      }
    }
    return;
  }

  const resolver = pinResolve;
  pinResolve = null;
  document.getElementById("pin-modal").classList.add("hidden");
  resolver(val);
});

document.getElementById("pin-cancel")?.addEventListener("click", () => {
  if (pinModalBusy) return;
  const resolver = pinResolve;
  pinResolve = null;
  document.getElementById("pin-modal").classList.add("hidden");
  if (resolver) resolver(null);
});

document.getElementById("pin-input")?.addEventListener("keydown", (e) => {
  if (e.key === "Enter") {
    e.preventDefault();
    document.getElementById("pin-submit")?.click();
  }
});

// ── CRYPTOGRAPHIC PRIMITIVES & CROCKFORD BASE32 ──
function uint8ToBase64(bytes) {
  let binary = "";
  const len = bytes.byteLength;
  const chunkSize = 8192;
  for (let i = 0; i < len; i += chunkSize) {
    const chunk = bytes.subarray(i, Math.min(i + chunkSize, len));
    binary += String.fromCharCode.apply(null, chunk);
  }
  return btoa(binary);
}

function base64ToUint8(base64) {
  const binary = atob(base64);
  const len = binary.length;
  const bytes = new Uint8Array(len);
  for (let i = 0; i < len; i++) {
    bytes[i] = binary.charCodeAt(i);
  }
  return bytes;
}

function derivePublicJwkFromPrivateJwk(privJwk) {
  if (!privJwk) return null;
  return {
    kty: privJwk.kty || "EC",
    crv: privJwk.crv || "P-256",
    x: privJwk.x,
    y: privJwk.y,
    ext: true
  };
}

async function computeKeyId(pubKeyJwk) {
  if (!pubKeyJwk || !pubKeyJwk.x || !pubKeyJwk.y) return null;
  const canonical = JSON.stringify({
    crv: pubKeyJwk.crv || "P-256",
    kty: pubKeyJwk.kty || "EC",
    x: pubKeyJwk.x,
    y: pubKeyJwk.y
  });
  const digest = await window.crypto.subtle.digest("SHA-256", new TextEncoder().encode(canonical));
  const bytes = new Uint8Array(digest).slice(0, 8);
  return Array.from(bytes, b => b.toString(16).padStart(2, "0")).join("");
}

function generateCrockfordRecoveryKey() {
  const bytes = window.crypto.getRandomValues(new Uint8Array(16)); // 128-bit entropy
  let bits = 0;
  let value = 0;
  let out = "";
  for (let i = 0; i < bytes.length; i++) {
    value = (value << 8) | bytes[i];
    bits += 8;
    while (bits >= 5) {
      out += CROCKFORD_ALPHABET[(value >>> (bits - 5)) & 31];
      bits -= 5;
    }
  }
  if (bits > 0) {
    out += CROCKFORD_ALPHABET[(value << (5 - bits)) & 31];
  }
  // 26 characters -> grouped as CW-XXXXX-XXXXX-XXXXX-XXXXX-XXXXXX
  return `CW-${out.slice(0, 5)}-${out.slice(5, 10)}-${out.slice(10, 15)}-${out.slice(15, 20)}-${out.slice(20)}`;
}

function normalizeCrockfordRecoveryKey(raw) {
  const cleaned = String(raw || "")
    .trim()
    .toUpperCase()
    .replace(/^CW[-_\s]*/i, "")
    .replace(/[\s-]+/g, "")
    .replace(/[IL]/g, "1")
    .replace(/O/g, "0");
  return cleaned;
}

function isValidCrockfordRecoveryKey(norm) {
  return typeof norm === "string" && /^[0-9A-HJKMNP-TV-Z]{20,32}$/.test(norm);
}

async function deriveWrappingKey(secretStr, saltBytes, iterations = VAULT_KDF_ITERATIONS) {
  const enc = new TextEncoder();
  const keyMaterial = await window.crypto.subtle.importKey(
    "raw", enc.encode(secretStr), { name: "PBKDF2" }, false, ["deriveKey"]
  );
  return window.crypto.subtle.deriveKey(
    { name: "PBKDF2", salt: saltBytes, iterations, hash: "SHA-256" },
    keyMaterial,
    { name: "AES-GCM", length: 256 },
    false,
    ["encrypt", "decrypt"]
  );
}

async function wrapSecretV2(plaintextStr, secretStr) {
  const salt = window.crypto.getRandomValues(new Uint8Array(16));
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const wrappingKey = await deriveWrappingKey(secretStr, salt, VAULT_KDF_ITERATIONS);
  const cipherBuffer = await window.crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    wrappingKey,
    new TextEncoder().encode(plaintextStr)
  );
  return {
    v: 2,
    alg: "AES-GCM",
    kdf: "PBKDF2-SHA256",
    iterations: VAULT_KDF_ITERATIONS,
    salt: uint8ToBase64(salt),
    iv: uint8ToBase64(iv),
    ct: uint8ToBase64(new Uint8Array(cipherBuffer))
  };
}

async function unwrapSecretEnvelope(envelope, secretStr, uid) {
  if (!envelope || !secretStr) throw new Error("Missing vault payload");

  // Version 2 structured envelope (unique salt, IV, stored iterations)
  if (typeof envelope === "object" && envelope.v === 2) {
    const salt = base64ToUint8(envelope.salt);
    const iv = base64ToUint8(envelope.iv);
    const ct = base64ToUint8(envelope.ct);
    const iterations = Number(envelope.iterations) || VAULT_KDF_ITERATIONS;
    const wrappingKey = await deriveWrappingKey(secretStr, salt, iterations);
    const plainBuffer = await window.crypto.subtle.decrypt(
      { name: "AES-GCM", iv },
      wrappingKey,
      ct
    );
    return new TextDecoder().decode(plainBuffer);
  }

  // Legacy Version 1 string payload (UID-derived static salt, 100k iterations)
  const legacyCipher = typeof envelope === "string" ? envelope : envelope.ct;
  if (!legacyCipher || typeof legacyCipher !== "string") {
    throw new Error("Unsupported vault format");
  }
  const enc = new TextEncoder();
  const legacySalt = enc.encode(uid + "chatwave_secure_salt");
  const wrappingKey = await deriveWrappingKey(secretStr, legacySalt, LEGACY_KDF_ITERATIONS);
  const combined = base64ToUint8(legacyCipher);
  if (combined.length < 13) throw new Error("Invalid legacy payload");
  const iv = combined.slice(0, 12);
  const data = combined.slice(12);
  const plainBuffer = await window.crypto.subtle.decrypt(
    { name: "AES-GCM", iv },
    wrappingKey,
    data
  );
  return new TextDecoder().decode(plainBuffer);
}

// ── MESSAGE FIELD ENCRYPTION / DECRYPTION ──
async function encryptText(text, sharedKey) {
  if (!text || !sharedKey) return text;
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const encodedText = new TextEncoder().encode(text);
  const cipherBuffer = await window.crypto.subtle.encrypt({ name: "AES-GCM", iv }, sharedKey, encodedText);
  const combined = new Uint8Array(iv.length + cipherBuffer.byteLength);
  combined.set(iv, 0);
  combined.set(new Uint8Array(cipherBuffer), iv.length);
  return uint8ToBase64(combined);
}

async function tryDecryptText(base64Cipher, sharedKey) {
  if (!base64Cipher || !sharedKey || typeof base64Cipher !== "string") return { ok: false, text: base64Cipher };
  try {
    const combined = base64ToUint8(base64Cipher);
    if (combined.length < 13) return { ok: false, text: base64Cipher };
    const iv = combined.slice(0, 12);
    const data = combined.slice(12);
    const decryptedBuffer = await window.crypto.subtle.decrypt({ name: "AES-GCM", iv }, sharedKey, data);
    return { ok: true, text: new TextDecoder().decode(decryptedBuffer) };
  } catch {
    return { ok: false, text: "🔒 [Encrypted Message]" };
  }
}

async function decryptText(base64Cipher, sharedKey) {
  if (!base64Cipher || !sharedKey) return base64Cipher;
  const res = await tryDecryptText(base64Cipher, sharedKey);
  return res.ok ? res.text : "🔒 [Encrypted Message]";
}

async function encryptFieldWithIv(text, sharedKey) {
  if (!text || !sharedKey) return { ct: text || "", iv: "" };
  const iv = window.crypto.getRandomValues(new Uint8Array(12));
  const cipherBuffer = await window.crypto.subtle.encrypt(
    { name: "AES-GCM", iv },
    sharedKey,
    new TextEncoder().encode(text)
  );
  return {
    ct: uint8ToBase64(new Uint8Array(cipherBuffer)),
    iv: uint8ToBase64(iv)
  };
}

async function tryDecryptFieldWithIv(ctB64, ivB64, sharedKey) {
  if (!ctB64 || !sharedKey) return { ok: false, text: "" };
  if (!ivB64) return tryDecryptText(ctB64, sharedKey);
  try {
    const iv = base64ToUint8(ivB64);
    const data = base64ToUint8(ctB64);
    if (iv.length !== 12 || data.length === 0) return { ok: false, text: "" };
    const plainBuffer = await window.crypto.subtle.decrypt({ name: "AES-GCM", iv }, sharedKey, data);
    return { ok: true, text: new TextDecoder().decode(plainBuffer) };
  } catch {
    return { ok: false, text: "" };
  }
}

// ── PER-CONVERSATION KEY CACHE (`convSharedKeysCache`) ──
async function importPrivateKeyFromString(privKeyStr) {
  const jwk = JSON.parse(privKeyStr);
  const cryptoKey = await window.crypto.subtle.importKey(
    "jwk", jwk, { name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey", "deriveBits"]
  );
  const pubJwk = derivePublicJwkFromPrivateJwk(jwk);
  const keyId = await computeKeyId(pubJwk);
  return { cryptoKey, jwk, pubJwk, keyId };
}

function getConvKeyMap(convId) {
  if (!convId) return null;
  let m = convSharedKeysCache.get(convId);
  if (!m) {
    m = new Map();
    convSharedKeysCache.set(convId, m);
  }
  return m;
}

async function deriveSharedKeyFromPair(privCryptoKey, peerPubKeyJwk) {
  if (!privCryptoKey || !peerPubKeyJwk) return null;
  const peerPubKey = await window.crypto.subtle.importKey(
    "jwk", peerPubKeyJwk, { name: "ECDH", namedCurve: "P-256" }, true, []
  );
  return window.crypto.subtle.deriveKey(
    { name: "ECDH", public: peerPubKey },
    privCryptoKey,
    { name: "AES-GCM", length: 256 },
    true,
    ["encrypt", "decrypt"]
  );
}

async function getOrDeriveSharedKey(convId, localKeyId, peerKeyId, peerPubKeyJwk) {
  const privKey = myPrivateKeysById.get(localKeyId) || (localKeyId === myKeyId ? myPrivateKey : null);
  if (!privKey || !peerPubKeyJwk) return null;

  const resolvedPeerKeyId = peerKeyId || (await computeKeyId(peerPubKeyJwk)) || "legacy";
  const resolvedLocalKeyId = localKeyId || myKeyId || "local";
  const cacheKey = `${resolvedLocalKeyId}:${resolvedPeerKeyId}`;

  const convMap = getConvKeyMap(convId);
  if (convMap?.has(cacheKey)) {
    return convMap.get(cacheKey);
  }

  try {
    const derived = await deriveSharedKeyFromPair(privKey, peerPubKeyJwk);
    if (derived && convMap) {
      convMap.set(cacheKey, derived);
    }
    return derived;
  } catch (err) {
    console.warn("Failed to derive shared key:", err);
    return null;
  }
}

async function getActiveConvSharedKeyInfo(convId, peerData) {
  if (!myPrivateKey || !myKeyId || !peerData?.publicKey) return null;
  const peerKeyId = peerData.publicKeyId || (await computeKeyId(peerData.publicKey));
  const sharedKey = await getOrDeriveSharedKey(convId, myKeyId, peerKeyId, peerData.publicKey);
  if (!sharedKey) return null;
  return { sharedKey, myKeyId, peerKeyId };
}

async function findPeerPubKeyById(peerData, targetKeyId) {
  if (!peerData || !targetKeyId) return null;
  if (peerData.publicKey) {
    const activeId = peerData.publicKeyId || (await computeKeyId(peerData.publicKey));
    if (activeId === targetKeyId) return peerData.publicKey;
  }
  if (peerData.publicKeyHistory && typeof peerData.publicKeyHistory === "object") {
    if (peerData.publicKeyHistory[targetKeyId]) return peerData.publicKeyHistory[targetKeyId];
    for (const jwk of Object.values(peerData.publicKeyHistory)) {
      if ((await computeKeyId(jwk)) === targetKeyId) return jwk;
    }
  }
  return null;
}

async function getCandidateDecryptKeys(convId, keyMeta, peerData, isSenderMe) {
  if (!myPrivateKey || !peerData) return [];
  const candidates = [];
  const seenCacheKeys = new Set();

  const addCandidate = async (localId, peerIdKey, peerJwk) => {
    if (!localId || !peerJwk) return;
    const priv = myPrivateKeysById.get(localId);
    if (!priv) return;
    const resolvedPeerId = peerIdKey || (await computeKeyId(peerJwk)) || "legacy";
    const tag = `${localId}:${resolvedPeerId}`;
    if (seenCacheKeys.has(tag)) return;
    seenCacheKeys.add(tag);
    const sk = await getOrDeriveSharedKey(convId, localId, resolvedPeerId, peerJwk);
    if (sk) candidates.push(sk);
  };

  // 1. Exact key-ID tag lookup (when senderKeyId & recipientKeyId are present)
  if (keyMeta?.senderKeyId && keyMeta?.recipientKeyId) {
    const desiredLocalId = isSenderMe ? keyMeta.senderKeyId : keyMeta.recipientKeyId;
    const desiredPeerId = isSenderMe ? keyMeta.recipientKeyId : keyMeta.senderKeyId;
    if (myPrivateKeysById.has(desiredLocalId)) {
      const peerJwk = await findPeerPubKeyById(peerData, desiredPeerId);
      if (peerJwk) {
        await addCandidate(desiredLocalId, desiredPeerId, peerJwk);
      }
    }
  }

  // 2. Active keypair candidate
  if (myKeyId && peerData.publicKey) {
    const activePeerId = peerData.publicKeyId || (await computeKeyId(peerData.publicKey));
    await addCandidate(myKeyId, activePeerId, peerData.publicKey);
  }

  // 3. Fallback across peerData.publicKeyHistory and any locally cached historical private keys
  const peerKeyEntries = [];
  if (peerData.publicKey) {
    peerKeyEntries.push([peerData.publicKeyId || (await computeKeyId(peerData.publicKey)), peerData.publicKey]);
  }
  if (peerData.publicKeyHistory && typeof peerData.publicKeyHistory === "object") {
    for (const [histId, histJwk] of Object.entries(peerData.publicKeyHistory)) {
      if (histJwk) peerKeyEntries.push([histId, histJwk]);
    }
  }

  for (const localId of myPrivateKeysById.keys()) {
    for (const [pKeyId, pJwk] of peerKeyEntries) {
      await addCandidate(localId, pKeyId, pJwk);
    }
  }

  return candidates;
}

async function tryDecryptWithCandidates(candidates, decryptFn) {
  for (const key of candidates) {
    try {
      const res = await decryptFn(key);
      if (res && res.ok) {
        return { ok: true, key, value: res.text !== undefined ? res.text : res.value };
      }
    } catch {
      // Try next candidate key
    }
  }
  return { ok: false, key: null, value: null };
}

// ── LOCAL STORAGE KEY CACHE & MIGRATION HELPERS ──
async function loadLocalPrivateKeysForUser(uid) {
  myPrivateKeysById.clear();
  myPrivateKeyStringsById.clear();
  myPrivateKey = null;
  myKeyId = null;

  try {
    const histRaw = localStorage.getItem(`privKeysHistory_${uid}`);
    if (histRaw) {
      const parsedHist = JSON.parse(histRaw);
      if (parsedHist && typeof parsedHist === "object") {
        for (const [kId, privStr] of Object.entries(parsedHist)) {
          if (typeof privStr === "string") {
            try {
              const imp = await importPrivateKeyFromString(privStr);
              const resolvedId = imp.keyId || kId;
              myPrivateKeysById.set(resolvedId, imp.cryptoKey);
              myPrivateKeyStringsById.set(resolvedId, privStr);
            } catch {}
          }
        }
      }
    }
  } catch {}

  try {
    const activeStr = localStorage.getItem(`privKey_${uid}`);
    if (activeStr) {
      const imp = await importPrivateKeyFromString(activeStr);
      myPrivateKey = imp.cryptoKey;
      myKeyId = imp.keyId;
      if (imp.keyId) {
        myPrivateKeysById.set(imp.keyId, imp.cryptoKey);
        myPrivateKeyStringsById.set(imp.keyId, activeStr);
      }
      return { privKeyStr: activeStr, ...imp };
    }
  } catch (err) {
    console.warn("Corrupted local private key ignored:", err);
  }
  return null;
}

function persistLocalPrivateKey(uid, privKeyStr, keyId, archiveExisting = false) {
  if (archiveExisting && myKeyId && myKeyId !== keyId && myPrivateKeyStringsById.has(myKeyId)) {
    try {
      const existingHist = JSON.parse(localStorage.getItem(`privKeysHistory_${uid}`) || "{}");
      existingHist[myKeyId] = myPrivateKeyStringsById.get(myKeyId);
      localStorage.setItem(`privKeysHistory_${uid}`, JSON.stringify(existingHist));
    } catch {}
  }
  localStorage.setItem(`privKey_${uid}`, privKeyStr);
}

async function migrateLegacyEncryptedPrivKeyToVault(uid, legacyBlob, activeKeyId) {
  if (!uid || !legacyBlob) return;
  try {
    await setDoc(doc(db, "users", uid, "private", "vault"), {
      v: 1,
      legacyEncryptedPrivKey: legacyBlob,
      activeKeyId: activeKeyId || "",
      migratedAt: serverTimestamp(),
      updatedAt: serverTimestamp()
    }, { merge: true });

    await updateDoc(doc(db, "users", uid), {
      encryptedPrivKey: deleteField()
    });
  } catch (err) {
    console.warn("[Vault] Legacy vault migration deferred:", err?.message || err);
  }
}

async function fetchUserAndVaultState(uid) {
  let userSnap = null;
  let vaultSnap = null;
  let serverVerified = false;

  try {
    [userSnap, vaultSnap] = await Promise.all([
      getDocFromServer(doc(db, "users", uid)),
      getDocFromServer(doc(db, "users", uid, "private", "vault"))
    ]);
    serverVerified = Boolean(userSnap && !userSnap.metadata.fromCache);
  } catch (err) {
    console.warn("[Vault] Server read unavailable, checking local cache:", err?.message || err);
    try {
      [userSnap, vaultSnap] = await Promise.all([
        getDoc(doc(db, "users", uid)),
        getDoc(doc(db, "users", uid, "private", "vault"))
      ]);
    } catch {}
  }

  return {
    userDbData: userSnap?.exists() ? userSnap.data() : null,
    vaultData: vaultSnap?.exists() ? vaultSnap.data() : null,
    serverVerified
  };
}

function updatePrivacySettingsUI() {
  const badge = document.getElementById("recovery-key-status-badge");
  const desc = document.getElementById("recovery-key-status-desc");
  const recBtnLabel = document.getElementById("btn-manage-recovery-key-label");
  const changePinLabel = document.getElementById("btn-change-pin-label");

  const vault = currentVaultContext.vaultData;
  const userDb = currentVaultContext.userDbData;
  const hasPinBackup = Boolean(vault?.encryptedPrivKey || vault?.legacyEncryptedPrivKey || userDb?.encryptedPrivKey);
  const hasRecovery = Boolean(vault?.recoveryEncryptedPrivKey);

  if (changePinLabel) {
    changePinLabel.textContent = hasPinBackup ? "Change Security PIN" : "Create Security PIN";
  }

  if (badge) {
    badge.className = hasRecovery ? "badge-tertiary" : "badge-warn";
    badge.textContent = hasRecovery ? "Configured ✓" : "Not Set Up";
  }
  if (desc) {
    desc.textContent = hasRecovery
      ? "Your 26-character Recovery Key is active. Generating a new one will immediately invalidate the previous Recovery Key."
      : "Create a 26-character Recovery Key so you can restore all chats even if you forget your 6-digit PIN.";
  }
  if (recBtnLabel) {
    recBtnLabel.textContent = hasRecovery ? "Rotate Recovery Key" : "Create Recovery Key";
  }
}

// ── FULL-SCREEN KEY VAULT LOCK SCREEN CONTROLLER ──
function setVaultFormBusy(formBtnId, busy) {
  const btn = document.getElementById(formBtnId);
  if (!btn) return;
  btn.disabled = busy;
  btn.querySelector(".bt")?.classList.toggle("hidden", busy);
  btn.querySelector(".bl")?.classList.toggle("hidden", !busy);
}

function setVaultError(elId, msg) {
  const el = document.getElementById(elId);
  if (!el) return;
  if (msg) {
    el.textContent = msg;
    el.classList.remove("hidden");
  } else {
    el.textContent = "";
    el.classList.add("hidden");
  }
}

function hideAllVaultViews() {
  ["pin", "setup", "recovery-display", "recovery-unlock", "reset", "offline"].forEach(v => {
    document.getElementById(`vault-view-${v}`)?.classList.add("hidden");
  });
}

function updateVaultRecoveryAvailability() {
  const vault = currentVaultContext.vaultData;
  const hasRecovery = Boolean(vault?.recoveryEncryptedPrivKey);
  const availBox = document.getElementById("vault-recovery-available-box");
  const missingBox = document.getElementById("vault-recovery-missing-box");
  const linkBtn = document.getElementById("vault-btn-use-recovery");

  if (availBox) availBox.classList.toggle("hidden", !hasRecovery);
  if (missingBox) missingBox.classList.toggle("hidden", hasRecovery);
  if (linkBtn) {
    linkBtn.textContent = hasRecovery ? "Forgot PIN? Use Recovery Key" : "No Recovery Key Saved";
  }
}

function configureVerifiedResetUI() {
  const providers = (currentUser?.providerData || []).map(p => p.providerId);
  const hasPasswordProvider = providers.includes("password");
  const hasGoogleProvider = providers.includes("google.com");

  const pwSec = document.getElementById("vault-reset-password-section");
  const googleSec = document.getElementById("vault-reset-google-section");
  const pwInput = document.getElementById("vault-reset-password");
  const submitLabel = document.getElementById("vault-reset-submit-label");

  if (pwSec) pwSec.classList.toggle("hidden", !hasPasswordProvider);
  if (googleSec) googleSec.classList.toggle("hidden", hasPasswordProvider || !hasGoogleProvider);
  if (pwInput) {
    pwInput.value = "";
    pwInput.required = hasPasswordProvider;
  }
  if (submitLabel) {
    submitLabel.textContent = (!hasPasswordProvider && hasGoogleProvider)
      ? "Verify with Google & Reset Keys"
      : "Verify Password & Reset Keys";
  }
  setVaultError("vault-reset-err", "");
}

window.showVaultView = (viewName) => {
  hideAllVaultViews();
  const titleEl = document.getElementById("vault-lock-title");
  const descEl = document.getElementById("vault-lock-desc");
  const iconEl = document.getElementById("vault-shield-icon");

  ["vault-pin-err", "vault-setup-err", "vault-recovery-display-err", "vault-recovery-unlock-err", "vault-reset-err"].forEach(id => setVaultError(id, ""));

  if (viewName === "pin") {
    if (iconEl) iconEl.textContent = "lock";
    if (titleEl) titleEl.textContent = "Encrypted Vault Locked";
    if (descEl) descEl.textContent = "Enter your security PIN to restore your encrypted messages.";
    const pinInp = document.getElementById("vault-pin-input");
    if (pinInp) {
      pinInp.value = "";
      setTimeout(() => pinInp.focus(), 80);
    }
    updateVaultRecoveryAvailability();
  } else if (viewName === "setup") {
    if (iconEl) iconEl.textContent = "enhanced_encryption";
    const isReset = currentVaultContext.mode === "verified-reset" || currentVaultContext.mode === "post-reset-setup";
    const isRecoveredPinReset = currentVaultContext.mode === "recovery-pin-reset";
    if (titleEl) {
      titleEl.textContent = isRecoveredPinReset
        ? "Create New Security PIN"
        : (isReset ? "Set New Encryption PIN" : "Secure Your Encrypted Chats");
    }
    if (descEl) {
      descEl.textContent = isRecoveredPinReset
        ? "Keys restored! Set a new 6-digit PIN for your account."
        : "Create a 6-digit PIN to encrypt your private key backup.";
    }
    const s1 = document.getElementById("vault-setup-pin");
    const s2 = document.getElementById("vault-setup-pin-confirm");
    if (s1) s1.value = "";
    if (s2) s2.value = "";
    if (s1) setTimeout(() => s1.focus(), 80);
  } else if (viewName === "recovery-display") {
    if (iconEl) iconEl.textContent = "vpn_key";
    const isSettingsMode = currentVaultContext.recoveryKeyMode !== "setup";
    if (titleEl) {
      titleEl.textContent = currentVaultContext.recoveryKeyMode === "settings-rotate"
        ? "New Recovery Key Generated"
        : "Backup Recovery Key";
    }
    if (descEl) {
      descEl.textContent = isSettingsMode
        ? "Save this Recovery Key before finishing. Any previous Recovery Key will no longer unlock your vault."
        : "Optional extra safeguard in case you ever forget your 6-digit PIN.";
    }
    const hintEl = document.getElementById("vault-recovery-display-hint");
    if (hintEl) {
      hintEl.textContent = currentVaultContext.recoveryKeyMode === "settings-rotate"
        ? "Copy or download this new 26-character Recovery Key now. Once saved, your old Recovery Key immediately stops working."
        : "Save this 26-character Recovery Key somewhere safe. If you ever forget your PIN, this key restores 100% of your past chats.";
    }
    const skipBtn = document.getElementById("vault-btn-recovery-skip");
    if (skipBtn) skipBtn.classList.toggle("hidden", isSettingsMode);
    const cancelRecBtn = document.getElementById("vault-btn-recovery-cancel");
    if (cancelRecBtn) cancelRecBtn.classList.toggle("hidden", !isSettingsMode);
    const codeBox = document.getElementById("vault-recovery-code-box");
    if (codeBox) codeBox.textContent = currentVaultContext.generatedRecoveryKey || "";
  } else if (viewName === "recovery-unlock") {
    if (iconEl) iconEl.textContent = "vpn_key";
    if (titleEl) titleEl.textContent = "Recover With Recovery Key";
    if (descEl) descEl.textContent = "Restore your encrypted chat history using your 26-character Recovery Key.";
    updateVaultRecoveryAvailability();
    const recInp = document.getElementById("vault-recovery-input");
    if (recInp) {
      recInp.value = "";
      setTimeout(() => recInp.focus(), 80);
    }
  } else if (viewName === "reset") {
    if (iconEl) iconEl.textContent = "gpp_maybe";
    if (titleEl) titleEl.textContent = "Reset Encryption Keys";
    if (descEl) descEl.textContent = "Verify your identity to start with new encryption keys in your existing chats.";
    configureVerifiedResetUI();
  } else if (viewName === "offline") {
    if (iconEl) iconEl.textContent = "cloud_off";
    if (titleEl) titleEl.textContent = "Connection Required";
    if (descEl) descEl.textContent = "Reconnect to verify your cloud encryption vault.";
  }

  document.getElementById(`vault-view-${viewName}`)?.classList.remove("hidden");
};

function openVaultLockScreen(initialView, mode = "unlock") {
  currentVaultContext.mode = mode;
  document.getElementById("splash-screen")?.classList.remove("active");
  document.getElementById("auth-screen")?.classList.remove("active");
  document.getElementById("app-screen")?.classList.remove("active");

  const emailEl = document.getElementById("vault-lock-user-email");
  if (emailEl) emailEl.textContent = currentUser?.email || "";

  const screen = document.getElementById("vault-lock-screen");
  if (screen) screen.classList.remove("hidden");
  window.showVaultView(initialView);

  return new Promise((resolve) => {
    currentVaultContext.pendingResolve = resolve;
  });
}

function closeVaultLockScreen(outcome = true) {
  if (currentVaultContext.cooldownTimer) {
    clearInterval(currentVaultContext.cooldownTimer);
    currentVaultContext.cooldownTimer = null;
  }
  const screen = document.getElementById("vault-lock-screen");
  if (screen) screen.classList.add("hidden");

  const resolver = currentVaultContext.pendingResolve;
  currentVaultContext.pendingResolve = null;
  if (resolver) resolver(outcome);
}

function startPinCooldown() {
  const btn = document.getElementById("vault-pin-submit");
  const inp = document.getElementById("vault-pin-input");
  currentVaultContext.cooldownUntil = Date.now() + PIN_COOLDOWN_MS;
  if (btn) btn.disabled = true;
  if (inp) inp.disabled = true;

  if (currentVaultContext.cooldownTimer) clearInterval(currentVaultContext.cooldownTimer);
  const tick = () => {
    const remSec = Math.ceil((currentVaultContext.cooldownUntil - Date.now()) / 1000);
    if (remSec <= 0) {
      clearInterval(currentVaultContext.cooldownTimer);
      currentVaultContext.cooldownTimer = null;
      currentVaultContext.wrongAttempts = 0;
      if (btn) btn.disabled = false;
      if (inp) {
        inp.disabled = false;
        inp.focus();
      }
      setVaultError("vault-pin-err", "");
      return;
    }
    setVaultError("vault-pin-err", `Too many wrong PIN attempts. Wait ${remSec}s or use Recovery Key / Reset Keys.`);
  };
  tick();
  currentVaultContext.cooldownTimer = setInterval(tick, 1000);
}

window.handleVaultPinSubmit = async (e) => {
  e.preventDefault();
  if (!currentUser) return;
  if (Date.now() < currentVaultContext.cooldownUntil) return;

  const pinInp = document.getElementById("vault-pin-input");
  const pin = (pinInp?.value || "").trim();
  if (!pin || !/^\d+$/.test(pin) || pin.length < 4) {
    setVaultError("vault-pin-err", "Enter your numeric security PIN (4–6 digits).");
    pinInp?.focus();
    return;
  }

  const vault = currentVaultContext.vaultData;
  const userDb = currentVaultContext.userDbData;
  const encryptedPinBlob = vault?.encryptedPrivKey || vault?.legacyEncryptedPrivKey || userDb?.encryptedPrivKey;

  if (!encryptedPinBlob) {
    setVaultError("vault-pin-err", "No PIN backup exists for this account. Use Recovery Key or Reset Encryption Keys below.");
    return;
  }

  setVaultError("vault-pin-err", "");
  setVaultFormBusy("vault-pin-submit", true);
  if (pinInp) pinInp.disabled = true;

  try {
    const decryptedStr = await unwrapSecretEnvelope(encryptedPinBlob, pin, currentUser.uid);
    const imp = await importPrivateKeyFromString(decryptedStr);

    // Check if unlocked key matches server publicKeyId (if present)
    if (userDb?.publicKey) {
      const serverPubId = userDb.publicKeyId || (await computeKeyId(userDb.publicKey));
      if (serverPubId && imp.keyId && serverPubId !== imp.keyId) {
        throw new Error("Stored vault key does not match active profile key");
      }
    }

    myPrivateKey = imp.cryptoKey;
    myKeyId = imp.keyId;
    if (imp.keyId) {
      myPrivateKeysById.set(imp.keyId, imp.cryptoKey);
      myPrivateKeyStringsById.set(imp.keyId, decryptedStr);
    }
    persistLocalPrivateKey(currentUser.uid, decryptedStr, imp.keyId, true);

    // Silent v1 -> v2 upgrade in owner-only vault + deleteField cleanup
    const needsV2Upgrade = !vault?.encryptedPrivKey || vault?.v !== 2 || Boolean(userDb?.encryptedPrivKey);
    if (needsV2Upgrade) {
      const wrappedV2 = await wrapSecretV2(decryptedStr, pin);
      const vaultUpdate = {
        v: 2,
        encryptedPrivKey: wrappedV2,
        activeKeyId: imp.keyId || "",
        legacyEncryptedPrivKey: deleteField(),
        updatedAt: serverTimestamp()
      };
      await setDoc(doc(db, "users", currentUser.uid, "private", "vault"), vaultUpdate, { merge: true });
      if (userDb?.encryptedPrivKey !== undefined) {
        await updateDoc(doc(db, "users", currentUser.uid), {
          encryptedPrivKey: deleteField(),
          ...(imp.keyId && !userDb.publicKeyId ? { publicKeyId: imp.keyId } : {})
        }).catch(() => {});
      }
      currentVaultContext.vaultData = { ...(vault || {}), v: 2, encryptedPrivKey: wrappedV2, activeKeyId: imp.keyId };
    }

    currentVaultContext.wrongAttempts = 0;
    toast("Encrypted chats unlocked ✓", "ok");
    closeVaultLockScreen(true);
  } catch (err) {
    currentVaultContext.wrongAttempts++;
    if (pinInp) pinInp.value = "";
    if (currentVaultContext.wrongAttempts >= MAX_PIN_ATTEMPTS) {
      startPinCooldown();
    } else {
      const remaining = MAX_PIN_ATTEMPTS - currentVaultContext.wrongAttempts;
      setVaultError("vault-pin-err", `Incorrect PIN. ${remaining} attempt${remaining === 1 ? "" : "s"} left before short cooldown.`);
    }
  } finally {
    setVaultFormBusy("vault-pin-submit", false);
    if (pinInp && Date.now() >= currentVaultContext.cooldownUntil) {
      pinInp.disabled = false;
      pinInp.focus();
    }
  }
};

window.handleVaultRecoveryUnlockSubmit = async (e) => {
  e.preventDefault();
  if (!currentUser) return;
  const inp = document.getElementById("vault-recovery-input");
  const norm = normalizeCrockfordRecoveryKey(inp?.value || "");

  if (!isValidCrockfordRecoveryKey(norm)) {
    setVaultError("vault-recovery-unlock-err", "Invalid Recovery Key format. Enter the 26-character CW-XXXXX-... code.");
    inp?.focus();
    return;
  }

  const recoveryBlob = currentVaultContext.vaultData?.recoveryEncryptedPrivKey;
  if (!recoveryBlob) {
    updateVaultRecoveryAvailability();
    return;
  }

  setVaultError("vault-recovery-unlock-err", "");
  setVaultFormBusy("vault-recovery-unlock-submit", true);

  try {
    const decryptedStr = await unwrapSecretEnvelope(recoveryBlob, norm, currentUser.uid);
    const imp = await importPrivateKeyFromString(decryptedStr);

    currentVaultContext.unlockedPrivKeyStr = decryptedStr;
    currentVaultContext.unlockedKeyId = imp.keyId;
    currentVaultContext.mode = "recovery-pin-reset";

    myPrivateKey = imp.cryptoKey;
    myKeyId = imp.keyId;
    if (imp.keyId) {
      myPrivateKeysById.set(imp.keyId, imp.cryptoKey);
      myPrivateKeyStringsById.set(imp.keyId, decryptedStr);
    }
    persistLocalPrivateKey(currentUser.uid, decryptedStr, imp.keyId, true);

    toast("Recovery Key verified! Now set a new 6-digit PIN.", "ok");
    window.showVaultView("setup");
  } catch {
    setVaultError("vault-recovery-unlock-err", "Recovery Key did not match this account's encrypted vault.");
  } finally {
    setVaultFormBusy("vault-recovery-unlock-submit", false);
  }
};

window.handleRecoveryFileUpload = (e) => {
  const file = e.target.files?.[0];
  if (!file) return;
  e.target.value = "";
  const reader = new FileReader();
  reader.onload = () => {
    const text = String(reader.result || "");
    const match = text.match(/CW-[0-9A-Z]{4,6}(?:-[0-9A-Z]{4,6}){3,6}/i) || text.match(/[0-9A-HJKMNP-TV-Z]{20,32}/i);
    const inp = document.getElementById("vault-recovery-input");
    if (inp) {
      inp.value = match ? match[0].toUpperCase() : text.trim();
      setVaultError("vault-recovery-unlock-err", "");
    }
  };
  reader.readAsText(file);
};

window.handleVaultSetupPinSubmit = async (e) => {
  e.preventDefault();
  if (!currentUser) return;
  const p1 = (document.getElementById("vault-setup-pin")?.value || "").trim();
  const p2 = (document.getElementById("vault-setup-pin-confirm")?.value || "").trim();

  if (!/^\d{6}$/.test(p1)) {
    setVaultError("vault-setup-err", "PIN must be exactly 6 numeric digits.");
    document.getElementById("vault-setup-pin")?.focus();
    return;
  }
  if (p1 !== p2) {
    setVaultError("vault-setup-err", "PINs do not match. Please enter the same 6 digits twice.");
    document.getElementById("vault-setup-pin-confirm")?.focus();
    return;
  }

  setVaultError("vault-setup-err", "");
  setVaultFormBusy("vault-setup-submit", true);

  try {
    const mode = currentVaultContext.mode;

    if (mode === "recovery-pin-reset") {
      // Restored old private key via Recovery Key; re-wrap with new PIN as v2
      const privKeyStr = currentVaultContext.unlockedPrivKeyStr;
      const keyId = currentVaultContext.unlockedKeyId;
      const wrappedPinV2 = await wrapSecretV2(privKeyStr, p1);
      await setDoc(doc(db, "users", currentUser.uid, "private", "vault"), {
        v: 2,
        encryptedPrivKey: wrappedPinV2,
        activeKeyId: keyId || "",
        legacyEncryptedPrivKey: deleteField(),
        updatedAt: serverTimestamp()
      }, { merge: true });

      if (currentVaultContext.userDbData?.encryptedPrivKey !== undefined) {
        await updateDoc(doc(db, "users", currentUser.uid), {
          encryptedPrivKey: deleteField(),
          ...(keyId ? { publicKeyId: keyId } : {})
        }).catch(() => {});
      }

      currentVaultContext.vaultData = {
        ...(currentVaultContext.vaultData || {}),
        v: 2,
        encryptedPrivKey: wrappedPinV2,
        activeKeyId: keyId
      };
      toast("New 6-digit PIN saved! Chats restored ✓", "ok");
      closeVaultLockScreen(true);
      return;
    }

    // "new-account" OR "verified-reset" / "post-reset-setup"
    const isReset = mode === "verified-reset" || mode === "post-reset-setup";
    const keyPair = await window.crypto.subtle.generateKey(
      { name: "ECDH", namedCurve: "P-256" }, true, ["deriveKey", "deriveBits"]
    );
    const pubKeyJwk = await window.crypto.subtle.exportKey("jwk", keyPair.publicKey);
    const privKeyJwk = await window.crypto.subtle.exportKey("jwk", keyPair.privateKey);
    const privKeyStr = JSON.stringify(privKeyJwk);
    const newKeyId = await computeKeyId(pubKeyJwk);

    const wrappedPinV2 = await wrapSecretV2(privKeyStr, p1);

    // Archive existing public key in publicKeyHistory on verified reset
    const existingUser = currentVaultContext.userDbData;
    const publicKeyHistory = { ...(existingUser?.publicKeyHistory || {}) };
    if (isReset && existingUser?.publicKey) {
      const oldPubId = existingUser.publicKeyId || (await computeKeyId(existingUser.publicKey));
      if (oldPubId && oldPubId !== newKeyId) {
        publicKeyHistory[oldPubId] = existingUser.publicKey;
      }
    }

    // Save private key locally + update server user doc & owner-only vault
    persistLocalPrivateKey(currentUser.uid, privKeyStr, newKeyId, true);
    myPrivateKey = keyPair.privateKey;
    myKeyId = newKeyId;
    myPrivateKeysById.set(newKeyId, keyPair.privateKey);
    myPrivateKeyStringsById.set(newKeyId, privKeyStr);
    convSharedKeysCache.clear();

    const userUpdate = {
      uid: currentUser.uid,
      publicKey: pubKeyJwk,
      publicKeyId: newKeyId,
      ...(Object.keys(publicKeyHistory).length > 0 ? { publicKeyHistory } : {}),
      ...(existingUser?.encryptedPrivKey !== undefined ? { encryptedPrivKey: deleteField() } : {})
    };
    await setDoc(doc(db, "users", currentUser.uid), userUpdate, { merge: true });

    const vaultDocPayload = {
      v: 2,
      encryptedPrivKey: wrappedPinV2,
      recoveryEncryptedPrivKey: deleteField(),
      legacyEncryptedPrivKey: deleteField(),
      activeKeyId: newKeyId,
      updatedAt: serverTimestamp()
    };
    await setDoc(doc(db, "users", currentUser.uid, "private", "vault"), vaultDocPayload, { merge: true });

    currentVaultContext.userDbData = { ...(existingUser || {}), ...userUpdate };
    currentVaultContext.vaultData = {
      v: 2,
      encryptedPrivKey: wrappedPinV2,
      activeKeyId: newKeyId
    };
    currentVaultContext.unlockedPrivKeyStr = privKeyStr;
    currentVaultContext.unlockedKeyId = newKeyId;
    currentVaultContext.generatedRecoveryKey = generateCrockfordRecoveryKey();
    currentVaultContext.recoveryKeyMode = "setup";

    window.showVaultView("recovery-display");
  } catch (err) {
    console.error("Setup PIN error:", err);
    setVaultError("vault-setup-err", err?.message || "Failed to save security PIN.");
  } finally {
    setVaultFormBusy("vault-setup-submit", false);
  }
};

window.copyCurrentRecoveryKey = async () => {
  const key = currentVaultContext.generatedRecoveryKey;
  if (!key) return;
  try {
    await navigator.clipboard.writeText(key);
    toast("Recovery Key copied! Store it somewhere safe.", "ok");
  } catch {
    toast("Select and copy the key manually.", "info");
  }
};

window.downloadCurrentRecoveryKey = () => {
  const key = currentVaultContext.generatedRecoveryKey;
  if (!key) return;
  const content = [
    "ChatWave Ultra — End-to-End Encryption Recovery Key",
    "====================================================",
    `Account Email : ${currentUser?.email || ""}`,
    `User ID       : ${currentUser?.uid || ""}`,
    `Key ID        : ${currentVaultContext.unlockedKeyId || myKeyId || ""}`,
    `Generated At  : ${new Date().toISOString()}`,
    "",
    `RECOVERY KEY  : ${key}`,
    "",
    "IMPORTANT:",
    "- Keep this file private and safe (e.g. Password Manager or Drive).",
    "- Anyone with this key + your account login can restore your encrypted chats.",
    "- Generating a new Recovery Key in Settings invalidates this key."
  ].join("\n");

  const blob = new Blob([content], { type: "text/plain;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = `chatwave-recovery-key-${(currentUser?.email || "backup").split("@")[0]}.txt`;
  document.body.appendChild(a);
  a.click();
  a.remove();
  URL.revokeObjectURL(url);
  toast("Recovery Key .txt downloaded ✓", "ok");
};

window.confirmSaveGeneratedRecoveryKey = async () => {
  if (!currentUser || !currentVaultContext.generatedRecoveryKey) return;
  const privKeyStr = currentVaultContext.unlockedPrivKeyStr || localStorage.getItem(`privKey_${currentUser.uid}`);
  if (!privKeyStr) {
    setVaultError("vault-recovery-display-err", "Private key missing from memory.");
    return;
  }

  setVaultError("vault-recovery-display-err", "");
  setVaultFormBusy("vault-btn-recovery-save", true);

  try {
    const norm = normalizeCrockfordRecoveryKey(currentVaultContext.generatedRecoveryKey);
    const wrappedRec = await wrapSecretV2(privKeyStr, norm);
    const vaultUpdate = {
      v: 2,
      recoveryEncryptedPrivKey: wrappedRec,
      activeKeyId: currentVaultContext.unlockedKeyId || myKeyId || "",
      updatedAt: serverTimestamp()
    };

    // If created from Settings while legacy v1 existed, upgrade PIN wrapper too if PIN was verified
    if (currentVaultContext.recoverySettingsPin && currentVaultContext.vaultData?.v !== 2) {
      vaultUpdate.encryptedPrivKey = await wrapSecretV2(privKeyStr, currentVaultContext.recoverySettingsPin);
      vaultUpdate.legacyEncryptedPrivKey = deleteField();
    }

    await setDoc(doc(db, "users", currentUser.uid, "private", "vault"), vaultUpdate, { merge: true });
    currentVaultContext.vaultData = { ...(currentVaultContext.vaultData || {}), ...vaultUpdate };
    currentVaultContext.generatedRecoveryKey = null;
    currentVaultContext.recoverySettingsPin = null;

    updatePrivacySettingsUI();
    toast(
      currentVaultContext.recoveryKeyMode === "settings-rotate"
        ? "New Recovery Key active! Previous key invalidated ✓"
        : "Recovery Key saved ✓",
      "ok"
    );
    closeVaultLockScreen(true);
  } catch (err) {
    console.error("Save recovery key error:", err);
    setVaultError("vault-recovery-display-err", err?.message || "Could not save Recovery Key.");
  } finally {
    setVaultFormBusy("vault-btn-recovery-save", false);
  }
};

window.skipGeneratedRecoveryKey = () => {
  currentVaultContext.generatedRecoveryKey = null;
  currentVaultContext.recoverySettingsPin = null;
  updatePrivacySettingsUI();
  toast("Recovery Key skipped. You can create one anytime in Settings → Privacy & Security.", "info");
  closeVaultLockScreen(true);
};

window.cancelSettingsRecoveryKey = () => {
  currentVaultContext.generatedRecoveryKey = null;
  currentVaultContext.recoverySettingsPin = null;
  closeVaultLockScreen(false);
  if (currentUser) {
    document.getElementById("app-screen")?.classList.add("active");
    updatePrivacySettingsUI();
  }
};

window.handleVaultVerifiedResetSubmit = async (e) => {
  e.preventDefault();
  if (!currentUser) return;

  const providers = (currentUser.providerData || []).map(p => p.providerId);
  const hasPasswordProvider = providers.includes("password");
  const hasGoogleProvider = providers.includes("google.com");

  setVaultError("vault-reset-err", "");
  setVaultFormBusy("vault-reset-submit", true);

  try {
    if (hasPasswordProvider) {
      const pw = document.getElementById("vault-reset-password")?.value || "";
      if (!pw) {
        setVaultError("vault-reset-err", "Enter your current account password to verify your identity.");
        document.getElementById("vault-reset-password")?.focus();
        setVaultFormBusy("vault-reset-submit", false);
        return;
      }
      const cred = EmailAuthProvider.credential(currentUser.email, pw);
      await reauthenticateWithCredential(currentUser, cred);
    } else if (hasGoogleProvider) {
      try {
        await reauthenticateWithPopup(currentUser, new GoogleAuthProvider());
      } catch (err) {
        if (err?.code === "auth/popup-blocked" || err?.code === "auth/operation-not-supported-in-this-environment") {
          sessionStorage.setItem(PENDING_KEY_RESET_STORAGE, JSON.stringify({
            uid: currentUser.uid,
            ts: Date.now()
          }));
          toast("Popup blocked — redirecting to Google to verify identity…", "info");
          await reauthenticateWithRedirect(currentUser, new GoogleAuthProvider());
          return;
        }
        throw err;
      }
    } else {
      throw new Error("Unsupported sign-in provider for re-authentication.");
    }

    currentVaultContext.mode = "verified-reset";
    toast("Identity verified! Create a new 6-digit PIN.", "ok");
    window.showVaultView("setup");
  } catch (err) {
    console.error("Verified reset auth error:", err);
    setVaultError("vault-reset-err", friendlyErr(err));
  } finally {
    setVaultFormBusy("vault-reset-submit", false);
  }
};

window.sendResetPasswordForVault = async () => {
  if (!currentUser?.email) return;
  try {
    await sendPasswordResetEmail(auth, currentUser.email);
    toast(`Password reset link sent to ${currentUser.email}`, "ok");
  } catch (err) {
    setVaultError("vault-reset-err", friendlyErr(err));
  }
};

window.handleVaultResetBack = () => {
  if (myPrivateKey && currentVaultContext.mode === "settings-reset") {
    closeVaultLockScreen(true);
    document.getElementById("app-screen")?.classList.add("active");
    return;
  }
  window.showVaultView("pin");
};

window.retryVaultServerCheck = () => {
  closeVaultLockScreen(false);
  window.location.reload();
};

window.openVerifiedKeyResetFromSettings = async () => {
  if (!currentUser) return;
  const ok = await openVaultLockScreen("reset", "settings-reset");
  if (ok && currentUser) {
    document.getElementById("app-screen")?.classList.add("active");
    updatePrivacySettingsUI();
    if (currentConvId && currentPeer && !currentPeer.isGroup) {
      openChat(currentConvId, currentPeer.id, currentPeer, currentConv);
    }
  }
};

// ── MAIN VAULT BOOTSTRAP (CALLED FROM onAuthStateChanged) ──
async function bootstrapUserVault(user, sessionSeq, redirectResetOutcome = null) {
  // 1. Check local private keys first
  const localLoaded = await loadLocalPrivateKeysForUser(user.uid);
  const state = await fetchUserAndVaultState(user.uid);
  if (sessionSeq !== activeAuthSessionSeq) return { aborted: true };

  currentVaultContext.userDbData = state.userDbData;
  currentVaultContext.vaultData = state.vaultData;
  currentVaultContext.serverVerified = state.serverVerified;

  // 2. Resume Google PWA redirect reset if verified
  if (redirectResetOutcome?.resumed) {
    const unlocked = await openVaultLockScreen("setup", "post-reset-setup");
    return { unlocked, serverData: currentVaultContext.userDbData };
  }
  if (redirectResetOutcome?.errorMsg) {
    toast(redirectResetOutcome.errorMsg, "err");
  }

  // 3. Check if local key exists & matches server publicKeyId (or no server key yet)
  if (localLoaded && myPrivateKey) {
    const serverPubKey = state.userDbData?.publicKey;
    const serverPubId = state.userDbData?.publicKeyId || (serverPubKey ? await computeKeyId(serverPubKey) : null);

    // If server has a DIFFERENT active key (e.g. user reset keys on another device), require unlock of the new key
    if (serverPubId && myKeyId && serverPubId !== myKeyId) {
      persistLocalPrivateKey(user.uid, localLoaded.privKeyStr, myKeyId, true);
      myPrivateKey = null;
      myKeyId = null;
    } else {
      // Zero-friction silent v1 -> vault migration when privKey_<uid> is already in localStorage
      if (state.userDbData?.encryptedPrivKey && !state.vaultData?.encryptedPrivKey && !state.vaultData?.legacyEncryptedPrivKey) {
        await migrateLegacyEncryptedPrivKeyToVault(user.uid, state.userDbData.encryptedPrivKey, myKeyId);
        currentVaultContext.vaultData = {
          ...(state.vaultData || {}),
          v: 1,
          legacyEncryptedPrivKey: state.userDbData.encryptedPrivKey,
          activeKeyId: myKeyId
        };
        if (currentVaultContext.userDbData) {
          delete currentVaultContext.userDbData.encryptedPrivKey;
        }
      }
      return { unlocked: true, serverData: currentVaultContext.userDbData };
    }
  }

  // 4. No usable local key: verify with server before deciding unlock vs brand-new setup
  if (!state.serverVerified && !state.userDbData) {
    await openVaultLockScreen("offline", "offline");
    return { aborted: true };
  }

  const serverHasPublicKey = Boolean(state.userDbData?.publicKey);
  const vaultHasBackup = Boolean(
    state.vaultData?.encryptedPrivKey ||
    state.vaultData?.legacyEncryptedPrivKey ||
    state.vaultData?.recoveryEncryptedPrivKey ||
    state.userDbData?.encryptedPrivKey
  );

  // Confirmed server read shows NO publicKey & NO vault -> genuine brand new account
  if (state.serverVerified && !serverHasPublicKey && !vaultHasBackup) {
    const setupOk = await openVaultLockScreen("setup", "new-account");
    return { unlocked: setupOk, serverData: currentVaultContext.userDbData };
  }

  // Existing account with keys: lock strictly until unlocked or verified-reset
  if (!state.serverVerified && !vaultHasBackup) {
    await openVaultLockScreen("offline", "offline");
    return { aborted: true };
  }

  const initialView = (state.vaultData?.encryptedPrivKey || state.vaultData?.legacyEncryptedPrivKey || state.userDbData?.encryptedPrivKey)
    ? "pin"
    : (state.vaultData?.recoveryEncryptedPrivKey ? "recovery-unlock" : "reset");

  const unlocked = await openVaultLockScreen(initialView, "unlock");
  return { unlocked, serverData: currentVaultContext.userDbData };
}

// ── SETTINGS ACTIONS: CHANGE PIN & CREATE/ROTATE RECOVERY KEY ──
window.changeE2EEPin = async () => {
  if (!currentUser) return;
  const state = await fetchUserAndVaultState(currentUser.uid);
  currentVaultContext.userDbData = state.userDbData;
  currentVaultContext.vaultData = state.vaultData;

  const vault = state.vaultData;
  const existingBlob = vault?.encryptedPrivKey || vault?.legacyEncryptedPrivKey || state.userDbData?.encryptedPrivKey;
  let privKeyStr = localStorage.getItem(`privKey_${currentUser.uid}`);

  if (existingBlob) {
    const verifiedPriv = await window.askPin(
      "Change PIN (Step 1 of 2)",
      "Enter your CURRENT security PIN.",
      {
        minLength: 4,
        maxLength: 6,
        verifyFn: async (oldPin) => {
          try {
            return await unwrapSecretEnvelope(existingBlob, oldPin, currentUser.uid);
          } catch {
            throw new Error("Incorrect current PIN. Please try again.");
          }
        }
      }
    );
    if (!verifiedPriv) return;
    privKeyStr = verifiedPriv;
  } else if (!privKeyStr) {
    toast("Private key missing from this device.", "err");
    return;
  }

  const newPin = await window.askPin(
    existingBlob ? "Change PIN (Step 2 of 2)" : "Create Security PIN",
    "Enter a new 6-digit PIN to secure your backup.",
    { minLength: 6, maxLength: 6 }
  );
  if (!newPin) return;

  try {
    const imp = await importPrivateKeyFromString(privKeyStr);
    const wrappedPinV2 = await wrapSecretV2(privKeyStr, newPin);
    await setDoc(doc(db, "users", currentUser.uid, "private", "vault"), {
      v: 2,
      encryptedPrivKey: wrappedPinV2,
      legacyEncryptedPrivKey: deleteField(),
      activeKeyId: imp.keyId || "",
      updatedAt: serverTimestamp()
    }, { merge: true });

    if (state.userDbData?.encryptedPrivKey !== undefined) {
      await updateDoc(doc(db, "users", currentUser.uid), {
        encryptedPrivKey: deleteField(),
        ...(imp.keyId && !state.userDbData.publicKeyId ? { publicKeyId: imp.keyId } : {})
      }).catch(() => {});
    }

    currentVaultContext.vaultData = { ...(vault || {}), v: 2, encryptedPrivKey: wrappedPinV2, activeKeyId: imp.keyId };
    updatePrivacySettingsUI();
    toast(existingBlob ? "E2EE PIN updated ✓" : "E2EE PIN backup enabled ✓", "ok");
  } catch (err) {
    console.error("changeE2EEPin error:", err);
    toast("Failed to update PIN: " + err.message, "err");
  }
};

window.manageRecoveryKey = async () => {
  if (!currentUser) return;
  const state = await fetchUserAndVaultState(currentUser.uid);
  currentVaultContext.userDbData = state.userDbData;
  currentVaultContext.vaultData = state.vaultData;

  const vault = state.vaultData;
  const existingBlob = vault?.encryptedPrivKey || vault?.legacyEncryptedPrivKey || state.userDbData?.encryptedPrivKey;
  const hasExistingRecovery = Boolean(vault?.recoveryEncryptedPrivKey);
  let verifiedPin = null;
  let privKeyStr = localStorage.getItem(`privKey_${currentUser.uid}`);

  if (existingBlob) {
    const result = await window.askPin(
      hasExistingRecovery ? "Rotate Recovery Key" : "Create Recovery Key",
      hasExistingRecovery
        ? "Enter your current PIN to generate a new Recovery Key (your old Recovery Key will stop working)."
        : "Enter your current PIN to confirm creating a Recovery Key.",
      {
        minLength: 4,
        maxLength: 6,
        verifyFn: async (pin) => {
          try {
            const decrypted = await unwrapSecretEnvelope(existingBlob, pin, currentUser.uid);
            return { decrypted, pin };
          } catch {
            throw new Error("Incorrect PIN. Please try again.");
          }
        }
      }
    );
    if (!result) return;
    privKeyStr = result.decrypted;
    verifiedPin = result.pin;
  } else if (!privKeyStr) {
    toast("Unlock your private key first.", "err");
    return;
  }

  const imp = await importPrivateKeyFromString(privKeyStr);
  currentVaultContext.unlockedPrivKeyStr = privKeyStr;
  currentVaultContext.unlockedKeyId = imp.keyId;
  currentVaultContext.recoverySettingsPin = verifiedPin;
  currentVaultContext.generatedRecoveryKey = generateCrockfordRecoveryKey();
  currentVaultContext.recoveryKeyMode = hasExistingRecovery ? "settings-rotate" : "settings-create";

  const ok = await openVaultLockScreen("recovery-display", "unlock");
  if (ok && currentUser) {
    document.getElementById("app-screen")?.classList.add("active");
    updatePrivacySettingsUI();
  }
};

window.forceUnlockKeys = async () => {
  if (!currentUser) return;
  const state = await fetchUserAndVaultState(currentUser.uid);
  currentVaultContext.userDbData = state.userDbData;
  currentVaultContext.vaultData = state.vaultData;
  const ok = await openVaultLockScreen("pin", "unlock");
  if (ok && currentUser) {
    document.getElementById("app-screen")?.classList.add("active");
  }
};

let myReportedReadIds = {}; // Local memory to stop race conditions
let pendingReadReceipt = null;

// Only sends the read receipt if the user is ACTUALLY looking at the chat
function trySendReadReceipt() {
  if (document.visibilityState === 'visible' && document.hasFocus() && pendingReadReceipt && currentConvId === pendingReadReceipt.convId) {
    updateDoc(doc(db, "conversations", pendingReadReceipt.convId), {
      [`lastReadId.${currentUser.uid}`]: pendingReadReceipt.msgId,
      [`lastReadTs.${currentUser.uid}`]: pendingReadReceipt.ts || serverTimestamp(),
      [`unread.${currentUser.uid}`]: 0
    }).catch(()=>{});
    
    pendingReadReceipt = null; // Clear it out so we don't spam writes
  }
}

// Fire this whenever the user returns to the tab or clicks inside the window
window.addEventListener('focus', trySendReadReceipt);
document.addEventListener('visibilitychange', trySendReadReceipt);


// ── HELPERS ──
const esc = (str) => String(str || '').replace(/[&<>"']/g, m => ({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[m]));
window.esc = esc;

window.toast = (msg, type = "info") => {
  const el = document.createElement("div");
  el.className = `toast ${type}`;
  el.textContent = msg;
  document.getElementById("toasts").appendChild(el);
  setTimeout(() => el.remove(), 3200);
};
window.setLoading = (btnId, on) => {
  const b = document.getElementById(btnId);
  if (!b) return;
  b.querySelector(".bt").classList.toggle("hidden", on);
  b.querySelector(".bl").classList.toggle("hidden", !on);
  b.disabled = on;
};
window.showErr = (msg) => {
  const el = document.getElementById("auth-err");
  el.textContent = msg;
  el.classList.remove("hidden");
  setTimeout(() => el.classList.add("hidden"), 5000);
};
window.openModal = (id) => document.getElementById(id).classList.remove("hidden");
window.closeModal = (id) => document.getElementById(id).classList.add("hidden");
window.maybeCloseModal = (e, id) => { if (e.target === e.currentTarget) closeModal(id); };

const initials = (name) => name ? name.split(" ").map(w => w[0]).join("").toUpperCase().slice(0, 2) : "?";
const avatarEl = (el, name, url) => { el.innerHTML = url ? `<img src="${esc(url)}" />` : esc(initials(name)); };
const fmtTime = (ts) => { if (!ts) return ""; const d = ts.toDate ? ts.toDate() : new Date(ts); return d.toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" }); };
const fmtDate = (ts) => { if (!ts) return ""; const d = ts.toDate ? ts.toDate() : new Date(ts); const now = new Date(); if (d.toDateString() === now.toDateString()) return "Today"; const y = new Date(now); y.setDate(y.getDate() - 1); if (d.toDateString() === y.toDateString()) return "Yesterday"; return d.toLocaleDateString([], { month: "short", day: "numeric" }); };

// ── TAB SWITCH ──
window.switchTab = (t) => {
  ["login", "reg"].forEach(x => {
    document.getElementById(`tab-${x}`).classList.toggle("active", x === t);
    document.getElementById(`form-${x}`).classList.toggle("active", x === t);
  });
  document.getElementById("verify-notice").classList.add("hidden");
  document.getElementById("auth-err").classList.add("hidden");
};
window.togglePw = (id, btn) => {
  const inp = document.getElementById(id);
  inp.type = inp.type === "password" ? "text" : "password";
  btn.textContent = inp.type === "password" ? "👁" : "🙈";
};

// ── AUTH ──
window.doLogin = async (e) => {
  e.preventDefault();
  const email = document.getElementById("li-email").value.trim();
  const pw = document.getElementById("li-pw").value;
  setLoading("li-btn", true);
  try {
    const cred = await signInWithEmailAndPassword(auth, email, pw);
    if (!cred.user.emailVerified) {
      await signOut(auth);
      document.getElementById("vfy-email").textContent = email;
      document.getElementById("verify-notice").classList.remove("hidden");
      document.getElementById("form-login").classList.remove("active");
      setLoading("li-btn", false);
      return;
    }
  } catch (err) { showErr(friendlyErr(err)); setLoading("li-btn", false); }
};

window.doRegister = async (e) => {
  e.preventDefault();
  const name = document.getElementById("rg-name").value.trim();
  const email = document.getElementById("rg-email").value.trim().toLowerCase();
  const phone = document.getElementById("rg-phone").value.trim();
  const pw = document.getElementById("rg-pw").value;
  setLoading("rg-btn", true);
  try {
    const cred = await createUserWithEmailAndPassword(auth, email, pw);
    await updateProfile(cred.user, { displayName: name });
    await sendEmailVerification(cred.user);
    await setDoc(doc(db, "users", cred.user.uid), {
      uid: cred.user.uid, name, email, phone: phone || "", photoURL: "", statusMsg: "Hey! I'm using ChatWave Ultra", createdAt: serverTimestamp()
    }, { merge: true });
    await signOut(auth);
    document.getElementById("vfy-email").textContent = email;
    document.getElementById("form-reg").classList.remove("active");
    document.getElementById("verify-notice").classList.remove("hidden");
  } catch (err) { showErr(friendlyErr(err)); }
  setLoading("rg-btn", false);
};

window.doGoogle = async () => {
  try {
    const provider = new GoogleAuthProvider();
    await signInWithPopup(auth, provider);
    // Profile initialization and E2EE key setup are handled atomically inside onAuthStateChanged
  } catch (err) { showErr(friendlyErr(err)); }
};

window.doForgot = async () => {
  const email = document.getElementById("li-email").value.trim();
  if (!email) { showErr("Enter your email first."); return; }
  try { await sendPasswordResetEmail(auth, email); toast("Password reset email sent!", "ok"); }
  catch (err) { showErr(friendlyErr(err)); }
};

window.doResend = async () => {
  try {
    const email = document.getElementById("li-email").value.trim() || document.getElementById("rg-email").value.trim();
    const pw = document.getElementById("li-pw").value || document.getElementById("rg-pw").value;
    if (email && pw) {
      const cred = await signInWithEmailAndPassword(auth, email, pw);
      await sendEmailVerification(cred.user);
      await signOut(auth);
    }
    toast("Verification email resent!", "ok");
  } catch { toast("Could not resend. Try again.", "err"); }
};

// ── ROBUST REALTIME PRESENCE SYSTEM (Multi-Tab Safe & Instant) ──
let presenceChannel = null;
let offlineTimer = null;
let isSubscribing = false;
const clientSessionId = Math.random().toString(36).substring(2, 9);

function isTabVisible() {
  return document.visibilityState === 'visible';
}

function markTabActiveLocally() {
  if (!currentUser) return;
  try {
    localStorage.setItem(`cw_active_${currentUser.uid}`, Date.now().toString());
    localStorage.setItem(`cw_session_${currentUser.uid}`, clientSessionId);
  } catch {}
}

function hasOtherActiveSessions() {
  if (!currentUser) return false;

  // 1. Check in-memory Supabase presence state (covers other tabs and other devices)
  if (presenceChannel) {
    try {
      const state = presenceChannel.presenceState();
      for (const key in state) {
        const metas = state[key];
        if (!metas || !Array.isArray(metas)) continue;
        for (const m of metas) {
          if (m.uid === currentUser.uid && m.session !== clientSessionId && m.online === true) {
            return true;
          }
        }
      }
    } catch (e) {
      console.warn("hasOtherActiveSessions check error:", e);
    }
  }

  // 2. Check same-browser cross-tab local storage fallback
  try {
    const lastActive = parseInt(localStorage.getItem(`cw_active_${currentUser.uid}`) || '0', 10);
    const activeSession = localStorage.getItem(`cw_session_${currentUser.uid}`);
    if (activeSession && activeSession !== clientSessionId && (Date.now() - lastActive < 30000)) {
      return true;
    }
  } catch {}

  return false;
}

async function reportPresenceDb(isOnline) {
  if (!currentUser) return;
  const nowIso = new Date().toISOString();
  try {
    // Ensure fresh token is cached for the upsert
    await getFirebaseToken(false);
    const { error } = await firebaseApi.from("user_presence").upsert({
      user_id: currentUser.uid,
      is_online: isOnline,
      last_seen: nowIso,
      updated_at: nowIso
    });
    if (error) {
      console.warn("Presence DB update error:", error.message);
    }
  } catch (err) {
    console.warn("Presence DB update exception:", err);
  }
}

function sendBeaconOffline() {
  if (!currentUser) return;
  if (hasOtherActiveSessions()) return;
  const nowIso = new Date().toISOString();
  const url = `${SUPABASE_URL}/rest/v1/user_presence?apikey=${SUPABASE_ANON_KEY}`;
  const payload = JSON.stringify({
    user_id: currentUser.uid,
    is_online: false,
    last_seen: nowIso,
    updated_at: nowIso
  });
  
  const headers = {
    "apikey": SUPABASE_ANON_KEY,
    "Content-Type": "application/json",
    "Prefer": "resolution=merge-duplicates"
  };

  // Attach verified Firebase token so Postgres RLS check passes during unload
  const token = getSynchronousToken(currentUser.uid);
  if (!token) return;
  headers["Authorization"] = `Bearer ${token}`;

  try {
    fetch(url, {
      method: "POST",
      headers,
      body: payload,
      keepalive: true
    }).catch(() => {});
  } catch {}
}

async function trackOnline() {
  if (!currentUser || !presenceChannel || presenceChannel.state !== 'joined') return;
  try {
    await presenceChannel.track({
      uid: currentUser.uid,
      session: clientSessionId,
      online: true,
      updated_at: new Date().toISOString()
    });
  } catch (err) {
    console.warn("Presence track warning:", err);
  }
}

async function startSupabasePresence() {
  if (!supabase || !currentUser || isSubscribing) return;
  isSubscribing = true;

  try {
    if (presenceChannel) {
      try {
        await supabase.removeChannel(presenceChannel);
      } catch (err) {
        console.warn("Failed to remove existing presence channel:", err);
      }
      presenceChannel = null;
    }

    presenceChannel = supabase.channel("online-users", {
      config: { presence: { key: `${currentUser.uid}:${clientSessionId}` } }
    });

    const onPresenceUpdate = () => {
      if (currentPeer && currentPeer.id && !currentPeer.isGroup) {
        syncPeerPresenceState(currentPeer.id);
      }
    };

    presenceChannel
      .on("presence", { event: "sync" }, onPresenceUpdate)
      .on("presence", { event: "join" }, onPresenceUpdate)
      .on("presence", { event: "leave" }, onPresenceUpdate)
      .subscribe(async (status) => {
        reportTest("Presence", status);
        isSubscribing = false;
        if (status === "SUBSCRIBED") {
          if (isTabVisible()) {
            await trackOnline();
            await reportPresenceDb(true);
          }
          if (currentPeer && currentPeer.id && !currentPeer.isGroup) {
            syncPeerPresenceState(currentPeer.id);
          }
        }
      });
  } catch (err) {
    isSubscribing = false;
    console.error("Error setting up presence channel:", err);
  }
}

async function stopSupabasePresence(shouldReportDb = true) {
  if (presenceChannel) {
    try {
      presenceChannel.untrack();
      await supabase.removeChannel(presenceChannel);
    } catch (err) {
      console.warn("Failed to remove presence channel on stop:", err);
    }
    presenceChannel = null;
  }
  isSubscribing = false;
  if (shouldReportDb && currentUser && cachedFirebaseToken && !hasOtherActiveSessions()) {
    try {
      await reportPresenceDb(false);
    } catch (err) {
      console.warn("Failed to report presence offline on stop:", err);
    }
  }
}

// ── TAB & FOCUS LIFECYCLE HANDLERS ──
function handleTabActive() {
  if (!currentUser) return;
  markTabActiveLocally();
  if (offlineTimer) {
    clearTimeout(offlineTimer);
    offlineTimer = null;
  }

  if (!presenceChannel || presenceChannel.state !== 'joined') {
    startSupabasePresence();
  } else {
    trackOnline();
    reportPresenceDb(true);
  }

  if (currentPeer && currentPeer.id && !currentPeer.isGroup) {
    syncPeerPresenceState(currentPeer.id);
  }
}

function handleTabInactive() {
  if (!currentUser) return;
  if (offlineTimer) clearTimeout(offlineTimer);

  // 3-second grace period: prevents rapid flickering on quick tab switching
  offlineTimer = setTimeout(async () => {
    if (document.visibilityState === 'hidden') {
      if (presenceChannel && presenceChannel.state === 'joined') {
        try {
          await presenceChannel.track({
            uid: currentUser.uid,
            session: clientSessionId,
            online: false,
            updated_at: new Date().toISOString()
          });
        } catch {}
      }
      // ONLY update database to offline if no other tab or device is actively online!
      if (!hasOtherActiveSessions()) {
        await reportPresenceDb(false);
      }
    }
  }, 3000);
}

function checkAndRefreshToken() {
  if (currentUser && !isTokenFresh(cachedFirebaseToken, 10 * 60 * 1000)) {
    getFirebaseToken(true).catch(() => {});
  }
}

document.addEventListener('visibilitychange', () => {
  if (document.visibilityState === 'visible') {
    checkAndRefreshToken();
    handleTabActive();
  } else {
    handleTabInactive();
  }
});

window.addEventListener('pageshow', () => {
  checkAndRefreshToken();
  handleTabActive();
});
window.addEventListener('focus', () => {
  checkAndRefreshToken();
  handleTabActive();
});
window.addEventListener('online', checkAndRefreshToken);

window.addEventListener('pagehide', () => {
  sendBeaconOffline();
});

window.addEventListener('beforeunload', () => {
  sendBeaconOffline();
});

// Periodic heartbeat (every 25s) to guarantee presence channel stays joined & token stays fresh
setInterval(() => {
  const now = Date.now();
  const elapsed = now - lastHeartbeatTick;
  lastHeartbeatTick = now;

  // OS Sleep / Wake detection: if elapsed > 35s, machine was suspended or throttled
  const wasAsleep = elapsed > 35000;

  if (currentUser) {
    // Proactive token refresh: if machine woke up or token expires within 10 minutes
    if (wasAsleep || !isTokenFresh(cachedFirebaseToken, 10 * 60 * 1000)) {
      getFirebaseToken(true).catch(() => {});
    }

    if (document.visibilityState === 'visible') {
      markTabActiveLocally();
      if (!presenceChannel || presenceChannel.state !== 'joined') {
        startSupabasePresence();
      } else {
        trackOnline();
      }
    }
  }
}, 25000);

window.doLogout = async () => {
  // 1. Report offline to PostgreSQL while still authenticated with valid JWT
  try {
    if (!hasOtherActiveSessions()) {
      await Promise.race([
        reportPresenceDb(false),
        new Promise(resolve => setTimeout(resolve, 2500))
      ]);
    }
  } catch (err) {
    console.warn("Logout presence report error:", err);
  }

  // 2. Tear down Supabase Realtime channel without triggering a redundant DB write
  await stopSupabasePresence(false);

  // 3. Clear token refresh timer
  if (tokenRefreshTimer) {
    clearInterval(tokenRefreshTimer);
    tokenRefreshTimer = null;
  }

  // 4. Remove local active-tab markers, auth token cache, and local private keys
  if (currentUser) {
    try {
      localStorage.removeItem(`cw_active_${currentUser.uid}`);
      localStorage.removeItem(`cw_session_${currentUser.uid}`);
      localStorage.removeItem(`cw_jwt_${currentUser.uid}`);
      localStorage.removeItem(`privKey_${currentUser.uid}`);
      localStorage.removeItem(`privKeysHistory_${currentUser.uid}`);
    } catch {}
  }
  try { sessionStorage.removeItem(PENDING_KEY_RESET_STORAGE); } catch {}

  // 5. Clear in-memory cryptographic caches & vault state
  myPrivateKey = null;
  myKeyId = null;
  myPrivateKeysById.clear();
  myPrivateKeyStringsById.clear();
  convSharedKeysCache.clear();
  usersCache.clear();
  if (currentVaultContext.cooldownTimer) {
    clearInterval(currentVaultContext.cooldownTimer);
    currentVaultContext.cooldownTimer = null;
  }
  currentVaultContext.userDbData = null;
  currentVaultContext.vaultData = null;
  currentVaultContext.unlockedPrivKeyStr = null;
  currentVaultContext.unlockedKeyId = null;
  currentVaultContext.generatedRecoveryKey = null;
  currentVaultContext.recoverySettingsPin = null;
  currentVaultContext.wrongAttempts = 0;
  currentVaultContext.cooldownUntil = 0;
  if (currentVaultContext.pendingResolve) {
    const r = currentVaultContext.pendingResolve;
    currentVaultContext.pendingResolve = null;
    r(false);
  }
  document.getElementById("vault-lock-screen")?.classList.add("hidden");

  // 6. Clear cached token
  cachedFirebaseToken = null;
  cachedTokenExpMs = 0;

  // 7. Sign out from Firebase Auth
  await signOut(auth);
};

const friendlyErr = (err) => {
  const m = { "auth/user-not-found": "No account with that email.", "auth/wrong-password": "Incorrect password.", "auth/invalid-credential": "Incorrect password or credentials.", "auth/email-already-in-use": "Email already registered.", "auth/invalid-email": "Invalid email address.", "auth/weak-password": "Password too weak (min 6 chars).", "auth/too-many-requests": "Too many attempts. Try again later.", "auth/popup-closed-by-user": "Google sign-in cancelled.", "auth/popup-blocked": "Popup blocked by browser. Allow popups or retry." };
  return m[err.code] || err.message || "Something went wrong.";
};

// ── AUTH STATE ──
let unsubMyUserDoc = null;

async function checkPendingGoogleResetRedirect(user) {
  let rawPending = null;
  try { rawPending = sessionStorage.getItem(PENDING_KEY_RESET_STORAGE); } catch {}
  let pending = null;
  if (rawPending) {
    try { pending = JSON.parse(rawPending); } catch {}
  }

  let redirectRes = null;
  let redirectErr = null;
  try {
    redirectRes = await getRedirectResult(auth);
  } catch (err) {
    redirectErr = err;
  }

  if (!pending || pending.uid !== user.uid || (Date.now() - (pending.ts || 0)) > 10 * 60 * 1000) {
    try { sessionStorage.removeItem(PENDING_KEY_RESET_STORAGE); } catch {}
    return null;
  }

  try { sessionStorage.removeItem(PENDING_KEY_RESET_STORAGE); } catch {}
  if (redirectErr) {
    return { resumed: false, errorMsg: friendlyErr(redirectErr) };
  }
  if (redirectRes && redirectRes.user?.uid === user.uid) {
    return { resumed: true };
  }
  return { resumed: false, errorMsg: "Google identity verification was cancelled." };
}

onAuthStateChanged(auth, async (user) => {
  const sessionSeq = ++activeAuthSessionSeq;
  if (supabase || !user) resetRealtime();

  if (unsubMyUserDoc) {
    unsubMyUserDoc();
    unsubMyUserDoc = null;
  }

  if (user && user.emailVerified) {
    currentUser = user;
    // Populate synchronous Firebase token cache for Supabase RLS
    await getFirebaseToken(true);
    if (sessionSeq !== activeAuthSessionSeq) return;

    if (tokenRefreshTimer) clearInterval(tokenRefreshTimer);
    tokenRefreshTimer = setInterval(() => {
      getFirebaseToken(true).catch(() => {});
    }, 45 * 60 * 1000);

    const redirectResetOutcome = await checkPendingGoogleResetRedirect(user);
    if (sessionSeq !== activeAuthSessionSeq) return;

    // Strict Zero-Knowledge Vault Boot (blocks #app-screen until keys unlocked/setup/reset)
    const boot = await bootstrapUserVault(user, sessionSeq, redirectResetOutcome);
    if (sessionSeq !== activeAuthSessionSeq || boot?.aborted || !boot?.unlocked || !myPrivateKey) {
      return;
    }

    const myUserData = boot.serverData || currentVaultContext.userDbData;

    // Write basic profile fields ONLY (never overwrite E2EE keys here)
    const profileUpdate = {
      uid: user.uid,
      name: myUserData?.name || user.displayName || "User",
      email: (user.email || myUserData?.email || "").toLowerCase(),
      phone: myUserData?.phone || "",
      photoURL: myUserData?.photoURL || user.photoURL || "",
      statusMsg: myUserData?.statusMsg || "Hey! I'm using ChatWave Ultra",
      ...(myUserData?.createdAt ? {} : { createdAt: serverTimestamp() })
    };

    await setDoc(doc(db, "users", user.uid), profileUpdate, { merge: true });
    if (sessionSeq !== activeAuthSessionSeq) return;

    document.getElementById("vault-lock-screen")?.classList.add("hidden");
    document.getElementById("splash-screen").classList.remove("active");
    document.getElementById("auth-screen").classList.remove("active");
    document.getElementById("app-screen").classList.add("active");
    loadMyProfile();
    updatePrivacySettingsUI();
    setupNotifications();
    // ── Pre-load blocked list BEFORE first listenConversations call ──
    myBlockedUsers = myUserData?.blockedUsers || [];
    listenConversations();
    startIncomingCallsListener(user.uid);
    connectRealtime(user, sessionSeq);
    // ── Live-sync blocked users from Firestore ──
    unsubMyUserDoc = onSnapshot(doc(db, "users", user.uid), (snap) => {
      const prev = [...myBlockedUsers];
      myBlockedUsers = snap.data()?.blockedUsers || [];
      if (JSON.stringify(prev) !== JSON.stringify(myBlockedUsers)) {
        if (unsubConvs) { unsubConvs(); unsubConvs = null; }
        listenConversations();
        if (currentPeer && currentPeer.id && !currentPeer.isGroup && myBlockedUsers.includes(currentPeer.id)) {
          closeChat();
          toast('Chat closed — you blocked this user.', 'info');
        }
      }
    });
  } else {
    if (tokenRefreshTimer) {
      clearInterval(tokenRefreshTimer);
      tokenRefreshTimer = null;
    }
    cachedFirebaseToken = null;
    cachedTokenExpMs = 0;
    myPrivateKey = null;
    myKeyId = null;
    myPrivateKeysById.clear();
    myPrivateKeyStringsById.clear();
    convSharedKeysCache.clear();
    stopSupabasePresence(false);
    stopIncomingCallsListener();
    endActiveCallUI();
    currentUser = null;
    document.getElementById("vault-lock-screen")?.classList.add("hidden");
    document.getElementById("splash-screen").classList.remove("active");
    document.getElementById("auth-screen").classList.add("active");
    document.getElementById("app-screen").classList.remove("active");
    if (unsubConvs) { unsubConvs(); unsubConvs = null; }
    if (unsubMsgs) { unsubMsgs(); unsubMsgs = null; }
    if (unsubPeerPresence) { unsubPeerPresence(); unsubPeerPresence = null; }
  }
});

// ── NOTIFICATIONS ──
async function setupNotifications() {
  // Register Service Worker
  if ('serviceWorker' in navigator) {
    try {
      swRegistration = await navigator.serviceWorker.register('/sw.js');
    } catch (e) { console.warn('SW registration failed:', e); }
  }
  // Request notification permission
  if ('Notification' in window && Notification.permission === 'default') {
    const perm = await Notification.requestPermission();
    if (perm === 'granted') toast('🔔 Notifications enabled!', 'ok');
  }
}

// ── SINGLETON AUDIO CONTEXT MANAGER (SC-07) ──────────────────────────
// Browsers restrict tabs to at most 6 active AudioContext hardware instances.
// We maintain a single shared AudioContext across the entire app lifecycle.
let sharedAudioCtx = null;
let activeToneNodes = [];

function getSharedAudioContext() {
  try {
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return null;
    if (!sharedAudioCtx || sharedAudioCtx.state === "closed") {
      sharedAudioCtx = new AudioCtx();
    }
    if (sharedAudioCtx.state === "suspended") {
      sharedAudioCtx.resume().catch(() => {});
    }
    return sharedAudioCtx;
  } catch (err) {
    console.warn("[Audio] Failed to initialize shared AudioContext:", err);
    return null;
  }
}

// Automatically unlock AudioContext on first user interaction to satisfy browser autoplay policy
(function initAudioContextUnlock() {
  const unlockEvents = ["click", "touchstart", "keydown"];
  const unlock = () => {
    if (sharedAudioCtx && sharedAudioCtx.state === "suspended") {
      sharedAudioCtx.resume().catch(() => {});
    }
    unlockEvents.forEach(evt => document.removeEventListener(evt, unlock, { capture: true }));
  };
  unlockEvents.forEach(evt => document.addEventListener(evt, unlock, { capture: true, passive: true }));
})();

window.playNotifSound = function() {
  if (localStorage.getItem("chatwave_sound_enabled") === "false") return;
  try {
    const ctx = getSharedAudioContext();
    if (!ctx) return;

    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.connect(gain);
    gain.connect(ctx.destination);

    const now = ctx.currentTime;
    osc.frequency.setValueAtTime(880, now);
    osc.frequency.setValueAtTime(660, now + 0.1);
    gain.gain.setValueAtTime(0.3, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + 0.4);

    osc.onended = () => {
      try {
        osc.disconnect();
        gain.disconnect();
      } catch (_) {}
    };

    osc.start(now);
    osc.stop(now + 0.4);
  } catch (e) { /* audio not supported */ }
};

function playNotifSound() {
  window.playNotifSound();
}

function updateTitleBadge(count) {
  totalUnread = count;
  document.title = count > 0 ? `(${count}) ChatWave Ultra` : 'ChatWave Ultra';
  const unreadBadge = document.getElementById("unread-pill-badge");
  if (unreadBadge) {
    unreadBadge.textContent = count;
    unreadBadge.classList.toggle("hidden", count <= 0);
  }
  const railDot = document.getElementById("rail-unread-dot");
  if (railDot) {
    railDot.classList.toggle("hidden", count <= 0);
  }
}

function showBrowserNotif(title, body) {
  if (!('Notification' in window) || Notification.permission !== 'granted') return;
  // Don't notify if tab is focused
  if (document.visibilityState === 'visible' && document.hasFocus()) return;
  if (swRegistration) {
    // Use Service Worker for rich notification
    swRegistration.active?.postMessage({
      type: 'SHOW_NOTIFICATION',
      title,
      body,
      icon: '/icon.png',
      tag: 'chatwave-msg'
    });
  } else {
    // Fallback: direct Notification API
    new Notification(title, { body, icon: '/icon.png', tag: 'chatwave-msg' });
  }
}

// ── PROFILE ──
async function loadMyProfile() {
  const snap = await getDoc(doc(db, "users", currentUser.uid));
  if (!snap.exists()) return;
  const d = snap.data();
  document.getElementById("my-name").textContent = d.name || currentUser.displayName || "You";
  avatarEl(document.getElementById("my-av"), d.name, d.photoURL);
  const railAv = document.getElementById("rail-my-av");
  if (railAv) avatarEl(railAv, d.name, d.photoURL);

  const sbName = document.getElementById("settings-sb-name");
  if (sbName) sbName.textContent = d.name || currentUser.displayName || "You";
  const sbStatus = document.getElementById("settings-sb-status");
  if (sbStatus) sbStatus.textContent = d.statusMsg || "Available ⚡";
  const sbAv = document.getElementById("settings-sb-av");
  if (sbAv) avatarEl(sbAv, d.name, d.photoURL);

  const pfAv = document.getElementById("pf-av");
  if (pfAv) pfAv.innerHTML = d.photoURL ? `<img src="${esc(d.photoURL)}"/>` : esc(initials(d.name));
  const removePfBtn = document.getElementById("btn-remove-pf-av");
  if (removePfBtn) removePfBtn.classList.toggle("hidden", !d.photoURL);

  const pfName = document.getElementById("pf-name");
  if (pfName) pfName.value = d.name || "";
  const pfStatus = document.getElementById("pf-status");
  if (pfStatus) pfStatus.value = d.statusMsg || "";
  const pfPhone = document.getElementById("pf-phone");
  if (pfPhone) pfPhone.value = d.phone || "";
  const pfEmail = document.getElementById("pf-email");
  if (pfEmail) pfEmail.textContent = d.email || currentUser.email;
  if (currentUser.emailVerified) document.getElementById("pf-verified")?.classList.remove("hidden");
}

window.saveProfile = async () => {
  const name = document.getElementById("pf-name")?.value.trim() || "";
  const statusMsg = document.getElementById("pf-status")?.value.trim() || "";
  const phone = document.getElementById("pf-phone")?.value.trim() || "";
  try {
    const profileData = { name, statusMsg, phone };
    await updateDoc(doc(db, "users", currentUser.uid), profileData);
    
    // Update local cache
    const existingCache = usersCache.get(currentUser.uid) || {};
    usersCache.set(currentUser.uid, { ...existingCache, ...profileData });

    await updateProfile(currentUser, { displayName: name });
    document.getElementById("my-name").textContent = name;
    avatarEl(document.getElementById("my-av"), name, currentUser.photoURL);
    const railAv = document.getElementById("rail-my-av");
    if (railAv) avatarEl(railAv, name, currentUser.photoURL);

    const sbName = document.getElementById("settings-sb-name");
    if (sbName) sbName.textContent = name;
    const sbStatus = document.getElementById("settings-sb-status");
    if (sbStatus) sbStatus.textContent = statusMsg || "Available ⚡";

    closeModal("profile-modal");
    toast("Profile updated successfully! ✓", "ok");
  } catch (err) {
    console.error("saveProfile error:", err);
    toast("Failed to update profile.", "err");
  }
};

window.uploadAv = (e) => {
  const file = e.target.files[0];
  if (!file) return;
  e.target.value = "";
  openCropModal(file, "account");
};

window.removeProfilePhoto = async () => {
  if (!confirm("Remove your profile photo and revert to initials?")) return;
  try {
    toast("Removing photo...", "info");
    await updateDoc(doc(db, "users", currentUser.uid), { photoURL: "" });
    const existingCache = usersCache.get(currentUser.uid) || {};
    usersCache.set(currentUser.uid, { ...existingCache, photoURL: "" });
    await updateProfile(currentUser, { photoURL: "" });

    const name = currentUser.displayName || "You";
    const pfAv = document.getElementById("pf-av");
    if (pfAv) pfAv.innerHTML = esc(initials(name));
    avatarEl(document.getElementById("my-av"), name, "");
    const railAv = document.getElementById("rail-my-av");
    if (railAv) avatarEl(railAv, name, "");
    const sbAv = document.getElementById("settings-sb-av");
    if (sbAv) avatarEl(sbAv, name, "");

    const removeBtn = document.getElementById("btn-remove-pf-av");
    if (removeBtn) removeBtn.classList.add("hidden");

    toast("Profile photo removed ✓", "ok");
  } catch (err) {
    console.error("removeProfilePhoto error:", err);
    toast("Failed to remove photo: " + err.message, "err");
  }
};

window.deleteAccount = async () => {
  if (!confirm("Delete your account? This cannot be undone.")) return;
  try {
    await deleteDoc(doc(db, "users", currentUser.uid, "private", "vault")).catch(() => {});
    await deleteDoc(doc(db, "users", currentUser.uid));
    await deleteUser(currentUser);
    toast("Account deleted.", "ok");
  } catch { toast("Re-login required to delete account.", "err"); }
};

async function decryptConvLastMsg(conv, peerId, peerData) {
  if (conv.lastMsgEncrypted && conv.lastMsg) {
    if (!myPrivateKey || !peerData) return "🔒 Encrypted message";
    const meta = {
      senderKeyId: conv.lastMsgSenderKeyId || null,
      recipientKeyId: conv.lastMsgRecipientKeyId || null
    };
    const isSenderMe = conv.lastMsgSenderId ? conv.lastMsgSenderId === currentUser.uid : null;
    const tryOrder = isSenderMe !== null ? [isSenderMe] : [true, false];

    let activePeerData = await refreshPeerDataForUnknownKey(
      peerId,
      peerData,
      { senderKeyId: meta.senderKeyId },
      Boolean(isSenderMe)
    );

    for (const senderFlag of tryOrder) {
      const candidates = await getCandidateDecryptKeys(conv.id, meta, activePeerData, senderFlag);
      if (candidates.length === 0) continue;
      const res = await tryDecryptWithCandidates(candidates, (key) =>
        tryDecryptFieldWithIv(conv.lastMsg, conv.lastMsgIv, key)
      );
      if (res.ok && res.value) return res.value;
    }
    return "🔒 Encrypted message";
  }
  if (!conv.lastMsgEncrypted && conv.lastMsg) {
    return conv.lastMsg;
  }
  if (conv.lastMessage) return conv.lastMessage;
  return peerData?.statusMsg || "Available";
}

// ── CONVERSATIONS ──
let prevUnreadTotal = 0; // track previous total to detect new incoming messages
function listenConversations() {
  const q = query(collection(db, "conversations"), where("participants", "array-contains", currentUser.uid));
  unsubConvs = onSnapshot(q, async (snap) => {
    const list = document.getElementById("conv-list");
    const empty = document.getElementById("empty-convs");
    
    // Generate a unique ID for this render pass to abort stale updates
    const currentRenderId = Date.now().toString() + Math.random().toString();
    list.dataset.renderId = currentRenderId;

    if (snap.empty) { 
      list.innerHTML = "";
      list.appendChild(empty);
      empty.classList.remove("hidden"); 
      allConvs = [];
      return; 
    }
    
    const docs = snap.docs.map(d => ({ id: d.id, ...d.data() }));
    docs.sort((a, b) => {
      const ta = a.lastAt?.toMillis?.() || 0;
      const tb = b.lastAt?.toMillis?.() || 0;
      return tb - ta;
    });

    let unreadTotal = 0;
    const validDocs = [];
    allConvs = [];

    for (const data of docs) {
      if (data.hiddenUI?.[currentUser.uid] === true) {
        if (currentConvId === data.id) {
          closeChat();
          toast("This conversation was deleted.", "info");
        }
        continue;
      }
      
      // Block filter only applies to 1:1 direct chats
      if (!data.isGroup) {
        const peerId = data.participants?.find(p => p !== currentUser.uid);
        if (peerId && myBlockedUsers.includes(peerId)) continue; // ── block filter
      }
      
      if (currentConvId === data.id) {
        currentConv = data;
        const newClearedAt = data.cleared?.[currentUser.uid] || null;
        const oldMs = myClearedAt?.toMillis?.() || 0;
        const newMs = newClearedAt?.toMillis?.() || 0;
        
        if (newMs > oldMs) {
          myClearedAt = newClearedAt;
          listenMessages(currentConvId); // Re-run the message listener with the new filter
        }
      }
      unreadTotal += (data.unread || {})[currentUser.uid] || 0;
      validDocs.push(data);
      allConvs.push(data);
    }
    
    // Zero-Cost Blue Ticks: Live sync without reloading DOM (1:1 only)
    if (currentConvId && (!currentConv || !currentConv.isGroup)) {
      updateBlueTicks(currentConvId);
    }

    // Pre-fetch peers in parallel to preserve order and prevent race conditions
    const renderItems = await Promise.all(validDocs.map(async conv => {
      if (conv.isGroup) {
        const peer = {
          name: conv.groupName || "Group Chat",
          photoURL: conv.groupPhotoURL || "",
          isGroup: true
        };
        return { conv, peerId: null, peer };
      }

      const peerId = conv.participants?.find(p => p !== currentUser.uid);
      if (!peerId) return null;
      
      // Fetch user profile from cache (or Firestore if not cached)
      const cached = await fetchUserCached(peerId);
      const decryptedPreview = await decryptConvLastMsg(conv, peerId, cached);
      const peer = cached 
          ? { name: cached.name, photoURL: cached.photoURL, isGroup: false } 
          : { name: "Unknown", photoURL: "", isGroup: false };
      
      return { conv: { ...conv, _decryptedLastMsg: decryptedPreview }, peerId, peer };
    }));

    // Abort if another snapshot arrived while we were fetching
    if (list.dataset.renderId !== currentRenderId) return;

    // Synchronously update the DOM
    list.innerHTML = "";
    list.appendChild(empty);

    if (renderItems.length === 0) {
      empty.classList.remove("hidden");
    } else {
      empty.classList.add("hidden");
      for (const item of renderItems) {
        if (!item) continue;
        renderConvItemSync(item.conv, item.peerId, item.peer, list);
      }
      const searchVal = document.getElementById("search-inp")?.value?.toLowerCase() || "";
      applyConvFilters(searchVal);
    }

    updateTitleBadge(unreadTotal);
    // ── Global notification: fire when unread total rises (message in any conversation) ──
    if (unreadTotal > prevUnreadTotal) {
      playNotifSound();
      showBrowserNotif('New Message', 'You have a new message');
    }
    prevUnreadTotal = unreadTotal;
  });
}

function updateBlueTicks(convId) {
  if (currentConvId !== convId) return;
  const convData = allConvs.find(c => c.id === convId);
  if (!convData) return;
  
  const peerReadId = convData.lastReadId?.[currentPeer?.id];
  const peerReadTs = convData.lastReadTs?.[currentPeer?.id]?.toMillis?.() || 0;
  
  const myMsgs = Array.from(document.querySelectorAll(".msg-row.me"));
  let foundBoundary = false;
  
  // Loop backwards (from newest message at the bottom, to oldest at the top)
  for (let i = myMsgs.length - 1; i >= 0; i--) {
    const row = myMsgs[i];
    const statusSpan = row.querySelector(".msg-status");
    if (!statusSpan) continue;
    
    const msgTime = parseInt(row.dataset.createdAt || "0", 10);
    if (msgTime === 0) {
      // Message is still pending write
      statusSpan.className = "msg-status sent";
      continue;
    }
    
    // 1. EXACT ID MATCH: Bypasses time completely. If we hit the ID they saw, this and everything above is read.
    if (row.dataset.id === peerReadId) {
      foundBoundary = true;
    }
    
    // 2. TIMESTAMP FALLBACK: Only triggers if the exact message ID was soft-deleted from the DOM
    if (!foundBoundary && peerReadTs > 0 && msgTime <= peerReadTs) {
      foundBoundary = true;
    }
    
    statusSpan.className = `msg-status ${foundBoundary ? 'read' : 'sent'}`;
  }
}

function renderConvItemSync(conv, peerId, peer, container) {
  const item = document.createElement("div");
  const isGroup = !!(conv.isGroup || peer.isGroup);
  item.className = `conv-item${conv.id === currentConvId ? " active" : ""}${isGroup ? " group-conv-item" : ""}`;
  item.id = `conv-${conv.id}`;
  item.dataset.isGroup = isGroup ? "true" : "false";
  item.onclick = () => openChat(conv.id, peerId, peer, conv);
  const unread = (conv.unread || {})[currentUser.uid] || 0;
  
  if (isGroup) {
    const memberCount = (conv.participants || []).length;
    const subText = conv.lastMsg || conv.groupDesc || `${memberCount} members`;
    const photo = conv.groupPhotoURL || peer.photoURL;
    const avContent = photo
      ? `<img src="${esc(photo)}"/>`
      : `<span class="material-symbols-outlined group-glyph">groups</span>`;
    item.innerHTML = `
      <div class="av ${photo ? '' : 'group-av'}">${avContent}</div>
      <div class="conv-meta">
        <div class="conv-name">${esc(conv.groupName || peer.name)}</div>
        <div class="conv-last">${esc(subText)}</div>
      </div>
      <div class="conv-right">
        <span class="conv-time">${esc(fmtTime(conv.lastAt))}</span>
        ${unread > 0 ? `<span class="unread-badge">${unread}</span>` : ""}
      </div>`;
  } else {
    const subText = conv._decryptedLastMsg || usersCache.get(peerId)?.statusMsg || "Available";

    item.innerHTML = `
      <div class="av">${peer.photoURL ? `<img src="${esc(peer.photoURL)}"/>` : esc(initials(peer.name))}</div>
      <div class="conv-meta">
        <div class="conv-name">${esc(peer.name)}</div>
        <div class="conv-last">${esc(subText)}</div> 
      </div>
      <div class="conv-right">
        <span class="conv-time">${esc(fmtTime(conv.lastAt))}</span>
        ${unread > 0 ? `<span class="unread-badge">${unread}</span>` : ""}
      </div>`;
  }
  container.appendChild(item);
}

let activeConvFilter = "all";

window.setConvFilter = (filterType) => {
  activeConvFilter = filterType;
  document.querySelectorAll(".filter-pills .pill").forEach(p => p.classList.remove("active"));
  const btn = document.getElementById(`filter-${filterType}`);
  if (btn) btn.classList.add("active");

  const searchVal = document.getElementById("search-inp")?.value?.toLowerCase() || "";
  applyConvFilters(searchVal);
};

window.filterConvs = (val) => {
  applyConvFilters((val || "").toLowerCase());
};

function applyConvFilters(searchVal) {
  document.querySelectorAll(".conv-item").forEach(el => {
    const name = el.querySelector(".conv-name")?.textContent.toLowerCase() || "";
    const hasUnread = !!el.querySelector(".unread-badge");
    const isGroup = el.dataset.isGroup === "true";
    const matchesSearch = name.includes(searchVal);

    if (!matchesSearch) {
      el.style.display = "none";
      return;
    }

    if (activeConvFilter === "unread") {
      el.style.display = hasUnread ? "" : "none";
    } else if (activeConvFilter === "groups") {
      el.style.display = isGroup ? "" : "none";
    } else {
      el.style.display = "";
    }
  });
}

// ── FIND USER ──
let findTimer = null;
window.findUser = (val) => {
  clearTimeout(findTimer);
  const res = document.getElementById("find-result");
  if (!val || val.length < 3) { res.innerHTML = ""; return; }
  findTimer = setTimeout(async () => {
    res.innerHTML = `<div style="color:var(--text3);font-size:.82rem;padding:8px 0">Searching…</div>`;
    const q = query(collection(db, "users"), where("email", "==", val.trim().toLowerCase()), limit(1));
    const snap = await getDocs(q);
    if (snap.empty || snap.docs[0].id === currentUser.uid) {
      res.innerHTML = `<div class="uc-notfound">No user found with that email.</div>`; return;
    }
    const peer = { id: snap.docs[0].id, ...snap.docs[0].data() };
    const isBlocked = myBlockedUsers.includes(peer.id);
    res.innerHTML = `
      <div class="user-card">
        <div class="av">${peer.photoURL ? `<img src="${esc(peer.photoURL)}"/>` : esc(initials(peer.name))}</div>
        <div class="uc-info">
          <div class="uc-name">${esc(peer.name)}${isBlocked ? ' <span style="color:var(--red);font-size:.72rem">🚫 Blocked</span>' : ''}</div>
          <div class="uc-email">${esc(peer.email)}</div>
        </div>
        ${isBlocked
          ? `<button class="btn-unblock" onclick="unblockUser('${esc(peer.id)}')">✓ Unblock</button>`
          : `<button class="btn-primary" onclick="startChat('${esc(peer.id)}')">Chat</button>`
        }
      </div>`;
  }, 500);
};

window.startChat = async (peerId) => {
  try {
    closeModal("new-chat-modal");
    const ids = [currentUser.uid, peerId].sort();
    const convId = ids.join("_");

    // Try unhiding existing conversation first (preserves lastMsg and unread counts).
    // Only create defaults when the conversation doc does not yet exist.
    let updatedExisting = false;
    try {
      await updateDoc(doc(db, "conversations", convId), {
        [`hiddenUI.${currentUser.uid}`]: false
      });
      updatedExisting = true;
    } catch {
      updatedExisting = false;
    }

    if (!updatedExisting) {
      await setDoc(doc(db, "conversations", convId), {
        participants: ids,
        lastMsg: "",
        lastAt: serverTimestamp(),
        unread: {},
        hiddenUI: { [currentUser.uid]: false }
      }, { merge: true });
    }

    const peerSnap = await getDoc(doc(db, "users", peerId));
    const peer = peerSnap.exists() ? peerSnap.data() : { name: "Unknown", photoURL: "" };
    if (peerSnap.exists()) usersCache.set(peerId, peer);
    openChat(convId, peerId, peer);
  } catch (err) {
    console.error("startChat error:", err);
    toast("Could not start chat: " + err.message, "err");
  }
};

// ── PEER PRESENCE INSPECTOR ──
function checkPeerIsLive(peerId, newerThanMs = null) {
  if (!presenceChannel || !peerId) return false;
  try {
    const state = presenceChannel.presenceState();
    for (const key in state) {
      const metas = state[key];
      if (metas && (key.startsWith(peerId) || metas.some(m => m.uid === peerId))) {
        for (const m of metas) {
          if (m && m.online === true) {
            if (newerThanMs !== null && Number.isFinite(newerThanMs)) {
              const metaTime = m.updated_at ? new Date(m.updated_at).getTime() : 0;
              if (metaTime > newerThanMs) {
                return true;
              }
            } else {
              return true;
            }
          }
        }
      }
    }
  } catch (e) {
    console.warn("checkPeerIsLive error:", e);
  }
  return false;
}

function renderPeerPresenceUI(isOnline, lastSeenIso) {
  const st = document.getElementById("peer-status");
  if (!st) return;
  if (amIBlocked) {
    st.textContent = "offline";
    st.className = "peer-status";
    return;
  }

  let lastSeenMs = 0;
  if (lastSeenIso) {
    lastSeenMs = new Date(lastSeenIso).getTime();
  }

  if (isOnline) {
    st.textContent = "online";
    st.className = "peer-status online";
  } else {
    st.textContent = lastSeenMs > 0 ? `last seen ${fmtTime(lastSeenMs)}` : "offline";
    st.className = "peer-status";
  }
}

function syncPeerPresenceState(peerId) {
  if (!peerId || amIBlocked) return;
  const isLive = checkPeerIsLive(peerId);
  if (isLive) {
    renderPeerPresenceUI(true, null);
  }

  firebaseApi
    .from("user_presence")
    .select("is_online, last_seen, updated_at")
    .eq("user_id", peerId)
    .maybeSingle()
    .then(({ data }) => {
      if (data) {
        let live = data.is_online === true;
        if (!live) {
          const dbTime = data.updated_at || data.last_seen
            ? new Date(data.updated_at || data.last_seen).getTime()
            : Date.now();
          live = checkPeerIsLive(peerId, dbTime);
        }
        renderPeerPresenceUI(live, data.last_seen);
      } else if (!isLive) {
        renderPeerPresenceUI(false, null);
      }
    })
    .catch(() => {
      if (!checkPeerIsLive(peerId)) {
        renderPeerPresenceUI(false, null);
      }
    });
}

function listenPeerSupabasePresence(peerId) {
  if (amIBlocked) {
    renderPeerPresenceUI(false, null);
    return () => {};
  }

  // 1. Instant check against Realtime Presence Room
  syncPeerPresenceState(peerId);

  // 2. Listen for Postgres changes on user_presence table for this peer
  const client = supabase;
  if (!client) {
    let remove;
    const ready = () => {
      if (currentPeer?.id === peerId) remove = listenPeerSupabasePresence(peerId);
    };
    window.addEventListener("cw-realtime-ready", ready, { once: true });
    return () => {
      window.removeEventListener("cw-realtime-ready", ready);
      remove?.();
    };
  }
  const subChannel = client
    .channel(`peer-presence-${peerId}-${Date.now()}`)
    .on("postgres_changes", {
      event: "*",
      schema: "public",
      table: "user_presence",
      filter: `user_id=eq.${peerId}`
    }, (payload) => {
      if (payload.new) {
        let live = payload.new.is_online === true;
        if (!live) {
          // Database explicitly reported offline (e.g. tab closed or logged out).
          // Check if there is an active in-memory presence meta strictly newer
          // than the database update (e.g. from another tab/device that came online after).
          // Otherwise, any remaining in-memory presence is stale Phoenix state waiting for socket timeout.
          const dbTime = payload.new.updated_at || payload.new.last_seen
            ? new Date(payload.new.updated_at || payload.new.last_seen).getTime()
            : Date.now();
          live = checkPeerIsLive(peerId, dbTime);
        }
        renderPeerPresenceUI(live, payload.new.last_seen);
      } else {
        renderPeerPresenceUI(false, null);
      }
    })
    .subscribe(status => {
      if (currentPeer?.id === peerId && client === supabase) reportTest("Peer updates", status);
    });

  return () => {
    if (subChannel) {
      client.removeChannel(subChannel).catch((err) => {
        console.warn("Failed to remove peer presence channel:", err);
      });
    }
  };
}

// ── CHAT ──
window.openChat = async (convId, peerId, peer, convObj) => {
  const convData = convObj || allConvs.find(c => c.id === convId);
  const isGroup = !!(convData?.isGroup || peer?.isGroup || (!peerId && !peer?.id));

  if (!isGroup) {
    // Guard: you (the current user) blocked this person — you cannot open their chat
    if (myBlockedUsers.includes(peerId)) {
      toast('You blocked this user. Unblock them first to chat.', 'err');
      return;
    }
  }

  currentConvId = convId;
  currentConv = convData || null;

  if (unsubPeerPresence) {
    unsubPeerPresence();
    unsubPeerPresence = null;
  }

  // Toggle call buttons for group vs 1:1
  const btnVoice = document.getElementById("btn-voice-call");
  const btnVideo = document.getElementById("btn-video-call");
  if (btnVoice) btnVoice.classList.toggle("hidden", isGroup);
  if (btnVideo) btnVideo.classList.toggle("hidden", isGroup);

  if (isGroup) {
    currentPeer = {
      id: null,
      isGroup: true,
      name: convData?.groupName || peer?.name || "Group",
      photoURL: convData?.groupPhotoURL || ""
    };
    amIBlocked = false;

    document.getElementById("welcome").classList.add("hidden");
    document.getElementById("chat-view").classList.remove("hidden");
    document.getElementById("peer-name").textContent = currentPeer.name;

    const memberCount = (convData?.participants || []).length;
    const peerStatusEl = document.getElementById("peer-status");
    if (peerStatusEl) {
      peerStatusEl.textContent = `${memberCount} members • Tap for group info`;
      peerStatusEl.className = "peer-status";
    }

    const peerAv = document.getElementById("peer-av");
    if (peerAv) {
      const gPhoto = convData?.groupPhotoURL || currentPeer?.photoURL;
      if (gPhoto) {
        peerAv.className = "av";
        peerAv.innerHTML = `<img src="${esc(gPhoto)}"/>`;
      } else {
        peerAv.className = "av group-av";
        peerAv.innerHTML = `<span class="material-symbols-outlined group-glyph">groups</span>`;
      }
    }
  } else {
    currentPeer = { id: peerId, ...peer, isGroup: false };
    
    // Fetch peer info from cache (or Firestore if needed)
    const peerData = await fetchUserCached(peerId);
    if (peerData) {
      currentPeer = { id: peerId, ...peer, ...peerData, isGroup: false };
    }

    // ── SHADOW BLOCK: check if the peer has blocked ME ──
    amIBlocked = (peerData?.blockedUsers || []).includes(currentUser.uid);

    document.getElementById("welcome").classList.add("hidden");
    document.getElementById("chat-view").classList.remove("hidden");
    document.getElementById("peer-name").textContent = currentPeer.name || peer.name;
    const peerAv = document.getElementById("peer-av");
    if (peerAv) {
      peerAv.className = "av";
      avatarEl(peerAv, currentPeer.name || peer.name, currentPeer.photoURL || peer.photoURL);
    }
  }

  document.querySelectorAll(".conv-item").forEach(el => el.classList.remove("active"));
  document.getElementById(`conv-${convId}`)?.classList.add("active");

  // ── Soft-delete: read my personal clearedAt for this conversation ──
  const convSnap = await getDoc(doc(db, "conversations", convId));
  if (convSnap.exists()) {
    currentConv = { id: convSnap.id, ...convSnap.data() };
    myClearedAt = currentConv.cleared?.[currentUser.uid] || null;
  }

  // Clear unread badge in Firestore for current user
  updateDoc(doc(db, "conversations", convId), {
    [`unread.${currentUser.uid}`]: 0
  }).catch(() => {});

  if (!isGroup) {
    if (!amIBlocked) {
      const unsubPresence = listenPeerSupabasePresence(peerId);
      const unsubPeerDoc = onSnapshot(doc(db, "users", peerId), (snap) => {
        const data = snap.data();
        if (!data) return;
        const prevPubId = currentPeer?.publicKeyId || null;
        const prevPubStr = currentPeer?.publicKey ? JSON.stringify(currentPeer.publicKey) : "";
        const nextPubStr = data.publicKey ? JSON.stringify(data.publicKey) : "";

        usersCache.set(peerId, data);
        if (currentPeer && currentPeer.id === peerId) {
          currentPeer = { ...currentPeer, ...data, id: peerId, isGroup: false };
        }
        document.getElementById("peer-name").textContent = data.name || "Unknown";
        const peerAv = document.getElementById("peer-av");
        if (peerAv) {
          peerAv.className = "av";
          avatarEl(peerAv, data.name, data.photoURL);
        }
        const isNowBlocked = (data.blockedUsers || []).includes(currentUser.uid);
        if (isNowBlocked !== amIBlocked) {
          amIBlocked = isNowBlocked;
          if (amIBlocked) renderPeerPresenceUI(false, null);
        }

        // Refresh message decryption automatically if peer rotated/updated their E2EE public key
        if (currentConvId === convId && (data.publicKeyId !== prevPubId || nextPubStr !== prevPubStr)) {
          listenMessages(convId);
        }
      });
      unsubPeerPresence = () => {
        if (unsubPresence) unsubPresence();
        unsubPeerDoc();
      };
    } else {
      // Shadow-blocked: show forced offline
      renderPeerPresenceUI(false, null);
    }
  }

  listenMessages(convId);
  document.getElementById("sidebar").classList.add("slide-out");
  document.getElementById("msg-inp").focus();
};

window.closeChat = () => {
  document.getElementById("chat-view").classList.add("hidden");
  document.getElementById("welcome").classList.remove("hidden");
  document.getElementById("sidebar").classList.remove("slide-out");
  if (unsubMsgs) { unsubMsgs(); unsubMsgs = null; }
  if (unsubPeerPresence) { unsubPeerPresence(); unsubPeerPresence = null; }
  currentConvId = null;
  currentConv = null;
  currentPeer = null;
  myClearedAt = null;
  document.querySelectorAll(".conv-item").forEach(el => el.classList.remove("active"));
  // Reset call button visibility
  const btnVoice = document.getElementById("btn-voice-call");
  const btnVideo = document.getElementById("btn-video-call");
  if (btnVoice) btnVoice.classList.remove("hidden");
  if (btnVideo) btnVideo.classList.remove("hidden");
};

async function refreshPeerDataForUnknownKey(peerId, peerData, msg, isMe) {
  if (!peerId || isMe) return peerData;
  const targetPeerKeyId = msg.senderKeyId;
  if (!targetPeerKeyId) return peerData;
  const known = await findPeerPubKeyById(peerData, targetPeerKeyId);
  if (known) return peerData;
  try {
    const freshSnap = await getDocFromServer(doc(db, "users", peerId)).catch(() => getDoc(doc(db, "users", peerId)));
    if (freshSnap?.exists()) {
      const fresh = freshSnap.data();
      usersCache.set(peerId, fresh);
      if (currentPeer && currentPeer.id === peerId) {
        currentPeer = { ...currentPeer, ...fresh, id: peerId, isGroup: false };
      }
      return fresh;
    }
  } catch {}
  return peerData;
}

function listenMessages(convId) {
  if (unsubMsgs) unsubMsgs();
  let isFirstLoad = true;
  const q = myClearedAt
    ? query(collection(db, "conversations", convId, "messages"), where("createdAt", ">", myClearedAt), orderBy("createdAt", "desc"), limit(50))
    : query(collection(db, "conversations", convId, "messages"), orderBy("createdAt", "desc"), limit(50));
  unsubMsgs = onSnapshot(q, async (snap) => {
    const docs = [...snap.docs].reverse();
    const inner = document.getElementById("msgs-inner");
    inner.innerHTML = "";
    let lastDate = null;

    const isGroupConv = !!(currentConv?.isGroup || currentPeer?.isGroup);
    const peerId = (!isGroupConv && currentPeer?.id) ? currentPeer.id : null;
    let peerData = peerId ? (usersCache.get(peerId) || currentPeer) : null;

    const processedMsgs = await Promise.all(docs.map(async (d) => {
      const msg = { id: d.id, ...d.data() };
      if (msg.senderId === currentUser.uid && d.metadata.hasPendingWrites) msg.isPending = true;

      if (msg.type === "call" || msg.type === "system") {
        return { msg, d };
      }

      const isLegacyEncrypted = !isGroupConv &&
        msg.encrypted === undefined &&
        Boolean(msg.text && msg.text.length >= 38 && /^[A-Za-z0-9+/]+={0,2}$/.test(msg.text));

      const shouldDecrypt = !isGroupConv && (msg.encrypted === true || isLegacyEncrypted);

      if (shouldDecrypt) {
        const isMe = msg.senderId === currentUser.uid;
        if (!myPrivateKey) {
          msg._undecryptable = true;
          msg.text = "";
          msg.image = null;
          msg.audio = null;
          msg.replyTo = null;
          msg.preview = null;
          return { msg, d };
        }

        peerData = await refreshPeerDataForUnknownKey(peerId, peerData, msg, isMe);
        const candidates = await getCandidateDecryptKeys(convId, msg, peerData, isMe);

        let matchedKey = null;
        let failedAnyField = false;

        const decryptMsgField = async (cipherStr) => {
          if (!cipherStr || typeof cipherStr !== "string") return cipherStr;
          if (matchedKey) {
            const r = await tryDecryptText(cipherStr, matchedKey);
            if (r.ok) return r.text;
          }
          const res = await tryDecryptWithCandidates(candidates, (k) => tryDecryptText(cipherStr, k));
          if (res.ok) {
            matchedKey = res.key;
            return res.value;
          }
          failedAnyField = true;
          return null;
        };

        if (msg.text) {
          const dec = await decryptMsgField(msg.text);
          if (dec !== null) msg.text = dec;
        }
        if (msg.image && typeof msg.image === "string" && !msg.image.startsWith("http")) {
          const decImg = await decryptMsgField(msg.image);
          if (decImg !== null) msg.image = decImg;
        }
        if (msg.audio) {
          if (typeof msg.audio === "string" && !msg.audio.startsWith("http")) {
            const decAud = await decryptMsgField(msg.audio);
            if (decAud !== null) msg.audio = decAud;
          } else if (msg.audio && msg.audio.url && !msg.audio.url.startsWith("http")) {
            const decUrl = await decryptMsgField(msg.audio.url);
            if (decUrl !== null) msg.audio.url = decUrl;
          }
        }
        if (msg.replyTo && msg.replyTo.text) {
          const decReply = await decryptMsgField(msg.replyTo.text);
          msg.replyTo.text = decReply !== null ? decReply : "🔒 Encrypted message";
        }
        if (msg.preview && typeof msg.preview === "string") {
          const decPreview = await decryptMsgField(msg.preview);
          if (decPreview) {
            try {
              msg.preview = JSON.parse(decPreview);
            } catch {
              msg.preview = null;
            }
          } else {
            msg.preview = null;
          }
        }

        // Prevent raw Base64 ciphertext leak if decryption failed on primary payload
        if (failedAnyField && !matchedKey) {
          msg._undecryptable = true;
          msg.text = "";
          msg.image = null;
          msg.audio = null;
          msg.replyTo = null;
          msg.preview = null;
        }
      }

      return { msg, d };
    }));

    const lastSeenSenderKeyByUid = new Map();

    processedMsgs.forEach(({ msg, d }) => {
      if (myBlockedUsers.includes(msg.senderId)) { knownMsgIds.add(d.id); return; }

      const dateStr = fmtDate(msg.createdAt);
      if (dateStr !== lastDate) {
        const sep = document.createElement("div");
        sep.className = "date-sep";
        sep.innerHTML = `<span>${esc(dateStr)}</span>`;
        inner.appendChild(sep);
        lastDate = dateStr;
      }

      if (!isGroupConv && msg.type !== "call" && msg.type !== "system" && msg.senderKeyId) {
        const prevSenderKey = lastSeenSenderKeyByUid.get(msg.senderId);
        if (prevSenderKey && prevSenderKey !== msg.senderKeyId) {
          const keyNotice = document.createElement("div");
          keyNotice.className = "msg-system-row";
          keyNotice.innerHTML = `<div class="msg-system-pill"><span class="material-symbols-outlined" style="font-size:14px;">enhanced_encryption</span><span>Encryption keys updated</span></div>`;
          inner.appendChild(keyNotice);
        }
        lastSeenSenderKeyByUid.set(msg.senderId, msg.senderKeyId);
      }

      inner.appendChild(buildMsgEl(msg, peerData));
      knownMsgIds.add(d.id);
    });
    isFirstLoad = false;
    const box = document.getElementById("msgs-box");
    box.scrollTop = box.scrollHeight;

    const theirMsgs = docs.filter(d => d.data().senderId !== currentUser.uid);
    const newestMsg = theirMsgs[theirMsgs.length - 1];

    if (newestMsg) {
      const convData = allConvs.find(c => c.id === convId);
      const currentReadId = myReportedReadIds[convId] || (convData ? convData.lastReadId?.[currentUser.uid] : null);
      if (currentReadId !== newestMsg.id) {
        myReportedReadIds[convId] = newestMsg.id;
        pendingReadReceipt = {
          convId: convId,
          msgId: newestMsg.id,
          ts: newestMsg.data().createdAt || null
        };
        trySendReadReceipt();
      }
    }

    updateBlueTicks(convId);
  });
}

function buildMsgEl(msg, peerDataSnapshot = null) {
  // 👈 WHATSAPP CALL LOG: Render dedicated call message card
  if (msg.type === "call") {
    return buildCallMsgEl(msg);
  }

  // 👈 GROUP SYSTEM MESSAGE: Render clean centered info pill
  if (msg.type === "system") {
    const row = document.createElement("div");
    row.className = "msg-system-row";
    row.dataset.id = msg.id;
    const pill = document.createElement("div");
    pill.className = "msg-system-pill";
    pill.innerHTML = `<span class="material-symbols-outlined" style="font-size:14px;vertical-align:middle;margin-right:4px;">info</span>${esc(msg.text || "")}`;
    row.appendChild(pill);
    return row;
  }

  const isMe = msg.senderId === currentUser.uid;
  const isGroup = !!(currentConv?.isGroup || currentPeer?.isGroup);
  const row = document.createElement("div");
  row.className = `msg-row ${isMe ? "me" : "them"}`;
  row.dataset.id = msg.id;
  const createdMs = (msg.isPending || !msg.createdAt) ? 0 : msg.createdAt.toMillis();
  if (isMe) row.dataset.createdAt = createdMs;
  
  if (!isMe) {
    const av = document.createElement("div");
    av.className = "av msg-av";
    const sName = msg.senderName || currentPeer?.name || "?";
    const sPhoto = msg.senderPhotoURL || (isGroup ? "" : currentPeer?.photoURL);
    av.innerHTML = sPhoto ? `<img src="${esc(sPhoto)}"/>` : esc(initials(sName));
    row.appendChild(av);
  }
  
  const bubble = document.createElement("div");
  bubble.className = "msg-bubble";

  // Group sender label for messages from other members
  if (isGroup && !isMe) {
    const senderLabel = document.createElement("div");
    senderLabel.className = "msg-group-sender-name";
    senderLabel.textContent = msg.senderName || "Member";
    bubble.appendChild(senderLabel);
  }

  // 1. Render Reply Snippet securely
  if (msg.replyTo) {
    const repBox = document.createElement("div");
    repBox.className = "msg-reply-box";
    repBox.onclick = () => scrollToMsg(msg.replyTo.id);
    repBox.innerHTML = `<div class="msg-reply-name">${esc(msg.replyTo.senderName)}</div>
                        <div class="msg-reply-text">${esc(msg.replyTo.text)}</div>`;
    bubble.appendChild(repBox);
  }

  // 2. Render Image securely with In-App Lightbox
  if (msg.image) {
    bubble.classList.add("has-img");
    const safeImg = /^(https?:\/\/|data:image\/)/i.test(msg.image) ? msg.image : "#";
    const senderName = isMe ? "You" : (isGroup ? (msg.senderName || "Member") : (currentPeer?.name || "User"));
    const timeStr = fmtTime(msg.createdAt);

    const imgWrap = document.createElement("div");
    imgWrap.className = "chat-img-wrap";
    imgWrap.title = "Click to open full view";
    imgWrap.onclick = (e) => {
      e.stopPropagation();
      openLightbox(safeImg, senderName, timeStr);
    };

    const imgEl = document.createElement("img");
    imgEl.src = safeImg;
    imgEl.className = "chat-img";
    imgEl.alt = "chat image";
    imgEl.loading = "lazy";

    const zoomHint = document.createElement("div");
    zoomHint.className = "chat-img-hint";
    zoomHint.innerHTML = `<span class="material-symbols-outlined">fullscreen</span>`;

    imgWrap.appendChild(imgEl);
    imgWrap.appendChild(zoomHint);
    bubble.appendChild(imgWrap);
  }

  // 2.5 Render E2EE Voice Note securely
  if (msg.audio) {
    bubble.classList.add("has-audio");
    const audioData = typeof msg.audio === "string" 
      ? { url: msg.audio, duration: 0, isEncryptedBinary: false } 
      : msg.audio;
    const voiceCard = buildVoiceMsgEl(audioData, msg, isMe, {
      convId: currentConvId,
      peerData: peerDataSnapshot || (currentPeer && !currentPeer.isGroup ? { ...currentPeer } : null)
    });
    bubble.appendChild(voiceCard);
  }
  
  // 3. Render Text or Locked Note securely
  if (msg._undecryptable) {
    const lockedSpan = document.createElement("span");
    lockedSpan.className = "locked-msg-note";
    lockedSpan.innerHTML = `<span class="material-symbols-outlined">lock</span><span>Encrypted with a previous key — unable to decrypt on this device</span>`;
    bubble.appendChild(lockedSpan);
  } else if (msg.text) {
    const textNode = document.createElement("span");
    textNode.textContent = msg.text;
    bubble.appendChild(textNode);
  }

  // 4. Render Meta & Blue Ticks WITHOUT innerHTML+=
  const metaDiv = document.createElement("div");
  metaDiv.className = "msg-meta";
  
  if (isMe) {
    metaDiv.innerHTML = `${esc(fmtTime(msg.createdAt))} <span class="msg-status sent">&#10003;&#10003;</span>`;
  } else {
    metaDiv.innerHTML = `${esc(fmtTime(msg.createdAt))}`;
  }
  bubble.appendChild(metaDiv);

  // 5. Render Link Preview securely
  if (msg.preview) {
    const p = msg.preview;
    const a = document.createElement('a');
    const safeUrl = /^https?:\/\//i.test(p.url) ? p.url : "#";
    a.href = safeUrl;
    a.target = '_blank';
    a.rel = 'noopener noreferrer';
    a.className = 'msg-link-preview';
    a.innerHTML = `
      ${p.image ? `<img src="${esc(p.image)}" alt="" loading="lazy" onerror="this.style.display='none'">` : ''}
      <div class="lp-inner">
        <div class="lp-domain">${esc(p.domain || '')}</div>
        <div class="lp-title">${esc(p.title || p.url)}</div>
        ${p.description ? `<div class="lp-desc">${esc(p.description)}</div>` : ''}
      </div>`;
    bubble.appendChild(a);
  }
  
  bubble.addEventListener("contextmenu", (e) => { e.preventDefault(); showCtxMenu(e, msg, isMe); });
  row.appendChild(bubble);
  return row;
}

// ── WHATSAPP-STYLE CALL BUBBLE BUILDER ──
function buildCallMsgEl(msg) {
  const isMe = msg.senderId === currentUser.uid;
  const isVoice = msg.callType === "voice";
  const duration = msg.duration || 0;
  const status = msg.callStatus || "completed";

  // If currentUser is receiver/callee and the call was missed or cancelled
  const isMissedForMe = !isMe && (status === "missed" || status === "cancelled");
  const isCompleted = status === "completed" && duration > 0;

  let title = "";
  let subtitle = "";

  if (isCompleted) {
    title = isMe
      ? (isVoice ? "Outgoing voice call" : "Outgoing video call")
      : (isVoice ? "Incoming voice call" : "Incoming video call");
    subtitle = fmtDuration(duration);
  } else if (status === "declined") {
    title = isMe ? "Call declined" : (isVoice ? "Declined voice call" : "Declined video call");
    subtitle = "Declined";
  } else {
    // Missed or cancelled
    if (isMe) {
      title = isVoice ? "Cancelled voice call" : "Cancelled video call";
      subtitle = "No answer";
    } else {
      title = isVoice ? "Missed voice call" : "Missed video call";
      subtitle = "Tap to call back";
    }
  }

  const row = document.createElement("div");
  row.className = `msg-row ${isMe ? "me" : "them"} call-msg-row`;
  row.dataset.id = msg.id;

  const bubble = document.createElement("div");
  bubble.className = `msg-bubble msg-call-bubble ${isMissedForMe ? 'missed' : ''}`;

  const voiceIcon = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M22 16.92v3a2 2 0 0 1-2.18 2 19.79 19.79 0 0 1-8.63-3.07 19.5 19.5 0 0 1-6-6 19.79 19.79 0 0 1-3.07-8.67A2 2 0 0 1 4.11 2h3a2 2 0 0 1 2 1.72 12.84 12.84 0 0 0 .7 2.81 2 2 0 0 1-.45 2.11L8.09 9.91a16 16 0 0 0 6 6l1.27-1.27a2 2 0 0 1 2.11-.45 12.84 12.84 0 0 0 2.81.7A2 2 0 0 1 22 16.92z"/></svg>`;
  const videoIcon = `<svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><polygon points="23 7 16 12 23 17 23 7"/><rect x="1" y="5" width="15" height="14" rx="2" ry="2"/></svg>`;

  let arrowIcon = "";
  if (isMissedForMe) {
    arrowIcon = `<svg class="arrow-icon missed" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><line x1="17" y1="7" x2="7" y2="17"/><polyline points="17 17 7 17 7 7"/></svg>`;
  } else if (isMe) {
    arrowIcon = `<svg class="arrow-icon outgoing" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><line x1="7" y1="17" x2="17" y2="7"/><polyline points="7 7 17 7 17 17"/></svg>`;
  } else {
    arrowIcon = `<svg class="arrow-icon incoming" width="12" height="12" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="3"><line x1="17" y1="7" x2="7" y2="17"/><polyline points="17 17 7 17 7 7"/></svg>`;
  }

  const callCard = document.createElement("div");
  callCard.className = "msg-call-card";
  callCard.innerHTML = `
    <div class="msg-call-icon-wrap ${isMissedForMe ? 'missed' : isCompleted ? 'completed' : 'neutral'}">
      ${isVoice ? voiceIcon : videoIcon}
      <div class="msg-call-arrow-badge">${arrowIcon}</div>
    </div>
    <div class="msg-call-content">
      <div class="msg-call-title ${isMissedForMe ? 'missed-text' : ''}">${esc(title)}</div>
      <div class="msg-call-subtitle">${esc(subtitle)}</div>
    </div>
    <button class="msg-call-btn" title="Call back" onclick="startCall('${msg.callType || 'voice'}')">
      ${isVoice ? voiceIcon : videoIcon}
    </button>
  `;

  const metaDiv = document.createElement("div");
  metaDiv.className = "msg-meta";
  metaDiv.innerHTML = `${esc(fmtTime(msg.createdAt))}`;

  bubble.appendChild(callCard);
  bubble.appendChild(metaDiv);
  bubble.addEventListener("contextmenu", (e) => { e.preventDefault(); showCtxMenu(e, msg, isMe); });
  row.appendChild(bubble);

  return row;
}


window.ctxReply = () => {
  if (!ctxMsgData) return;
  document.getElementById("msg-ctx").classList.add("hidden");
  
  const isMe = ctxMsgData.senderId === currentUser.uid;
  const isGroup = !!(currentConv?.isGroup || currentPeer?.isGroup);
  const senderName = isMe ? "You" : (isGroup ? (ctxMsgData.senderName || "Member") : (currentPeer?.name || "User"));
  let previewText = ctxMsgData._undecryptable
    ? "🔒 Encrypted message"
    : (ctxMsgData.text || (ctxMsgData.image ? "📷 Photo" : (ctxMsgData.audio ? "🎙️ Voice note" : "Attachment")));
  
  replyingTo = {
    id: ctxMsgId,
    senderName: senderName,
    text: previewText
  };
  
  document.getElementById("rp-name").textContent = senderName;
  document.getElementById("rp-text").textContent = previewText;
  document.getElementById("reply-preview").classList.remove("hidden");
  document.getElementById("msg-inp").focus();
};

window.cancelReply = () => {
  replyingTo = null;
  document.getElementById("reply-preview").classList.add("hidden");
};

window.scrollToMsg = (id) => {
  const el = document.querySelector(`[data-id="${id}"]`);
  if (el) {
    el.scrollIntoView({ behavior: 'smooth', block: 'center' });
    el.style.animation = 'none'; // reset
    setTimeout(() => el.style.animation = 'popIn 0.4s ease', 10);
  }
};

async function resolveSendKeyInfo(isGroup) {
  if (isGroup || !currentPeer?.publicKey) return null;
  if (!myPrivateKey) {
    toast("Unlock your encryption keys before sending messages.", "err");
    await window.forceUnlockKeys();
    if (!myPrivateKey) return false;
  }
  const info = await getActiveConvSharedKeyInfo(currentConvId, currentPeer);
  if (!info) {
    toast("Unable to derive encryption key for this contact.", "err");
    return false;
  }
  return info;
}

// ── SEND MESSAGE ──
window.sendMsg = async (customText, imgUrl, audioData, precomputedKeyInfo = undefined) => {
  const inp = document.getElementById("msg-inp");
  const text = (customText !== undefined && customText !== null) ? customText : inp.value.trim();
  if (!text && !imgUrl && !audioData) return;          // must have text OR image OR audio
  if (!currentConvId || !currentPeer) return;

  const isGroup = !!(currentConv?.isGroup || currentPeer?.isGroup);
  const keyInfo = precomputedKeyInfo !== undefined ? precomputedKeyInfo : await resolveSendKeyInfo(isGroup);
  if (keyInfo === false) return; // Blocked from plaintext downgrade when 1:1 E2EE keys are locked

  if (!imgUrl && !audioData) { inp.value = ""; autoResize(inp); }

  const activeKey = keyInfo?.sharedKey || null;
  const isE2EE = !isGroup && !!activeKey;

  // Build message document
  const msgData = {
    senderId: currentUser.uid,
    createdAt: serverTimestamp(),
    encrypted: isE2EE,
    ...(isE2EE && keyInfo.myKeyId ? { senderKeyId: keyInfo.myKeyId } : {}),
    ...(isE2EE && keyInfo.peerKeyId ? { recipientKeyId: keyInfo.peerKeyId } : {}),
    ...(imgUrl ? { image: imgUrl } : {}),
    ...(audioData ? { audio: audioData } : {})
  };

  if (isGroup) {
    msgData.senderName = currentUser.displayName || currentUser.email?.split("@")[0] || "User";
    msgData.senderPhotoURL = currentUser.photoURL || "";
  }

  // Encrypt the reply snippet
  if (replyingTo) {
    msgData.replyTo = {
      id: replyingTo.id,
      senderName: replyingTo.senderName,
      text: replyingTo.text
    };
    if (isE2EE) {
      msgData.replyTo.text = await encryptText(replyingTo.text, activeKey);
    }
  }

  // Encrypt link preview for E2EE chats
  if (currentLinkPreview && !imgUrl) {
    if (isE2EE) {
      msgData.preview = await encryptText(JSON.stringify(currentLinkPreview), activeKey);
    } else {
      msgData.preview = currentLinkPreview;
    }
  }

  // Encrypt text if we have a shared key
  if (text) {
    if (isE2EE) {
      msgData.text = await encryptText(text, activeKey);
    } else {
      msgData.text = text; // Fallback for non-E2EE legacy accounts & group chats
    }
  } else {
    msgData.text = "";
  }

  await addDoc(collection(db, "conversations", currentConvId, "messages"), msgData);
  if (!imgUrl) clearLinkPreview();

  const lastSnippet = (audioData ? "🎙️ Voice note" : (imgUrl ? "📷 Photo" : (text || ""))).slice(0, 240);

  if (isGroup) {
    const participants = currentConv?.participants || [];
    const updatePayload = {
      lastAt: serverTimestamp(),
      lastMsg: lastSnippet,
      lastMsgEncrypted: false,
      lastMessage: deleteField(),
      [`unread.${currentUser.uid}`]: 0,
      [`hiddenUI.${currentUser.uid}`]: false
    };
    for (const pUid of participants) {
      if (pUid !== currentUser.uid) {
        updatePayload[`unread.${pUid}`] = increment(1);
        updatePayload[`hiddenUI.${pUid}`] = false;
      }
    }
    await updateDoc(doc(db, "conversations", currentConvId), updatePayload).catch(console.warn);
  } else {
    // Shadow-block: skip conversation doc update if peer has blocked me
    if (!amIBlocked) {
      let convPreviewUpdate = {};
      if (isE2EE && lastSnippet) {
        const { ct, iv } = await encryptFieldWithIv(lastSnippet, activeKey);
        convPreviewUpdate = {
          lastMsg: ct,
          lastMsgEncrypted: true,
          lastMsgIv: iv,
          lastMsgSenderKeyId: keyInfo.myKeyId || "",
          lastMsgRecipientKeyId: keyInfo.peerKeyId || "",
          lastMsgSenderId: currentUser.uid,
          lastMessage: deleteField()
        };
      } else {
        convPreviewUpdate = {
          lastMsg: lastSnippet,
          lastMsgEncrypted: false,
          lastMessage: deleteField()
        };
      }

      await updateDoc(doc(db, "conversations", currentConvId), {
        lastAt: serverTimestamp(),
        ...convPreviewUpdate,
        [`unread.${currentPeer.id}`]: increment(1),
        [`unread.${currentUser.uid}`]: 0,
        [`hiddenUI.${currentUser.uid}`]: false,
        [`hiddenUI.${currentPeer.id}`]: false
      }).catch(console.warn);
    }
  }
  cancelReply();
};

/**
 * High-fidelity near-lossless compression for chat images.
 * Keeps resolution ultra-sharp (up to 2048px 2K Retina), while drastically reducing storage.
 * Free 1GB Supabase storage can hold 5,000+ images with this optimization.
 */
async function compressChatImage(file) {
  // If already under 120KB or SVG/GIF, preserve as-is to keep animation/small size
  if (file.size <= 120 * 1024 || file.type === "image/gif" || file.type === "image/svg+xml") {
    return file;
  }

  return new Promise((resolve) => {
    const reader = new FileReader();
    reader.onload = (e) => {
      const img = new Image();
      img.onload = () => {
        let width = img.naturalWidth || img.width;
        let height = img.naturalHeight || img.height;
        const maxDim = 2048; // Crisp 2K / Retina resolution

        if (width > maxDim || height > maxDim) {
          if (width > height) {
            height = Math.round((height * maxDim) / width);
            width = maxDim;
          } else {
            width = Math.round((width * maxDim) / height);
            height = maxDim;
          }
        }

        const canvas = document.createElement("canvas");
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext("2d");
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = "high";

        ctx.drawImage(img, 0, 0, width, height);

        // Near-lossless WebP (quality 0.90: visually identical to original, ~95% smaller)
        canvas.toBlob(
          (blob) => {
            if (blob && blob.size < file.size) {
              resolve(blob);
            } else {
              // If compression didn't reduce size or WebP unsupported, fallback to JPEG 0.90
              canvas.toBlob(
                (fallbackBlob) => {
                  resolve(fallbackBlob && fallbackBlob.size < file.size ? fallbackBlob : file);
                },
                "image/jpeg",
                0.90
              );
            }
          },
          "image/webp",
          0.90
        );
      };
      img.onerror = () => resolve(file); // Graceful fallback if decode fails
      img.src = e.target.result;
    };
    reader.onerror = () => resolve(file);
    reader.readAsDataURL(file);
  });
}

// ── SUPABASE CHAT IMAGE UPLOAD WITH LOSSLESS COMPRESSION ──
window.uploadChatImg = async (e) => {
  const file = e.target.files[0];
  if (!file || !currentConvId || !currentPeer) return;
  // Reset input so same file can be re-selected
  e.target.value = "";
  const isGroup = !!(currentConv?.isGroup || currentPeer?.isGroup);
  const keyInfo = await resolveSendKeyInfo(isGroup);
  if (keyInfo === false) return;

  // Show spinner inside the message area
  const inner = document.getElementById("msgs-inner");
  const indicator = document.createElement("div");
  indicator.className = "img-uploading";
  indicator.innerHTML = `<div class="spin"></div><span>Optimizing & uploading to Supabase…</span>`;
  inner.appendChild(indicator);
  const box = document.getElementById("msgs-box");
  box.scrollTop = box.scrollHeight;

  try {
    const origSizeKb = Math.round(file.size / 1024);

    // 1. High-Fidelity Lossless / Near-Lossless Compression
    const compressedBlob = await compressChatImage(file);
    const compSizeKb = Math.round(compressedBlob.size / 1024);
    const savedPercent = Math.max(0, Math.round(((file.size - compressedBlob.size) / file.size) * 100));

    // 2. Upload to Supabase Storage (chat-images bucket)
    const fileExt = compressedBlob.type === "image/png" ? "png" : (compressedBlob.type === "image/gif" ? "gif" : "webp");
    const fileName = `${Date.now()}_${Math.random().toString(36).substring(2, 9)}.${fileExt}`;
    const filePath = `${currentConvId}/${currentUser.uid}_${fileName}`;

    const { data, error } = await firebaseApi.storage
      .from("chat-images")
      .upload(filePath, compressedBlob, {
        contentType: compressedBlob.type || "image/webp",
        cacheControl: "31536000",
        upsert: false
      });

    if (error) {
      throw new Error(`Supabase Storage upload failed: ${error.message}. Ensure the 'chat-images' bucket is created in Supabase.`);
    }

    // 3. Obtain Public URL
    const { data: urlData } = firebaseApi.storage
      .from("chat-images")
      .getPublicUrl(filePath);

    const publicUrl = urlData?.publicUrl;
    if (!publicUrl) throw new Error("Could not retrieve public URL from Supabase Storage");

    indicator.remove();

    // 4. Encrypt for 1:1 E2EE chat or send plaintext for group chat
    let finalUrl = publicUrl;
    if (!isGroup && keyInfo?.sharedKey) {
      finalUrl = await encryptText(publicUrl, keyInfo.sharedKey);
    }

    await sendMsg(null, finalUrl, null, keyInfo);
    toast(`Image sent (${compSizeKb} KB • saved ${savedPercent}%) ✓`, "ok");
  } catch (err) {
    indicator.remove();
    console.error("Chat Image Upload Error:", err);
    toast("Image upload failed: " + err.message, "err");
  }
};

// ══════════════════════════════════════════════════════════════
// ── OBSIDIAN WAVE END-TO-END ENCRYPTED VOICE MESSAGING ──
// ══════════════════════════════════════════════════════════════
let mediaRecorder = null;
let audioChunks = [];
let voiceRecordTimer = null;
let voiceRecordSeconds = 0;
let recordedAudioBlob = null;
let isRecording = false;
let isRecordingPaused = false;
let audioStream = null;

const voiceBlobCache = new Map();
let currentActiveAudio = null;
let currentActivePlayBtn = null;

function fmtAudioTime(seconds) {
  const n = Number(seconds);
  if (!isFinite(n) || n < 0) return "0:00";
  const s = Math.round(n);
  const mins = Math.floor(s / 60);
  const secs = s % 60;
  return `${mins}:${secs < 10 ? '0' : ''}${secs}`;
}

async function encryptAudioBlob(blob, sharedKey) {
  const arrayBuffer = await blob.arrayBuffer();
  const iv = crypto.getRandomValues(new Uint8Array(12));
  const ciphertextBuffer = await crypto.subtle.encrypt(
    { name: "AES-GCM", iv: iv },
    sharedKey,
    arrayBuffer
  );
  return new Blob([iv, ciphertextBuffer], { type: "application/octet-stream" });
}

window.toggleVoiceRecord = async () => {
  if (isRecording) {
    await window.finishAndSendVoiceRecord();
    return;
  }
  
  if (!currentConvId || !currentPeer) {
    toast("Select a chat first to send a voice note", "info");
    return;
  }

  try {
    audioStream = await navigator.mediaDevices.getUserMedia({ audio: true });
  } catch (err) {
    console.error("Mic access denied:", err);
    toast("Microphone access denied. Please allow mic permissions in your browser.", "err");
    return;
  }

  audioChunks = [];
  voiceRecordSeconds = 0;
  recordedAudioBlob = null;
  isRecordingPaused = false;

  let mimeType = "audio/webm;codecs=opus";
  if (!MediaRecorder.isTypeSupported(mimeType)) {
    mimeType = MediaRecorder.isTypeSupported("audio/ogg;codecs=opus") 
      ? "audio/ogg;codecs=opus" 
      : (MediaRecorder.isTypeSupported("audio/mp4") ? "audio/mp4" : "");
  }

  try {
    mediaRecorder = mimeType ? new MediaRecorder(audioStream, { mimeType }) : new MediaRecorder(audioStream);
  } catch {
    mediaRecorder = new MediaRecorder(audioStream);
  }

  mediaRecorder.ondataavailable = (e) => {
    if (e.data && e.data.size > 0) {
      audioChunks.push(e.data);
    }
  };

  mediaRecorder.onstop = () => {
    const finalType = mediaRecorder.mimeType || "audio/webm";
    recordedAudioBlob = new Blob(audioChunks, { type: finalType });
    if (audioStream) {
      audioStream.getTracks().forEach(t => t.stop());
      audioStream = null;
    }
  };

  mediaRecorder.start(200);
  isRecording = true;

  const bar = document.getElementById("audio-record-bar");
  if (bar) {
    bar.classList.remove("hidden");
    bar.classList.remove("is-paused");
  }

  const timerEl = document.getElementById("rec-timer");
  if (timerEl) timerEl.textContent = "0:00";

  const pauseBtn = document.getElementById("btn-rec-pause");
  const pauseIcon = document.getElementById("rec-pause-icon");
  if (pauseBtn) {
    pauseBtn.classList.remove("is-paused");
    pauseBtn.title = "Pause recording";
  }
  if (pauseIcon) pauseIcon.textContent = "pause";

  const prevIcon = document.getElementById("rec-preview-icon");
  if (prevIcon) prevIcon.textContent = "play_arrow";

  const prevAudio = document.getElementById("rec-preview-audio");
  if (prevAudio) { prevAudio.pause(); prevAudio.src = ""; }

  clearInterval(voiceRecordTimer);
  voiceRecordTimer = setInterval(() => {
    voiceRecordSeconds++;
    if (timerEl) timerEl.textContent = fmtAudioTime(voiceRecordSeconds);
    if (voiceRecordSeconds >= 300) {
      window.finishAndSendVoiceRecord();
    }
  }, 1000);
};

window.cancelVoiceRecord = () => {
  if (mediaRecorder && mediaRecorder.state !== "inactive") {
    try { mediaRecorder.stop(); } catch {}
  }
  if (audioStream) {
    audioStream.getTracks().forEach(t => t.stop());
    audioStream = null;
  }
  clearInterval(voiceRecordTimer);
  isRecording = false;
  isRecordingPaused = false;
  audioChunks = [];
  recordedAudioBlob = null;
  voiceRecordSeconds = 0;

  const bar = document.getElementById("audio-record-bar");
  if (bar) {
    bar.classList.add("hidden");
    bar.classList.remove("is-paused");
  }

  const pauseBtn = document.getElementById("btn-rec-pause");
  const pauseIcon = document.getElementById("rec-pause-icon");
  if (pauseBtn) {
    pauseBtn.classList.remove("is-paused");
    pauseBtn.title = "Pause recording";
  }
  if (pauseIcon) pauseIcon.textContent = "pause";

  const prevAudio = document.getElementById("rec-preview-audio");
  if (prevAudio) { prevAudio.pause(); prevAudio.src = ""; }
};

window.togglePauseVoiceRecord = () => {
  const bar = document.getElementById("audio-record-bar");
  const pauseBtn = document.getElementById("btn-rec-pause");
  const pauseIcon = document.getElementById("rec-pause-icon");
  const prevAudio = document.getElementById("rec-preview-audio");
  const prevIcon = document.getElementById("rec-preview-icon");

  // If preview was playing, stop it
  if (prevAudio && !prevAudio.paused) {
    prevAudio.pause();
    if (prevIcon) prevIcon.textContent = "play_arrow";
  }

  // 1. If currently actively recording, pause it
  if (mediaRecorder && mediaRecorder.state === "recording") {
    try {
      mediaRecorder.pause();
    } catch (err) {
      console.warn("Could not pause mediaRecorder:", err);
    }
    isRecordingPaused = true;
    clearInterval(voiceRecordTimer);

    if (bar) bar.classList.add("is-paused");
    if (pauseBtn) {
      pauseBtn.classList.add("is-paused");
      pauseBtn.title = "Resume recording";
    }
    if (pauseIcon) pauseIcon.textContent = "mic"; // show mic icon to resume speaking
    return;
  }

  // 2. If paused, resume recording
  if (mediaRecorder && mediaRecorder.state === "paused") {
    try {
      mediaRecorder.resume();
    } catch (err) {
      console.warn("Could not resume mediaRecorder:", err);
    }
    isRecording = true;
    isRecordingPaused = false;

    if (bar) bar.classList.remove("is-paused");
    if (pauseBtn) {
      pauseBtn.classList.remove("is-paused");
      pauseBtn.title = "Pause recording";
    }
    if (pauseIcon) pauseIcon.textContent = "pause";

    // Resume recording duration timer
    const timerEl = document.getElementById("rec-timer");
    clearInterval(voiceRecordTimer);
    voiceRecordTimer = setInterval(() => {
      voiceRecordSeconds++;
      if (timerEl) timerEl.textContent = fmtAudioTime(voiceRecordSeconds);
      if (voiceRecordSeconds >= 300) {
        window.finishAndSendVoiceRecord();
      }
    }, 1000);
    return;
  }
};

window.togglePreviewVoiceRecord = () => {
  const prevAudio = document.getElementById("rec-preview-audio");
  const prevIcon = document.getElementById("rec-preview-icon");
  const bar = document.getElementById("audio-record-bar");
  if (!prevAudio) return;

  if (isRecording && mediaRecorder && mediaRecorder.state === "recording") {
    mediaRecorder.stop();
    isRecording = false;
    clearInterval(voiceRecordTimer);
  }

  // Freeze the waveform animation while preview is paused/stopped
  if (bar) bar.classList.add("is-paused");

  setTimeout(() => {
    if (!recordedAudioBlob && audioChunks.length > 0) {
      recordedAudioBlob = new Blob(audioChunks, { type: mediaRecorder?.mimeType || "audio/webm" });
    }
    if (!recordedAudioBlob) return;

    if (!prevAudio.src || prevAudio.paused) {
      if (!prevAudio.src) prevAudio.src = URL.createObjectURL(recordedAudioBlob);
      prevAudio.play().then(() => {
        if (prevIcon) prevIcon.textContent = "pause";
        if (bar) bar.classList.remove("is-paused"); // animate while playing preview
      }).catch(console.warn);
      prevAudio.onended = () => {
        if (prevIcon) prevIcon.textContent = "play_arrow";
        if (bar) bar.classList.add("is-paused");
      };
    } else {
      prevAudio.pause();
      if (prevIcon) prevIcon.textContent = "play_arrow";
      if (bar) bar.classList.add("is-paused");
    }
  }, 150);
};

window.finishAndSendVoiceRecord = async () => {
  const duration = voiceRecordSeconds;
  if (mediaRecorder && (mediaRecorder.state === "recording" || mediaRecorder.state === "paused")) {
    try { mediaRecorder.stop(); } catch {}
    isRecording = false;
    isRecordingPaused = false;
    clearInterval(voiceRecordTimer);
  }

  const bar = document.getElementById("audio-record-bar");
  if (bar) {
    bar.classList.add("hidden");
    bar.classList.remove("is-paused");
  }

  const pauseBtn = document.getElementById("btn-rec-pause");
  const pauseIcon = document.getElementById("rec-pause-icon");
  if (pauseBtn) {
    pauseBtn.classList.remove("is-paused");
    pauseBtn.title = "Pause recording";
  }
  if (pauseIcon) pauseIcon.textContent = "pause";

  const prevAudio = document.getElementById("rec-preview-audio");
  if (prevAudio) { prevAudio.pause(); prevAudio.src = ""; }

  // Brief pause to allow onstop to finish assembling chunks
  await new Promise(r => setTimeout(r, 200));

  if (!recordedAudioBlob && audioChunks.length > 0) {
    recordedAudioBlob = new Blob(audioChunks, { type: mediaRecorder?.mimeType || "audio/webm" });
  }

  if (!recordedAudioBlob || duration < 1) {
    toast("Hold or speak longer to send a voice note", "info");
    audioChunks = [];
    recordedAudioBlob = null;
    return;
  }

  const finalBlob = recordedAudioBlob;
  const finalDuration = duration;
  audioChunks = [];
  recordedAudioBlob = null;
  voiceRecordSeconds = 0;

  const isGroup = !!(currentConv?.isGroup || currentPeer?.isGroup);
  const keyInfo = await resolveSendKeyInfo(isGroup);
  if (keyInfo === false) return;
  const isE2EE = !isGroup && !!keyInfo?.sharedKey;

  const indicator = document.createElement("div");
  indicator.className = "upload-indicator";
  indicator.innerHTML = `<div class="spin"></div><span>Encrypting & uploading voice note…</span>`;
  document.getElementById("msgs-inner")?.appendChild(indicator);

  try {
    let uploadBlob = finalBlob;
    let fileExt = "webm";

    if (isE2EE) {
      // Scramble into binary ciphertext before uploading
      uploadBlob = await encryptAudioBlob(finalBlob, keyInfo.sharedKey);
      fileExt = "bin";
    }

    const fileName = `${Date.now()}_${Math.random().toString(36).substring(2, 9)}.${fileExt}`;
    const filePath = `${currentConvId}/${currentUser.uid}_${fileName}`;

    await getFirebaseToken(false);

    const { data, error } = await firebaseApi.storage
      .from("chat-audio")
      .upload(filePath, uploadBlob, {
        contentType: isE2EE ? "application/octet-stream" : (finalBlob.type || "audio/webm"),
        cacheControl: "604800",
        upsert: false
      });

    if (error) {
      throw new Error(`Supabase Audio Storage failed: ${error.message}`);
    }

    const { data: urlData } = firebaseApi.storage
      .from("chat-audio")
      .getPublicUrl(filePath);

    const publicUrl = urlData?.publicUrl;
    if (!publicUrl) throw new Error("Could not retrieve public URL for audio");

    indicator.remove();

    let finalUrl = publicUrl;
    if (isE2EE) {
      finalUrl = await encryptText(publicUrl, keyInfo.sharedKey);
    }

    const audioPayload = {
      url: finalUrl,
      duration: finalDuration,
      isEncryptedBinary: isE2EE
    };

    await sendMsg(null, null, audioPayload, keyInfo);
    toast(`Voice note sent (${fmtAudioTime(finalDuration)}) ✓`, "ok");
  } catch (err) {
    indicator.remove();
    console.error("Voice note upload failed:", err);
    toast("Voice note upload failed: " + err.message, "err");
  }
};

function buildVoiceMsgEl(audioData, msg, isMe, voiceCtx = {}) {
  const createdMs = msg.createdAt?.toMillis?.() || (typeof msg.createdAt === 'number' ? msg.createdAt : Date.now());
  const isExpired = (Date.now() - createdMs) > (7 * 24 * 60 * 60 * 1000);

  const container = document.createElement("div");
  container.className = "voice-msg-player";

  if (isExpired) {
    container.innerHTML = `
      <div class="voice-msg-expired">
        <span class="material-symbols-outlined">timer_off</span>
        <span>Voice note expired (7-day privacy limit)</span>
      </div>
    `;
    return container;
  }

  const playBtn = document.createElement("button");
  playBtn.className = "voice-play-btn";
  playBtn.type = "button";
  playBtn.title = "Play Voice Note";
  playBtn.innerHTML = `<span class="material-symbols-outlined">play_arrow</span>`;

  const trackWrap = document.createElement("div");
  trackWrap.className = "voice-track-wrap";

  // Visual audio waveform mini bars inside the player
  const playerWaveform = document.createElement("div");
  playerWaveform.className = "voice-player-waveform";
  playerWaveform.innerHTML = `
    <span class="v-bar vb1"></span>
    <span class="v-bar vb2"></span>
    <span class="v-bar vb3"></span>
    <span class="v-bar vb4"></span>
    <span class="v-bar vb5"></span>
    <span class="v-bar vb6"></span>
    <span class="v-bar vb7"></span>
    <span class="v-bar vb8"></span>
  `;

  const seekBar = document.createElement("input");
  seekBar.type = "range";
  seekBar.className = "voice-seek-bar";
  seekBar.min = "0";
  seekBar.max = "100";
  seekBar.value = "0";

  const metaRow = document.createElement("div");
  metaRow.className = "voice-meta-row";

  const timerSpan = document.createElement("span");
  timerSpan.className = "voice-timer";
  const totalDurationStr = fmtAudioTime(audioData.duration || 0);
  timerSpan.textContent = `0:00 / ${totalDurationStr}`;

  const speedPill = document.createElement("button");
  speedPill.className = "voice-speed-pill";
  speedPill.type = "button";
  speedPill.textContent = "1x";

  metaRow.appendChild(timerSpan);
  metaRow.appendChild(speedPill);

  // Expiration notice banner inside the voice player
  const expiryNotice = document.createElement("div");
  expiryNotice.className = "voice-expiry-badge";
  expiryNotice.title = "This voice note will be automatically purged after 7 days";
  expiryNotice.innerHTML = `
    <span class="material-symbols-outlined">auto_delete</span>
    <span>Auto-deletes in 7 days</span>
  `;

  trackWrap.appendChild(playerWaveform);
  trackWrap.appendChild(seekBar);
  trackWrap.appendChild(metaRow);
  trackWrap.appendChild(expiryNotice);

  container.appendChild(playBtn);
  container.appendChild(trackWrap);

  let audioElement = null;
  let isLoading = false;
  const speeds = [1, 1.5, 2];
  let currentSpeedIdx = 0;

  speedPill.onclick = (e) => {
    e.stopPropagation();
    currentSpeedIdx = (currentSpeedIdx + 1) % speeds.length;
    const newSpeed = speeds[currentSpeedIdx];
    speedPill.textContent = `${newSpeed}x`;
    if (audioElement) {
      audioElement.playbackRate = newSpeed;
    }
  };

  playBtn.onclick = async (e) => {
    e.stopPropagation();

    if (audioElement && !audioElement.paused) {
      audioElement.pause();
      playBtn.innerHTML = `<span class="material-symbols-outlined">play_arrow</span>`;
      container.classList.remove("is-playing");
      return;
    }

    if (audioElement && audioElement.paused) {
      if (currentActiveAudio && currentActiveAudio !== audioElement) {
        currentActiveAudio.pause();
        if (currentActivePlayBtn) currentActivePlayBtn.innerHTML = `<span class="material-symbols-outlined">play_arrow</span>`;
        document.querySelectorAll(".voice-msg-player.is-playing").forEach(el => el.classList.remove("is-playing"));
      }
      currentActiveAudio = audioElement;
      currentActivePlayBtn = playBtn;
      audioElement.play().catch(console.warn);
      playBtn.innerHTML = `<span class="material-symbols-outlined">pause</span>`;
      container.classList.add("is-playing");
      return;
    }

    if (isLoading) return;
    isLoading = true;
    playBtn.innerHTML = `<div class="spin" style="width:16px;height:16px;border-width:2px;"></div>`;

    try {
      let playableUrl = voiceBlobCache.get(audioData.url);

      if (!playableUrl) {
        const response = await fetch(audioData.url);
        if (response.status === 404) {
          container.innerHTML = `
            <div class="voice-msg-expired">
              <span class="material-symbols-outlined">timer_off</span>
              <span>Voice note expired (7-day privacy limit)</span>
            </div>
          `;
          return;
        }
        if (!response.ok) throw new Error(`HTTP ${response.status}`);

        if (audioData.isEncryptedBinary) {
          const fullBuffer = await response.arrayBuffer();
          if (fullBuffer.byteLength < 16) throw new Error("Invalid encrypted audio payload");

          const iv = new Uint8Array(fullBuffer.slice(0, 12));
          const ciphertext = fullBuffer.slice(12);

          const peerData = voiceCtx.peerData || (currentPeer && !currentPeer.isGroup ? currentPeer : null);
          const convId = voiceCtx.convId || currentConvId;
          const candidates = await getCandidateDecryptKeys(convId, msg, peerData, isMe);
          if (candidates.length === 0) throw new Error("Encryption key locked or unavailable");

          let decryptedBuffer = null;
          for (const key of candidates) {
            try {
              decryptedBuffer = await crypto.subtle.decrypt(
                { name: "AES-GCM", iv: iv },
                key,
                ciphertext
              );
              break;
            } catch {}
          }
          if (!decryptedBuffer) throw new Error("Encrypted with a previous key");

          const decryptedBlob = new Blob([decryptedBuffer], { type: "audio/webm" });
          playableUrl = URL.createObjectURL(decryptedBlob);
        } else {
          const rawBlob = await response.blob();
          playableUrl = URL.createObjectURL(rawBlob);
        }

        voiceBlobCache.set(audioData.url, playableUrl);
      }

      audioElement = new Audio(playableUrl);
      audioElement.playbackRate = speeds[currentSpeedIdx];

      audioElement.ontimeupdate = () => {
        const dur = isFinite(audioElement.duration) ? audioElement.duration : (audioData.duration || 0);
        if (!dur) return;
        const percent = (audioElement.currentTime / dur) * 100;
        seekBar.value = percent;
        timerSpan.textContent = `${fmtAudioTime(audioElement.currentTime)} / ${fmtAudioTime(dur)}`;
      };

      seekBar.oninput = () => {
        const dur = audioElement ? (isFinite(audioElement.duration) ? audioElement.duration : (audioData.duration || 0)) : 0;
        if (audioElement && dur) {
          audioElement.currentTime = (seekBar.value / 100) * dur;
        }
      };

      audioElement.onended = () => {
        playBtn.innerHTML = `<span class="material-symbols-outlined">play_arrow</span>`;
        container.classList.remove("is-playing");
        seekBar.value = 0;
        const dur = isFinite(audioElement.duration) ? audioElement.duration : (audioData.duration || 0);
        timerSpan.textContent = `0:00 / ${fmtAudioTime(dur)}`;
      };

      if (currentActiveAudio && currentActiveAudio !== audioElement) {
        currentActiveAudio.pause();
        if (currentActivePlayBtn) currentActivePlayBtn.innerHTML = `<span class="material-symbols-outlined">play_arrow</span>`;
        document.querySelectorAll(".voice-msg-player.is-playing").forEach(el => el.classList.remove("is-playing"));
      }

      currentActiveAudio = audioElement;
      currentActivePlayBtn = playBtn;

      await audioElement.play();
      playBtn.innerHTML = `<span class="material-symbols-outlined">pause</span>`;
      container.classList.add("is-playing");
    } catch (err) {
      console.error("Audio playback error:", err);
      toast("Could not play audio note: " + err.message, "err");
      playBtn.innerHTML = `<span class="material-symbols-outlined">error</span>`;
      container.classList.remove("is-playing");
    } finally {
      isLoading = false;
    }
  };

  return container;
}

window.onKey = (e) => { if (e.key === "Enter" && !e.shiftKey) { e.preventDefault(); sendMsg(); } };
window.autoResize = (el) => { el.style.height = "auto"; el.style.height = Math.min(el.scrollHeight, 140) + "px"; };

// ── LINK PREVIEW ──
const URL_REGEX = /(https?:\/\/[^\s]+)/i;

function clearLinkPreview() {
  currentLinkPreview = null;
  const card = document.getElementById('link-preview-card');
  if (card) { card.classList.add('hidden'); card.innerHTML = ''; }
}

window.dismissLinkPreview = clearLinkPreview;

window.onMsgPaste = (e) => {
  // Give browser time to update textarea value, then scan for URL
  setTimeout(() => detectLinkPreview(document.getElementById('msg-inp')?.value || ''), 50);
};

window.detectLinkPreview = (text) => {
  clearTimeout(linkPreviewTimer);
  const match = text.match(URL_REGEX);
  if (!match) { clearLinkPreview(); return; }
  const url = match[1];
  // Don't re-fetch if same URL already loaded
  if (currentLinkPreview && currentLinkPreview.url === url) return;
  linkPreviewTimer = setTimeout(() => fetchLinkPreview(url), 600);
};

async function fetchLinkPreview(url) {
  const card = document.getElementById('link-preview-card');
  if (!card) return;
  // Show loading state
  card.className = 'link-preview-card loading';
  card.innerHTML = `<div class="lp-meta"></div><button class="lp-dismiss" onclick="dismissLinkPreview()">✕</button>`;
  card.classList.remove('hidden');
  try {
    const apiUrl = `https://api.microlink.io/?url=${encodeURIComponent(url)}&screenshot=false&video=false&audio=false`;
    const res = await fetch(apiUrl);
    if (!res.ok) throw new Error('API error');
    const json = await res.json();
    if (json.status !== 'success') throw new Error('No data');
    const d = json.data;
    const domain = (() => { try { return new URL(url).hostname.replace('www.',''); } catch { return url; } })();
    currentLinkPreview = {
      url,
      domain,
      title: d.title || '',
      description: d.description || '',
      image: d.image?.url || d.logo?.url || ''
    };
    card.className = 'link-preview-card';
    card.innerHTML = `
      ${currentLinkPreview.image ? `<img class="lp-thumb" src="${esc(currentLinkPreview.image)}" alt="" onerror="this.style.display='none'">` : ''}
      <div class="lp-meta">
        <div class="lp-domain">${esc(currentLinkPreview.domain)}</div>
        <div class="lp-title">${esc(currentLinkPreview.title || url)}</div>
        ${currentLinkPreview.description ? `<div class="lp-desc">${esc(currentLinkPreview.description)}</div>` : ''}
      </div>
      <button class="lp-dismiss" onclick="dismissLinkPreview()">✕</button>`;
  } catch {
    // Fallback: show plain URL card without metadata
    const domain = (() => { try { return new URL(url).hostname.replace('www.',''); } catch { return url; } })();
    currentLinkPreview = { url, domain, title: url, description: '', image: '' };
    card.className = 'link-preview-card';
    card.innerHTML = `
      <div class="lp-meta">
        <div class="lp-domain">${esc(domain)}</div>
        <div class="lp-title">${esc(url)}</div>
      </div>
      <button class="lp-dismiss" onclick="dismissLinkPreview()">✕</button>`;
  }
}

// Also clear link preview when chat is closed
const _origCloseChat = window.closeChat;
window.closeChat = () => { clearLinkPreview(); if (_origCloseChat) _origCloseChat(); };



// ── CONTEXT MENU ──
function showCtxMenu(e, msg, isMe) {
  ctxMsgId = msg.id;
  ctxMsgData = msg;
  const menu = document.getElementById("msg-ctx");
  menu.style.top = `${e.clientY}px`;
  menu.style.left = `${Math.min(e.clientX, window.innerWidth - 160)}px`;
  menu.classList.remove("hidden");
  document.getElementById("msg-ctx-delete").classList.toggle("hidden", !isMe);
  document.getElementById("msg-ctx-copy").classList.toggle("hidden", Boolean(msg._undecryptable));
}
document.addEventListener("click", () => document.getElementById("msg-ctx").classList.add("hidden"));
window.ctxCopy = () => { navigator.clipboard.writeText(ctxMsgData?.text || ""); toast("Copied!", "ok"); };
window.ctxDelete = async () => {
  if (!currentConvId || !ctxMsgId) return;
  await deleteDoc(doc(db, "conversations", currentConvId, "messages", ctxMsgId));
  // Only overwrite the sidebar preview if the deleted message IS the newest one
  // (compare createdAt of this message vs lastAt on the conversation document)
  const msgTs = ctxMsgData?.createdAt?.toMillis?.() ?? 0;
  if (msgTs > 0) {
    const convSnap = await getDoc(doc(db, "conversations", currentConvId));
    const lastAt = convSnap.data()?.lastAt?.toMillis?.() ?? 0;
    if (msgTs >= lastAt) {
      await updateDoc(doc(db, "conversations", currentConvId), {
        lastMsg: "🚫 Message deleted",
        lastMsgEncrypted: false,
        lastMsgIv: deleteField(),
        lastMsgSenderKeyId: deleteField(),
        lastMsgRecipientKeyId: deleteField(),
        lastMsgSenderId: deleteField(),
        lastMessage: deleteField()
      }).catch(() => {});
    }
  }
  toast("Message deleted.", "ok");
};

// ── CHAT MENU ──
window.toggleChatMenu = () => {
  const menu = document.getElementById("chat-ctx-menu");
  if (!menu) return;
  const isGroup = !!(currentConv?.isGroup || currentPeer?.isGroup);
  const blockBtn = document.getElementById("block-btn");
  const groupInfoBtn = document.getElementById("btn-ctx-group-info");
  const leaveGroupBtn = document.getElementById("btn-ctx-leave-group");

  if (blockBtn) blockBtn.classList.toggle("hidden", isGroup);
  if (groupInfoBtn) groupInfoBtn.classList.toggle("hidden", !isGroup);
  if (leaveGroupBtn) leaveGroupBtn.classList.toggle("hidden", !isGroup);

  menu.classList.toggle("hidden");
};
document.addEventListener("click", (e) => { if (!e.target.closest("#chat-ctx-menu") && !e.target.closest("#chat-menu-btn")) document.getElementById("chat-ctx-menu")?.classList.add("hidden"); });

// ── BLOCK USER ──
window.blockUser = async () => {
  document.getElementById("chat-ctx-menu").classList.add("hidden");
  if (!currentPeer || !currentUser) return;
  const peerName = currentPeer.name || 'this user';
  const peerId   = currentPeer.id;
  if (!confirm(`Block ${peerName}? You will no longer see their messages.`)) return;
  try {
    await updateDoc(doc(db, "users", currentUser.uid), {
      blockedUsers: arrayUnion(peerId)
    });
    closeChat(); // sets currentPeer = null — safe because we saved peerName/peerId above
    toast(`🚫 ${peerName} blocked`, 'ok');
  } catch (err) {
    toast('Failed to block: ' + err.message, 'err');
  }
};

window.openBlockedModal = async () => {
  window.showSettingsTab();
  window.setSettingsSection('blocked');
};

window.unblockUser = async (uid) => {
  try {
    await updateDoc(doc(db, 'users', currentUser.uid), {
      blockedUsers: arrayRemove(uid)
    });
    // Force-refresh myBlockedUsers immediately so stale state is cleared
    myBlockedUsers = myBlockedUsers.filter(id => id !== uid);
    toast('User unblocked ✓ — you can now chat normally!', 'ok');
    
    // Refresh blocked contacts on settings page
    if (typeof window.renderSettingsBlockedList === 'function') {
      window.renderSettingsBlockedList();
    }

    // Re-render sidebar so the unblocked conversation reappears
    if (unsubConvs) { unsubConvs(); unsubConvs = null; }
    listenConversations();
  } catch (err) {
    toast('Failed: ' + err.message, 'err');
  }
};

// ── SOFT CLEAR FOR ME ──
window.clearChat = async () => {
  document.getElementById("chat-ctx-menu").classList.add("hidden");
  if (!currentConvId) return;
  if (!confirm("Clear chat history? Only you will see this change.")) return;
  try {
    const nowTs = Timestamp.now();
    await updateDoc(doc(db, "conversations", currentConvId), {
      [`cleared.${currentUser.uid}`]: nowTs,
      [`unread.${currentUser.uid}`]: 0,
      lastMsg: "Chat cleared",
      lastMsgEncrypted: false,
      lastMsgIv: deleteField(),
      lastMsgSenderKeyId: deleteField(),
      lastMsgRecipientKeyId: deleteField(),
      lastMsgSenderId: deleteField(),
      lastMessage: deleteField()
    });
    myClearedAt = nowTs;
    listenMessages(currentConvId);
    toast("Chat cleared for you ✓", "ok");
  } catch (err) {
    console.error("clearChat error:", err);
    toast("Failed: " + err.message, "err");
  }
};

// ── SOFT CLEAR FOR EVERYONE ──
window.clearChatEveryone = async () => {
  document.getElementById("chat-ctx-menu").classList.add("hidden");
  if (!currentConvId || !currentPeer) return;
  const isGroup = !!(currentConv?.isGroup || currentPeer?.isGroup);
  if (!confirm("Clear chat history for EVERYONE? All members will lose the messages.")) return;
  try {
    const nowTs = Timestamp.now();
    const updatePayload = {
      lastMsg: "Chat cleared",
      lastMsgEncrypted: false,
      lastMsgIv: deleteField(),
      lastMsgSenderKeyId: deleteField(),
      lastMsgRecipientKeyId: deleteField(),
      lastMsgSenderId: deleteField(),
      lastMessage: deleteField()
    };
    if (isGroup) {
      const participants = currentConv?.participants || [];
      participants.forEach(p => {
        updatePayload[`cleared.${p}`] = nowTs;
        updatePayload[`unread.${p}`] = 0;
      });
    } else {
      updatePayload[`cleared.${currentUser.uid}`] = nowTs;
      updatePayload[`cleared.${currentPeer.id}`] = nowTs;
      updatePayload[`unread.${currentUser.uid}`] = 0;
      updatePayload[`unread.${currentPeer.id}`] = 0;
    }
    await updateDoc(doc(db, "conversations", currentConvId), updatePayload);
    myClearedAt = nowTs;
    listenMessages(currentConvId);
    toast("Chat cleared for everyone ✓", "ok");
  } catch (err) {
    console.error("clearChatEveryone error:", err);
    toast("Failed: " + err.message, "err");
  }
};

// ── SOFT DELETE FOR ME ──
window.deleteConv = async () => {
  document.getElementById("chat-ctx-menu").classList.add("hidden");
  if (!currentConvId) return;
  if (!confirm("Remove this conversation from your list? Only you will see this change.")) return;
  const convIdToDelete = currentConvId;
  try {
    const nowTs = Timestamp.now();
    closeChat(); // stop listeners
    await updateDoc(doc(db, "conversations", convIdToDelete), {
      [`hiddenUI.${currentUser.uid}`]: true,
      [`cleared.${currentUser.uid}`]: nowTs
    });
    toast("Conversation deleted for you ✓", "ok");
  } catch (err) {
    console.error("deleteConv error:", err);
    toast("Failed: " + err.message, "err");
  }
};

// ── SOFT DELETE FOR EVERYONE ──
window.deleteConvEveryone = async () => {
  document.getElementById("chat-ctx-menu").classList.add("hidden");
  if (!currentConvId || !currentPeer) return;
  const isGroup = !!(currentConv?.isGroup || currentPeer?.isGroup);
  if (isGroup) {
    const isAdmin = (currentConv?.admins || []).includes(currentUser.uid) || currentConv?.createdBy === currentUser.uid;
    if (!isAdmin) {
      toast("Only a group admin can delete the group for everyone.", "err");
      return;
    }
    if (!confirm("Permanently delete this group for EVERYONE?")) return;
  } else {
    if (!confirm("Delete this conversation for EVERYONE? It will be removed from both of your lists.")) return;
  }
  const convIdToDelete = currentConvId;
  try {
    const nowTs = Timestamp.now();
    closeChat(); // stop listeners
    const updatePayload = {
      lastMsg: isGroup ? "Group deleted by admin" : "Chat deleted",
      lastMsgEncrypted: false,
      lastMsgIv: deleteField(),
      lastMsgSenderKeyId: deleteField(),
      lastMsgRecipientKeyId: deleteField(),
      lastMsgSenderId: deleteField(),
      lastMessage: deleteField()
    };
    if (isGroup) {
      (currentConv?.participants || []).forEach(p => {
        updatePayload[`hiddenUI.${p}`] = true;
        updatePayload[`cleared.${p}`] = nowTs;
        updatePayload[`unread.${p}`] = 0;
      });
    } else {
      updatePayload[`hiddenUI.${currentUser.uid}`] = true;
      updatePayload[`hiddenUI.${currentPeer.id}`] = true;
      updatePayload[`cleared.${currentUser.uid}`] = nowTs;
      updatePayload[`cleared.${currentPeer.id}`] = nowTs;
      updatePayload[`unread.${currentUser.uid}`] = 0;
      updatePayload[`unread.${currentPeer.id}`] = 0;
    }
    await updateDoc(doc(db, "conversations", convIdToDelete), updatePayload);
    toast("Conversation deleted for everyone ✓", "ok");
  } catch (err) {
    console.error("deleteConvEveryone error:", err);
    toast("Failed: " + err.message, "err");
  }
};

// ── EMOJI ──
const EMOJIS = ["😀","😂","😍","🥰","😎","🤔","😢","😡","👍","👎","❤️","🔥","🎉","💯","✨","🙏","👏","😭","🤣","😊","😏","🤩","😴","🥳","💪","🎊","🌟","💀","👀","🫡","😤","🥹","🤗","😇","🤯","🫶","💬","🚀","🌈","⚡"];
window.toggleEmoji = () => {
  const box = document.getElementById("emoji-box");
  if (box.classList.contains("hidden")) {
    box.innerHTML = EMOJIS.map(e => `<span onclick="addEmoji('${e}')">${e}</span>`).join("");
    box.classList.remove("hidden");
  } else box.classList.add("hidden");
};
window.addEmoji = (e) => {
  const inp = document.getElementById("msg-inp");
  inp.value += e;
  if (typeof autoResize === "function") autoResize(inp);
  inp.dispatchEvent(new Event("input", { bubbles: true }));
  inp.focus();
  document.getElementById("emoji-box")?.classList.add("hidden");
};
document.addEventListener("click", (e) => {
  if (!e.target.closest("#emoji-box") && !e.target.closest(".emoji-toggle")) {
    document.getElementById("emoji-box")?.classList.add("hidden");
  }
});

// ==========================================================================
// ── CALLING CONTROLLERS (NEXCALL ENGINE: DUAL FIREBASE & SUPABASE RTDB) ──
// ==========================================================================

let incomingCallsListener = null;
let incomingUserCallChannel = null;
let currentIncomingCallId = null;
let currentIncomingCallData = null;
let incomingCallTimeout = null;
let activeCallType = "video";
let callDurationSeconds = 0;
let callTimer = null;
let isAudioMuted = false;
let isVideoDisabled = false;
let isScreenSharing = false;
let isScreenSharePending = false;
let screenShareAttemptSeq = 0;
let isCallMinimized = false;
let audioRingingEl = null;

// Call metadata tracking for WhatsApp-style chat logging
let activeCallSessionId = null;
let activeCallCallerId = null;
let activeCallCalleeId = null;
let activeCallIsHost = false;
let activeCallConnected = false;
const loggedCallKeys = new Set();
const recentlyBusyCallIds = new Set();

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

function fmtDuration(seconds) {
  if (!seconds || seconds <= 0) return "0s";
  const m = Math.floor(seconds / 60);
  const s = seconds % 60;
  if (m === 0) return `${s}s`;
  if (m < 60) return `${m}m ${s}s`;
  const h = Math.floor(m / 60);
  const remM = m % 60;
  return `${h}h ${remM}m`;
}

async function recordCallInChat({ callerId, calleeId, callType, callStatus, duration = 0, callId }) {
  if (!callerId || !calleeId) return;
  const dedupKey = `${callId || 'direct'}_${callStatus}_${duration > 0 ? 'dur' : 'nodur'}`;
  if (callId && loggedCallKeys.has(dedupKey)) return;
  if (callId) loggedCallKeys.add(dedupKey);

  const convId = [callerId, calleeId].sort().join("_");
  const isVoice = callType === "voice";
  const typeLabel = isVoice ? "Voice call" : "Video call";

  let summaryText = "";
  if (callStatus === "completed" && duration > 0) {
    summaryText = `📞 ${typeLabel} (${fmtDuration(duration)})`;
  } else if (callStatus === "missed") {
    summaryText = `📞 Missed ${typeLabel.toLowerCase()}`;
  } else if (callStatus === "declined") {
    summaryText = `📞 Declined ${typeLabel.toLowerCase()}`;
  } else {
    summaryText = `📞 Cancelled ${typeLabel.toLowerCase()}`;
  }

  const callMsgData = {
    type: "call",
    callId: callId || null,
    senderId: callerId,
    receiverId: calleeId,
    callType: callType || "voice",
    callStatus: callStatus, // "completed" | "missed" | "declined" | "cancelled"
    duration: duration || 0,
    text: summaryText,
    createdAt: serverTimestamp()
  };

  try {
    // 1. Ensure conversation exists and is unhidden
    await setDoc(doc(db, "conversations", convId), {
      participants: [callerId, calleeId].sort(),
      lastAt: serverTimestamp(),
      [`hiddenUI.${callerId}`]: false,
      [`hiddenUI.${calleeId}`]: false,
    }, { merge: true }).catch(() => {});

    // 2. Write call message with deterministic ID per call
    const msgDocId = callId ? `call_${callId}` : undefined;
    if (msgDocId) {
      await setDoc(doc(db, "conversations", convId, "messages", msgDocId), callMsgData, { merge: true });
    } else {
      await addDoc(collection(db, "conversations", convId, "messages"), callMsgData);
    }

    // 3. Update conversation lastAt & unread badge for callee if missed
    const unreadUpdate = (callStatus === "missed" && currentUser?.uid === callerId)
      ? { [`unread.${calleeId}`]: increment(1) }
      : {};

    await updateDoc(doc(db, "conversations", convId), {
      lastAt: serverTimestamp(),
      ...unreadUpdate
    }).catch(() => {});

    if (typeof window.loadCallHistory === "function") {
      window.loadCallHistory();
    }
  } catch (err) {
    console.error("recordCallInChat error:", err);
  }
}

// Synthetic Web Audio ringtone fallback (for offline or browser autoplay blocks)
let synthRingInterval = null;

function playSyntheticTone(frequency1 = 440, frequency2 = 480, duration = 1.2) {
  try {
    const ctx = getSharedAudioContext();
    if (!ctx) return;

    const osc1 = ctx.createOscillator();
    const osc2 = ctx.createOscillator();
    const gain = ctx.createGain();

    osc1.type = "sine";
    osc2.type = "sine";
    const now = ctx.currentTime;
    osc1.frequency.setValueAtTime(frequency1, now);
    osc2.frequency.setValueAtTime(frequency2, now);

    gain.gain.setValueAtTime(0.12, now);
    gain.gain.exponentialRampToValueAtTime(0.001, now + duration);

    osc1.connect(gain);
    osc2.connect(gain);
    gain.connect(ctx.destination);

    const toneRecord = { osc1, osc2, gain };
    activeToneNodes.push(toneRecord);

    const cleanup = () => {
      try {
        osc1.disconnect();
        osc2.disconnect();
        gain.disconnect();
      } catch (_) {}
      activeToneNodes = activeToneNodes.filter(n => n !== toneRecord);
    };

    osc1.onended = cleanup;

    osc1.start(now);
    osc2.start(now);
    osc1.stop(now + duration);
    osc2.stop(now + duration);
  } catch (e) {
    console.warn("Synthetic ringtone tone error:", e);
  }
}

function startRingtoneSound() {
  audioRingingEl = document.getElementById("audio-ringing");
  if (audioRingingEl) {
    audioRingingEl.currentTime = 0;
    audioRingingEl.play().catch(() => {
      if (!synthRingInterval) {
        playSyntheticTone(440, 480, 1.2);
        synthRingInterval = setInterval(() => playSyntheticTone(440, 480, 1.2), 3000);
      }
    });
  } else {
    if (!synthRingInterval) {
      playSyntheticTone(440, 480, 1.2);
      synthRingInterval = setInterval(() => playSyntheticTone(440, 480, 1.2), 3000);
    }
  }
}

function stopRingtoneSound() {
  if (audioRingingEl) {
    audioRingingEl.pause();
    audioRingingEl.currentTime = 0;
  }
  if (synthRingInterval) {
    clearInterval(synthRingInterval);
    synthRingInterval = null;
  }
  // Stop and disconnect any lingering active synthetic tone nodes immediately (SC-07)
  if (activeToneNodes && activeToneNodes.length > 0) {
    activeToneNodes.forEach(({ osc1, osc2, gain }) => {
      try { osc1.stop(); } catch (_) {}
      try { osc2.stop(); } catch (_) {}
      try { osc1.disconnect(); } catch (_) {}
      try { osc2.disconnect(); } catch (_) {}
      try { gain.disconnect(); } catch (_) {}
    });
    activeToneNodes = [];
  }
}

function setCallAvatarUI(type, name, photoURL) {
  const letterEl = document.getElementById(`${type}-avatar-letter`);
  const imgEl = document.getElementById(`${type}-avatar-img`);
  if (!letterEl || !imgEl) return;
  if (photoURL) {
    imgEl.src = esc(photoURL);
    imgEl.style.display = "block";
    letterEl.style.display = "none";
  } else {
    imgEl.style.display = "none";
    letterEl.style.display = "block";
    letterEl.textContent = (name || "?").charAt(0).toUpperCase();
  }
}

// ── INITIATE OUTGOING CALL ──
window.startCall = async function(callType = "video") {
  if (currentPeer?.isGroup || currentConv?.isGroup) {
    toast("Group calls coming soon! WebRTC is 1:1 only.", "info");
    return;
  }
  if (!currentPeer || !currentPeer.id) {
    toast("Open a chat first to start a call", "err");
    return;
  }
  if (amIBlocked) {
    toast("Cannot call this user.", "err");
    return;
  }

  activeCallType = callType;
  activeCallCallerId = currentUser.uid;
  activeCallCalleeId = currentPeer.id;
  activeCallIsHost = true;
  activeCallConnected = false;
  activeCallSessionId = null;

  const overlay = document.getElementById("call-overlay");
  const outgoingCard = document.getElementById("outgoing-call-card");
  const incomingCard = document.getElementById("incoming-call-card");
  const outName = document.getElementById("outgoing-callee-name");
  const outEmail = document.getElementById("outgoing-callee-email");
  const outTitle = outgoingCard?.querySelector(".call-title");

  if (outTitle) outTitle.textContent = callType === "voice" ? "Voice Calling" : "Video Calling";
  if (outName) outName.textContent = currentPeer.name || "User";
  if (outEmail) outEmail.textContent = currentPeer.email || "";

  setCallAvatarUI("outgoing", currentPeer.name, currentPeer.photoURL);

  outgoingCard?.classList.remove("hidden");
  incomingCard?.classList.add("hidden");
  overlay?.classList.remove("hidden");

  startRingtoneSound();

  try {
    const callId = await startWebRTCCall(currentUser, currentPeer, callType);
    if (!callId) {
      return;
    }
    if (activeCallIsHost) {
      activeCallSessionId = callId;
    }
  } catch (err) {
    if (err.name === 'AbortError' || err.message === 'Call cancelled by user') {
      console.log("[Calls] Outgoing call cancelled before connect.");
      return;
    }
    console.error("startCall error:", err);
    const isPermDenied = err.name === "NotAllowedError" || err.name === "PermissionDeniedError";
    const msg = isPermDenied
      ? "Camera/Microphone permission was denied. Please allow access in browser settings."
      : "Call failed: " + err.message;
    toast(msg, "err");
    endActiveCallUI();
  }
};

// ── LISTEN FOR INCOMING CALLS (DUAL RTDB: FIRESTORE + SUPABASE) ──
function startIncomingCallsListener(userId) {
  stopIncomingCallsListener();

  // 1. Firebase Firestore Realtime snapshot
  const callsQuery = query(
    collection(db, "calls"),
    where("calleeId", "==", userId),
    where("status", "==", "ringing")
  );

  incomingCallsListener = onSnapshot(callsQuery, (snapshot) => {
    snapshot.docChanges().forEach((change) => {
      if (change.type === "added") {
        const callData = change.doc.data();
        const callId = change.doc.id;

        // Auto-decline if caller is blocked
        if (myBlockedUsers.includes(callData.callerId)) {
          declineWebRTCCall(callId);
          return;
        }

        // Stale call pruning (>45 seconds old)
        const ageMs = getCallAgeMs(callData);
        if (ageMs > 45000) {
          console.log(`[Calls] Pruning stale ringing call ${callId} (${Math.round(ageMs / 1000)}s old)`);
          updateDoc(doc(db, "calls", callId), { status: "ended", reason: "timeout" }).catch(() => {});
          return;
        }

        // If this is the current incoming call or already active call session, skip
        if (currentIncomingCallId === callId || (activeCallSessionId && activeCallSessionId === callId)) {
          return;
        }

        // If already handled as busy, skip
        if (recentlyBusyCallIds.has(callId)) {
          return;
        }

        // Check if user is busy (in active call, connecting/dialing, or already ringing)
        const isBusy = activeCallConnected || Boolean(activeCallSessionId) || Boolean(currentIncomingCallId);
        if (isBusy) {
          recentlyBusyCallIds.add(callId);
          setTimeout(() => recentlyBusyCallIds.delete(callId), 30000);
          console.log(`[Calls] User is busy. Auto-declining incoming call ${callId} from ${callData.callerName || "User"}`);
          declineWebRTCCall(callId, "busy");
          recordCallInChat({
            callerId: callData.callerId,
            calleeId: currentUser.uid,
            callType: callData.callType || "voice",
            callStatus: "missed",
            duration: 0,
            callId: callId
          });
          toast(`Incoming call from ${callData.callerName || "User"} missed (on another call)`, "info");
          return;
        }

        currentIncomingCallId = callId;
        currentIncomingCallData = callData;
        showIncomingCallUI(callData);
      } else if (change.type === "removed") {
        if (currentIncomingCallId === change.doc.id && !activeCallConnected && !hasSelfTransitioned(change.doc.id)) {
          cleanUpCall();
          endActiveCallUI();
          toast("Call cancelled by caller", "info");
        }
      }
    });
  });

}

function startRealtimeCalls(userId) {
  // 2. Supabase Realtime Channel (Zero-Latency WebSockets signaling)
  if (supabase) {
    if (incomingUserCallChannel) {
      try { incomingUserCallChannel.unsubscribe(); } catch (_) {}
      supabase.removeChannel(incomingUserCallChannel).catch(() => {});
      incomingUserCallChannel = null;
    }
    incomingUserCallChannel = supabase.channel(`user-call:${userId}`);
    incomingUserCallChannel
      .on('broadcast', { event: 'incoming-call' }, ({ payload }) => {
        if (!payload || !payload.callId) return;
        if (myBlockedUsers.includes(payload.callerId)) {
          declineWebRTCCall(payload.callId);
          return;
        }

        const callId = payload.callId;

        // Stale call check (>45 seconds old)
        const ageMs = getCallAgeMs(payload);
        if (ageMs > 45000) {
          console.log(`[Calls] Ignoring stale incoming Supabase call ${callId} (${Math.round(ageMs / 1000)}s old)`);
          return;
        }

        // If this is the current incoming call or already active call session, skip
        if (currentIncomingCallId === callId || (activeCallSessionId && activeCallSessionId === callId)) {
          return;
        }

        // If already handled as busy, skip
        if (recentlyBusyCallIds.has(callId)) {
          return;
        }

        // Check if user is busy (in active call, connecting/dialing, or already ringing)
        const isBusy = activeCallConnected || Boolean(activeCallSessionId) || Boolean(currentIncomingCallId);
        if (isBusy) {
          recentlyBusyCallIds.add(callId);
          setTimeout(() => recentlyBusyCallIds.delete(callId), 30000);
          console.log(`[Calls] User is busy. Auto-declining incoming call ${callId} from ${payload.callerName || "User"}`);
          declineWebRTCCall(callId, "busy");
          recordCallInChat({
            callerId: payload.callerId,
            calleeId: currentUser.uid,
            callType: payload.callType || "voice",
            callStatus: "missed",
            duration: 0,
            callId: callId
          });
          toast(`Incoming call from ${payload.callerName || "User"} missed (on another call)`, "info");
          return;
        }

        currentIncomingCallId = callId;
        currentIncomingCallData = payload;
        showIncomingCallUI(payload);
      })
      .on('broadcast', { event: 'call-cancelled' }, ({ payload }) => {
        if (payload && currentIncomingCallId === payload.callId && !activeCallConnected) {
          cleanUpCall();
          endActiveCallUI();
          toast("Call cancelled by caller", "info");
        }
      })
      .subscribe(status => {
        if (currentUser?.uid === userId) reportTest("Call signaling", status);
      });
  }
}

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

function showIncomingCallUI(callData) {
  if (incomingCallTimeout) {
    clearTimeout(incomingCallTimeout);
    incomingCallTimeout = null;
  }

  const overlay = document.getElementById("call-overlay");
  const outgoingCard = document.getElementById("outgoing-call-card");
  const incomingCard = document.getElementById("incoming-call-card");
  const inName = document.getElementById("incoming-caller-name");
  const inEmail = document.getElementById("incoming-caller-email");
  const inTitle = incomingCard?.querySelector(".call-title");

  const callType = callData.callType || "video";
  activeCallType = callType;
  activeCallCallerId = callData.callerId;
  activeCallCalleeId = currentUser.uid;
  activeCallIsHost = false;
  activeCallConnected = false;
  activeCallSessionId = callData.callId || currentIncomingCallId;

  if (inTitle) inTitle.textContent = callType === "voice" ? "Incoming Voice Call" : "Incoming Video Call";
  if (inName) inName.textContent = callData.callerName || "User";
  if (inEmail) inEmail.textContent = callData.callerEmail || "";

  setCallAvatarUI("incoming", callData.callerName, callData.callerPhotoURL);

  incomingCard?.classList.remove("hidden");
  outgoingCard?.classList.add("hidden");
  overlay?.classList.remove("hidden");

  startRingtoneSound();

  // 45s Ringing Watchdog (auto-dismiss and record missed call if unanswered)
  const callIdToWatch = callData.callId || currentIncomingCallId;
  incomingCallTimeout = setTimeout(() => {
    if (currentIncomingCallId === callIdToWatch) {
      console.log(`[Calls] Incoming call ${callIdToWatch} timed out after 45s without answer.`);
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

  // Background Push / SW notification
  if (document.hidden && swRegistration && swRegistration.active) {
    swRegistration.active.postMessage({
      type: 'SHOW_NOTIFICATION',
      title: `Incoming ${callType === "voice" ? "Voice" : "Video"} Call`,
      body: `${callData.callerName} is calling you on ChatWave...`,
      tag: `call-${callData.callId}`
    });
  }
}

// ── ACCEPT INCOMING CALL ──
window.acceptIncomingCall = async function() {
  if (!currentIncomingCallId) return;
  const callIdBeingAccepted = currentIncomingCallId;

  if (incomingCallTimeout) {
    clearTimeout(incomingCallTimeout);
    incomingCallTimeout = null;
  }

  stopRingtoneSound();

  const overlay = document.getElementById("call-overlay");
  const callRoom = document.getElementById("call-room-view");
  const partnerNameEl = document.getElementById("call-partner-name");

  overlay?.classList.add("hidden");
  callRoom?.classList.remove("hidden");
  callRoom?.classList.remove("minimized");

  const callerName = currentIncomingCallData?.callerName || "User";
  if (partnerNameEl) partnerNameEl.textContent = callerName;

  try {
    const result = await acceptWebRTCCall(callIdBeingAccepted, currentUser.uid);

    // Set activeCallConnected only AFTER successful connection
    activeCallConnected = true;
    currentIncomingCallId = null;
    currentIncomingCallData = null;

    const localVid = document.getElementById("local-video");
    const remoteVid = document.getElementById("remote-video");

    if (localVid) localVid.srcObject = result.localStream;
    if (remoteVid) remoteVid.srcObject = result.remoteStream;

    // 1. Configure standard Call Room UI first
    configureCallRoomUI(result.callType, callerName, result.callerPhotoURL);

    // 2. Apply audio-only fallback UI overrides if webcam was unavailable
    if (result.fallbackAudioOnly) {
      isVideoDisabled = true;
      const btn = document.getElementById("btn-toggle-video");
      const vidIcon = btn?.querySelector(".icon-video");
      const vidOffIcon = btn?.querySelector(".icon-video-off");
      if (btn) btn.classList.add("active");
      if (vidIcon) vidIcon.classList.add("hidden");
      if (vidOffIcon) vidOffIcon.classList.remove("hidden");
      if (localVid) localVid.classList.add("hidden");
      toast("Camera unavailable — joined with audio only", "info");
    }

    startCallTimer();
  } catch (err) {
    console.error("acceptIncomingCall error:", err);
    if (err.name === "AbortError") {
      if (err.needsUIClose && currentIncomingCallId === callIdBeingAccepted) {
        endActiveCallUI();
      }
      return;
    }
    const isPermDenied = err.name === "NotAllowedError" || err.name === "PermissionDeniedError";
    const msg = isPermDenied
      ? "Camera/Microphone permission was denied. Please allow access in browser settings."
      : "Failed to connect call: " + err.message;
    toast(msg, "err");
    if (currentIncomingCallId === callIdBeingAccepted) {
      endActiveCallUI();
    }
  }
};

// ── DECLINE / CANCEL / HANGUP ──
window.declineIncomingCall = function() {
  if (activeCallCallerId && activeCallCalleeId) {
    recordCallInChat({
      callerId: activeCallCallerId,
      calleeId: activeCallCalleeId,
      callType: activeCallType,
      callStatus: "declined",
      duration: 0,
      callId: activeCallSessionId
    });
  }
  if (currentIncomingCallId) {
    declineWebRTCCall(currentIncomingCallId);
  }
  endActiveCallUI();
};

window.cancelOutgoingCall = function() {
  if (activeCallCallerId && activeCallCalleeId) {
    recordCallInChat({
      callerId: activeCallCallerId,
      calleeId: activeCallCalleeId,
      callType: activeCallType,
      callStatus: "missed",
      duration: 0,
      callId: activeCallSessionId
    });
  }
  hangUpWebRTCCall();
  endActiveCallUI();
};

window.endActiveCall = function() {
  const duration = callDurationSeconds;
  const status = duration > 0 ? "completed" : (activeCallConnected ? "completed" : "cancelled");
  if (activeCallCallerId && activeCallCalleeId) {
    recordCallInChat({
      callerId: activeCallCallerId,
      calleeId: activeCallCalleeId,
      callType: activeCallType,
      callStatus: status,
      duration: duration,
      callId: activeCallSessionId
    });
  }
  hangUpWebRTCCall(duration);
  endActiveCallUI();
};

// ── CONFIGURE CALL ROOM (VOICE VS VIDEO) ──
function configureCallRoomUI(callType, partnerName, partnerPhotoURL) {
  const voiceContainer = document.getElementById("voice-call-avatar-container");
  const voiceNameEl = document.getElementById("voice-call-partner-name");
  const localContainer = document.getElementById("local-video-container");
  const remoteVid = document.getElementById("remote-video");
  const btnToggleVideo = document.getElementById("btn-toggle-video");
  const btnShareScreen = document.getElementById("btn-share-screen");

  if (voiceNameEl) voiceNameEl.textContent = partnerName || "Partner";

  if (callType === "voice") {
    setCallAvatarUI("voice", partnerName, partnerPhotoURL);
    if (voiceContainer) voiceContainer.classList.remove("hidden");
    if (localContainer) localContainer.classList.add("hidden");
    if (remoteVid) remoteVid.classList.add("hidden");
    if (btnToggleVideo) btnToggleVideo.style.display = "none";
    if (btnShareScreen) btnShareScreen.style.display = "none";
  } else {
    if (voiceContainer) voiceContainer.classList.add("hidden");
    if (localContainer) localContainer.classList.remove("hidden");
    const localVid = document.getElementById("local-video");
    if (localVid) localVid.classList.remove("hidden");
    if (remoteVid) remoteVid.classList.remove("hidden");
    if (btnToggleVideo) btnToggleVideo.style.display = "";
    if (btnShareScreen) btnShareScreen.style.display = "";
  }
}

// ── CALL DURATION TIMER ──
function startCallTimer() {
  stopCallTimer();
  callDurationSeconds = 0;
  const timerEl = document.getElementById("call-duration-timer");
  if (timerEl) timerEl.textContent = "00:00";

  const localVid = document.getElementById("local-video");
  const stream = getLocalStream();
  if (localVid && stream) {
    localVid.srcObject = stream;
  }

  callTimer = setInterval(() => {
    callDurationSeconds++;
    const mins = Math.floor(callDurationSeconds / 60).toString().padStart(2, '0');
    const secs = (callDurationSeconds % 60).toString().padStart(2, '0');
    if (timerEl) timerEl.textContent = `${mins}:${secs}`;
  }, 1000);
}

function stopCallTimer() {
  if (callTimer) {
    clearInterval(callTimer);
    callTimer = null;
  }
}

// ── RESTORE INTERFACE AFTER CALL ──
function endActiveCallUI() {
  if (incomingCallTimeout) {
    clearTimeout(incomingCallTimeout);
    incomingCallTimeout = null;
  }
  stopRingtoneSound();
  stopCallTimer();

  const overlay = document.getElementById("call-overlay");
  const callRoom = document.getElementById("call-room-view");
  const localVid = document.getElementById("local-video");
  const remoteVid = document.getElementById("remote-video");

  if (overlay) overlay.classList.add("hidden");
  if (callRoom) {
    callRoom.classList.add("hidden");
    callRoom.classList.remove("minimized");
  }

  if (localVid) {
    localVid.srcObject = null;
    localVid.classList.remove("hidden");
  }
  if (remoteVid) {
    remoteVid.srcObject = null;
    remoteVid.classList.remove("hidden");
  }

  isAudioMuted = false;
  isVideoDisabled = false;
  isScreenSharing = false;
  isScreenSharePending = false;
  screenShareAttemptSeq++;
  isCallMinimized = false;

  const btnAudio = document.getElementById("btn-toggle-audio");
  const btnVideo = document.getElementById("btn-toggle-video");
  const btnShare = document.getElementById("btn-share-screen");
  if (btnAudio) btnAudio.classList.remove("active");
  if (btnVideo) btnVideo.classList.remove("active");
  if (btnShare) btnShare.classList.remove("active");

  const micIcon = btnAudio?.querySelector(".icon-mic");
  const micOffIcon = btnAudio?.querySelector(".icon-mic-off");
  if (micIcon) micIcon.classList.remove("hidden");
  if (micOffIcon) micOffIcon.classList.add("hidden");

  const vidIcon = btnVideo?.querySelector(".icon-video");
  const vidOffIcon = btnVideo?.querySelector(".icon-video-off");
  if (vidIcon) vidIcon.classList.remove("hidden");
  if (vidOffIcon) vidOffIcon.classList.add("hidden");

  if (currentIncomingCallId && swRegistration && swRegistration.active) {
    swRegistration.active.postMessage({
      type: 'DISMISS_NOTIFICATION',
      tag: `call-${currentIncomingCallId}`
    });
  }

  currentIncomingCallId = null;
  currentIncomingCallData = null;
  activeCallSessionId = null;
  activeCallCallerId = null;
  activeCallCalleeId = null;
  activeCallConnected = false;
  cleanUpCall();
}

// ── HARDWARE & MEDIA TOGGLES ──
window.toggleCallAudio = function() {
  isAudioMuted = !isAudioMuted;
  toggleWebRTCAudio(isAudioMuted);

  const btn = document.getElementById("btn-toggle-audio");
  const micIcon = btn?.querySelector(".icon-mic");
  const micOffIcon = btn?.querySelector(".icon-mic-off");

  if (btn) btn.classList.toggle("active", isAudioMuted);
  if (micIcon) micIcon.classList.toggle("hidden", isAudioMuted);
  if (micOffIcon) micOffIcon.classList.toggle("hidden", !isAudioMuted);
};

window.toggleCallVideo = function() {
  const stream = getLocalStream();
  const videoTracks = stream ? stream.getVideoTracks() : [];
  if (!stream || videoTracks.length === 0) {
    toast("No camera available on this device", "info");
    return;
  }

  isVideoDisabled = !isVideoDisabled;
  toggleWebRTCVideo(isVideoDisabled);

  const btn = document.getElementById("btn-toggle-video");
  const vidIcon = btn?.querySelector(".icon-video");
  const vidOffIcon = btn?.querySelector(".icon-video-off");

  if (btn) btn.classList.toggle("active", isVideoDisabled);
  if (vidIcon) vidIcon.classList.toggle("hidden", isVideoDisabled);
  if (vidOffIcon) vidOffIcon.classList.toggle("hidden", !isVideoDisabled);
};

window.toggleCallScreen = async function() {
  if (isScreenSharePending) return;
  isScreenSharePending = true;
  const attemptSeq = ++screenShareAttemptSeq;
  const sessionAtStart = activeCallSessionId;
  const btn = document.getElementById("btn-share-screen");

  try {
    if (!isScreenSharing) {
      const stream = await toggleWebRTCScreenShare(true, () => {
        if (activeCallSessionId !== sessionAtStart) return;
        isScreenSharing = false;
        if (btn) btn.classList.remove("active");
      });
      if (activeCallSessionId !== sessionAtStart) return;
      if (stream) {
        isScreenSharing = true;
        if (btn) btn.classList.add("active");
      } else {
        isScreenSharing = false;
        if (btn) btn.classList.remove("active");
      }
    } else {
      await toggleWebRTCScreenShare(false);
      if (activeCallSessionId !== sessionAtStart) return;
      isScreenSharing = false;
      if (btn) btn.classList.remove("active");
    }
  } catch (err) {
    console.warn("Screen share error:", err);
    if (activeCallSessionId === sessionAtStart) {
      isScreenSharing = false;
      if (btn) btn.classList.remove("active");
      if (err?.name !== "NotAllowedError" && err?.name !== "AbortError") {
        toast("Unable to share screen: " + (err?.message || "Unknown error"), "err");
      }
    }
  } finally {
    if (screenShareAttemptSeq === attemptSeq) {
      isScreenSharePending = false;
    }
  }
};

window.toggleCallMinimize = function() {
  const callRoom = document.getElementById("call-room-view");
  if (!callRoom) return;
  isCallMinimized = !isCallMinimized;
  callRoom.classList.toggle("minimized", isCallMinimized);
};

// ── REGISTER WEBRTC CALLBACKS ──
registerCallbacks({
  onCallAccepted: () => {
    stopRingtoneSound();
    activeCallConnected = true;
    const overlay = document.getElementById("call-overlay");
    const callRoom = document.getElementById("call-room-view");
    const partnerNameEl = document.getElementById("call-partner-name");

    if (overlay) overlay.classList.add("hidden");
    if (callRoom) {
      callRoom.classList.remove("hidden");
      callRoom.classList.remove("minimized");
    }

    const peerName = currentPeer?.name || "User";
    if (partnerNameEl) partnerNameEl.textContent = peerName;

    configureCallRoomUI(activeCallType, peerName, currentPeer?.photoURL || null);
    startCallTimer();
  },

  onCallEnded: (reason) => {
    const duration = callDurationSeconds;
    let status = "completed";
    if (reason === "declined" || reason === "busy" || reason === "media-failed") {
      status = "declined";
    } else if (duration > 0 || activeCallConnected) {
      status = "completed";
    } else {
      status = "missed";
    }

    if (activeCallCallerId && activeCallCalleeId) {
      recordCallInChat({
        callerId: activeCallCallerId,
        calleeId: activeCallCalleeId,
        callType: activeCallType,
        callStatus: status,
        duration: duration,
        callId: activeCallSessionId
      });
    }

    endActiveCallUI();
    if (reason === "busy") {
      toast("User is busy on another call", "err");
    } else if (reason === "media-failed") {
      toast("Contact was unable to access microphone/camera", "err");
    } else if (reason === "declined") {
      toast("Contact declined the call", "err");
    } else if (reason === "timeout") {
      toast("No answer", "info");
    } else if (reason === "disconnected") {
      toast("Call disconnected due to network issues", "err");
    } else if (reason === "failed") {
      toast("Call connection failed", "err");
    } else {
      toast("Call ended", "ok");
    }
  },

  onRemoteStream: (stream) => {
    const remoteVid = document.getElementById("remote-video");
    if (remoteVid) remoteVid.srcObject = stream;
  },

  onError: (errorMsg) => {
    toast(errorMsg, "err");
    endActiveCallUI();
  }
});

// ── BIND CALL CONTROL BUTTON LISTENERS ──
document.getElementById("btn-cancel-call")?.addEventListener("click", window.cancelOutgoingCall);
document.getElementById("btn-decline-call")?.addEventListener("click", window.declineIncomingCall);
document.getElementById("btn-accept-call")?.addEventListener("click", window.acceptIncomingCall);
document.getElementById("btn-hangup")?.addEventListener("click", window.endActiveCall);
document.getElementById("btn-toggle-audio")?.addEventListener("click", window.toggleCallAudio);
document.getElementById("btn-toggle-video")?.addEventListener("click", window.toggleCallVideo);
document.getElementById("btn-share-screen")?.addEventListener("click", window.toggleCallScreen);
document.getElementById("btn-minimize-call")?.addEventListener("click", window.toggleCallMinimize);

// ══════════════════════════════════════════════════════════════════════════════
// OBSIDIAN WAVE CALL STUDIO & CALL PAGE ORCHESTRATION
// ══════════════════════════════════════════════════════════════════════════════

let activeCallFilter = "all";
let cachedCallHistory = [];

function fmtCallTime(timestamp) {
  if (!timestamp) return "";
  const d = timestamp.toDate ? timestamp.toDate() : (timestamp.seconds ? new Date(timestamp.seconds * 1000) : new Date(timestamp));
  if (isNaN(d.getTime())) return "";
  const now = new Date();
  const diffMs = now - d;
  const diffDays = Math.floor(diffMs / (1000 * 60 * 60 * 24));
  const timeStr = d.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' });

  if (diffDays === 0) return timeStr;
  if (diffDays === 1) return `Yesterday`;
  if (diffDays < 7) {
    const days = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];
    return days[d.getDay()];
  }
  return d.toLocaleDateString([], { month: 'short', day: 'numeric' });
}

window.showChatsTab = function() {
  document.getElementById("rail-btn-chats")?.classList.add("active");
  document.getElementById("rail-btn-calls")?.classList.remove("active");
  document.getElementById("rail-btn-settings")?.classList.remove("active");

  document.getElementById("sidebar")?.classList.remove("hidden");
  document.getElementById("sidebar-calls")?.classList.add("hidden");
  document.getElementById("sidebar-settings")?.classList.add("hidden");

  document.getElementById("calls-hub")?.classList.add("hidden");
  document.getElementById("settings-stage")?.classList.add("hidden");

  if (currentPeer) {
    document.getElementById("chat-view")?.classList.remove("hidden");
    document.getElementById("welcome")?.classList.add("hidden");
  } else {
    document.getElementById("chat-view")?.classList.add("hidden");
    document.getElementById("welcome")?.classList.remove("hidden");
  }
};

window.showCallsTab = function() {
  document.getElementById("rail-btn-calls")?.classList.add("active");
  document.getElementById("rail-btn-chats")?.classList.remove("active");
  document.getElementById("rail-btn-settings")?.classList.remove("active");

  document.getElementById("sidebar-calls")?.classList.remove("hidden");
  document.getElementById("sidebar")?.classList.add("hidden");
  document.getElementById("sidebar-settings")?.classList.add("hidden");

  document.getElementById("settings-stage")?.classList.add("hidden");

  // Synchronize avatar on calls header
  const callAv = document.getElementById("calls-my-av");
  if (callAv && currentUser) {
    if (currentUser.photoURL) {
      callAv.innerHTML = `<img src="${esc(currentUser.photoURL)}" alt="" style="width:100%;height:100%;border-radius:50%;object-fit:cover;">`;
    } else {
      callAv.textContent = (currentUser.displayName || currentUser.email || "?").charAt(0).toUpperCase();
    }
  }

  // Show Calls Studio Hub in main stage if not inside a full screen call
  const callRoom = document.getElementById("call-room-view");
  const isCallActive = callRoom && !callRoom.classList.contains("hidden");
  if (!isCallActive) {
    document.getElementById("calls-hub")?.classList.remove("hidden");
    document.getElementById("chat-view")?.classList.add("hidden");
    document.getElementById("welcome")?.classList.add("hidden");
  }

  window.loadCallHistory();
};

window.showSettingsTab = function() {
  document.getElementById("rail-btn-settings")?.classList.add("active");
  document.getElementById("rail-btn-chats")?.classList.remove("active");
  document.getElementById("rail-btn-calls")?.classList.remove("active");

  document.getElementById("sidebar-settings")?.classList.remove("hidden");
  document.getElementById("sidebar")?.classList.add("hidden");
  document.getElementById("sidebar-calls")?.classList.add("hidden");

  document.getElementById("settings-stage")?.classList.remove("hidden");
  document.getElementById("calls-hub")?.classList.add("hidden");
  document.getElementById("chat-view")?.classList.add("hidden");
  document.getElementById("welcome")?.classList.add("hidden");

  // Synchronize profile data and blocked contacts
  loadMyProfile();
  renderSettingsBlockedList();

  // Ensure chime switch matches local state
  const chimeToggle = document.getElementById("toggle-sound-chime");
  if (chimeToggle) {
    chimeToggle.checked = localStorage.getItem("chatwave_sound_enabled") !== "false";
  }

  // Check notification permission state
  const permLabel = document.getElementById("btn-notif-perm-label");
  if (permLabel && "Notification" in window) {
    if (Notification.permission === "granted") {
      permLabel.textContent = "Notifications Enabled ✓";
    } else if (Notification.permission === "denied") {
      permLabel.textContent = "Notifications Blocked";
    }
  }
};

const settingsSectionMeta = {
  account: {
    icon: "manage_accounts",
    title: "Account & Profile",
    desc: "Manage your profile photo, display name, and contact details"
  },
  privacy: {
    icon: "lock",
    title: "Privacy & Security",
    desc: "Manage end-to-end encryption keys, PIN, and privacy settings"
  },
  blocked: {
    icon: "block",
    title: "Blocked Contacts",
    desc: "Manage contacts you have restricted from calling or messaging you"
  },
  notifications: {
    icon: "notifications",
    title: "Notifications & Audio",
    desc: "Configure incoming message tones, desktop alerts, and ringtones"
  }
};

window.setSettingsSection = function(secId) {
  const meta = settingsSectionMeta[secId] || settingsSectionMeta.account;
  const iconEl = document.getElementById("settings-stage-icon");
  const titleEl = document.getElementById("settings-stage-title");
  const descEl = document.getElementById("settings-stage-desc");

  if (iconEl) iconEl.textContent = meta.icon;
  if (titleEl) titleEl.textContent = meta.title;
  if (descEl) descEl.textContent = meta.desc;

  document.querySelectorAll(".settings-nav-item").forEach(item => {
    item.classList.remove("active");
  });
  document.getElementById(`set-nav-${secId}`)?.classList.add("active");

  document.querySelectorAll(".settings-section").forEach(sec => {
    sec.classList.add("hidden");
  });
  document.getElementById(`settings-sec-${secId}`)?.classList.remove("hidden");

  if (secId === "blocked") {
    renderSettingsBlockedList();
  }
};

window.filterSettingsSections = function(query) {
  const q = (query || "").toLowerCase().trim();
  document.querySelectorAll(".settings-nav-item").forEach(item => {
    if (item.classList.contains("danger")) return;
    const title = item.querySelector(".settings-nav-title")?.textContent.toLowerCase() || "";
    const desc = item.querySelector(".settings-nav-desc")?.textContent.toLowerCase() || "";
    if (title.includes(q) || desc.includes(q)) {
      item.style.display = "flex";
    } else {
      item.style.display = "none";
    }
  });
};

window.renderSettingsBlockedList = async function() {
  const listEl = document.getElementById("settings-blocked-list");
  if (!listEl) return;

  if (!myBlockedUsers || myBlockedUsers.length === 0) {
    listEl.innerHTML = `
      <div class="empty-settings-blocked">
        <span class="material-symbols-outlined text-tertiary">check_circle</span>
        <p>No blocked contacts</p>
        <small>You have not restricted any contacts.</small>
      </div>`;
    return;
  }

  listEl.innerHTML = `<p style="color:var(--outline);font-size:.82rem;padding:12px 0;text-align:center;">Fetching blocked contacts…</p>`;
  try {
    const items = await Promise.all(myBlockedUsers.map(async (uid) => {
      try {
        const u = await fetchUserCached(uid);
        return { uid, ...(u || { name: 'Unknown', email: uid, photoURL: '' }) };
      } catch {
        return { uid, name: 'Unknown', email: uid, photoURL: '' };
      }
    }));

    listEl.innerHTML = items.map(u => {
      const avHtml = u.photoURL
        ? `<img src="${esc(u.photoURL)}" alt="" />`
        : (u.name || "?").charAt(0).toUpperCase();

      return `
        <div class="settings-blocked-item">
          <div class="av">${avHtml}</div>
          <div class="sbi-info">
            <span class="sbi-name">${esc(u.name || 'User')}</span>
            <span class="sbi-email">${esc(u.email || u.uid)}</span>
          </div>
          <button class="btn-secondary btn-sm" onclick="unblockUser('${esc(u.uid)}')" type="button">
            <span>Unblock</span>
          </button>
        </div>
      `;
    }).join('');
  } catch (err) {
    listEl.innerHTML = `<p style="color:var(--red);text-align:center;padding:12px 0;">Failed to load contacts.</p>`;
  }
};

window.toggleSoundSetting = function(enabled) {
  try {
    localStorage.setItem("chatwave_sound_enabled", enabled ? "true" : "false");
    toast(`Message audio chime ${enabled ? "enabled" : "muted"}`, "info");
  } catch (e) {}
};

window.requestDesktopNotifPermission = async function() {
  if (!("Notification" in window)) {
    toast("Notifications are not supported by your browser.", "err");
    return;
  }
  const perm = await Notification.requestPermission();
  const label = document.getElementById("btn-notif-perm-label");
  if (perm === "granted") {
    if (label) label.textContent = "Notifications Enabled ✓";
    toast("Desktop notifications enabled! ✓", "ok");
  } else {
    if (label) label.textContent = "Notifications Blocked";
    toast("Notification permission was not granted.", "err");
  }
};

window.loadCallHistory = async function() {
  const container = document.getElementById("calls-history-list");
  const empty = document.getElementById("empty-calls");
  if (!container) return;

  if (!allConvs || allConvs.length === 0) {
    if (empty) empty.classList.remove("hidden");
    return;
  }

  try {
    const callPromises = allConvs.slice(0, 20).map(async (conv) => {
      try {
        const q = query(
          collection(db, "conversations", conv.id, "messages"),
          where("type", "==", "call"),
          limit(15)
        );
        const snap = await getDocs(q);
        const records = [];
        snap.forEach(d => {
          records.push({ id: d.id, convId: conv.id, ...d.data() });
        });
        return records;
      } catch (e) {
        return [];
      }
    });

    const results = await Promise.all(callPromises);
    const flattened = results.flat();

    // Sort descending by timestamp
    flattened.sort((a, b) => {
      const tA = a.createdAt?.toMillis ? a.createdAt.toMillis() : (a.createdAt?.seconds ? a.createdAt.seconds * 1000 : 0);
      const tB = b.createdAt?.toMillis ? b.createdAt.toMillis() : (b.createdAt?.seconds ? b.createdAt.seconds * 1000 : 0);
      return tB - tA;
    });

    cachedCallHistory = flattened;
    await renderCallHistoryItems(cachedCallHistory);
  } catch (err) {
    console.warn("loadCallHistory error:", err);
  }
};

async function renderCallHistoryItems(records) {
  const container = document.getElementById("calls-history-list");
  const empty = document.getElementById("empty-calls");
  if (!container) return;

  container.innerHTML = "";
  if (empty) container.appendChild(empty);

  if (!records || records.length === 0) {
    if (empty) empty.classList.remove("hidden");
    return;
  }
  if (empty) empty.classList.add("hidden");

  for (const record of records) {
    const peerId = record.senderId === currentUser?.uid ? record.receiverId : record.senderId;
    if (!peerId) continue;

    const peer = await fetchUserCached(peerId) || { name: "User", email: "", photoURL: null };
    const isMe = record.senderId === currentUser?.uid;
    const isVoice = record.callType === "voice";
    const isMissed = record.callStatus === "missed";
    const isDeclined = record.callStatus === "declined";

    const item = document.createElement("div");
    item.className = `call-record-item ${isMissed ? 'missed-call' : ''}`;
    item.dataset.name = (peer.name || "").toLowerCase();

    const avLetter = (peer.name || "?").charAt(0).toUpperCase();
    const avHtml = peer.photoURL
      ? `<img src="${esc(peer.photoURL)}" alt="" />`
      : avLetter;

    let dirIconClass = "incoming";
    let dirIcon = "call_received";
    let subText = `Incoming ${isVoice ? "Voice" : "Video"} • ${fmtDuration(record.duration)}`;

    if (isMissed) {
      dirIconClass = "missed";
      dirIcon = "call_missed";
      subText = `Missed ${isVoice ? "Voice" : "Video"} Call`;
    } else if (isDeclined) {
      dirIconClass = "missed";
      dirIcon = "call_missed";
      subText = isMe ? "Call Declined" : `Declined ${isVoice ? "Voice" : "Video"}`;
    } else if (isMe) {
      dirIconClass = "outgoing";
      dirIcon = "call_made";
      subText = `Outgoing ${isVoice ? "Voice" : "Video"} • ${fmtDuration(record.duration)}`;
    }

    item.innerHTML = `
      <div class="call-item-av">${avHtml}</div>
      <div class="call-item-info">
        <div class="call-item-top">
          <span class="call-item-name">${esc(peer.name || "User")}</span>
          <span class="call-item-time">${esc(fmtCallTime(record.createdAt))}</span>
        </div>
        <div class="call-item-sub ${isMissed ? 'missed-text' : ''}">
          <span class="material-symbols-outlined call-dir-icon ${dirIconClass}">${dirIcon}</span>
          <span>${esc(subText)}</span>
        </div>
      </div>
      <div class="call-item-actions">
        <button class="call-quick-btn ${isVoice ? 'call-voice' : 'call-video'}" title="${isVoice ? 'Call Back Voice' : 'Call Back Video'}" type="button">
          <span class="material-symbols-outlined">${isVoice ? 'call' : 'videocam'}</span>
        </button>
      </div>
    `;

    // Row click -> opens chat with that user
    item.addEventListener("click", () => {
      window.showChatsTab();
      window.startChat(peerId);
    });

    // Callback button click -> immediately calls back
    const qBtn = item.querySelector(".call-quick-btn");
    qBtn?.addEventListener("click", (e) => {
      e.stopPropagation();
      window.startDirectCall(peerId, record.callType || "voice");
    });

    container.appendChild(item);
  }

  applyCallHistoryFilters();
}

window.setCallHistoryFilter = function(filter) {
  activeCallFilter = filter;
  document.querySelectorAll("#call-filter-pills .pill").forEach(p => p.classList.remove("active"));
  const btn = document.getElementById(`call-filter-${filter}`);
  if (btn) btn.classList.add("active");
  applyCallHistoryFilters();
};

window.filterCallHistory = function(query) {
  applyCallHistoryFilters((query || "").toLowerCase());
};

function applyCallHistoryFilters(searchVal) {
  const query = searchVal !== undefined ? searchVal : (document.getElementById("search-calls-inp")?.value?.toLowerCase() || "");
  const items = document.querySelectorAll(".call-record-item");

  items.forEach(el => {
    const name = el.dataset.name || "";
    const isMissed = el.classList.contains("missed-call");
    const matchesSearch = name.includes(query);

    if (!matchesSearch) {
      el.style.display = "none";
      return;
    }

    if (activeCallFilter === "missed") {
      el.style.display = isMissed ? "flex" : "none";
    } else {
      el.style.display = "flex";
    }
  });
}

// ── QUICK CALL MODAL & SEARCH ──
window.openStartCallModal = async function(defaultType = 'video') {
  const title = document.getElementById("start-call-modal-title");
  const findInp = document.getElementById("call-find-email");
  const findRes = document.getElementById("call-find-result");
  const quickList = document.getElementById("quick-contacts-list");

  if (title) title.textContent = defaultType === "voice" ? "Start Voice Call" : "Start Video Call";
  if (findInp) findInp.value = "";
  if (findRes) findRes.innerHTML = "";

  if (quickList) {
    quickList.innerHTML = `<div style="color:var(--outline);font-size:0.8rem;text-align:center;padding:12px;">Loading contacts…</div>`;
    const peers = [];
    if (allConvs && allConvs.length > 0) {
      for (const c of allConvs) {
        const pid = c.participants?.find(p => p !== currentUser?.uid);
        if (pid && !peers.includes(pid)) peers.push(pid);
      }
    }

    if (peers.length === 0) {
      quickList.innerHTML = `<div style="color:var(--outline);font-size:0.8rem;text-align:center;padding:12px;">No contacts found. Type an email address above to call.</div>`;
    } else {
      quickList.innerHTML = "";
      for (const pid of peers.slice(0, 10)) {
        const u = await fetchUserCached(pid);
        if (!u) continue;
        const row = document.createElement("div");
        row.className = "quick-contact-row";
        const avLetter = (u.name || "?").charAt(0).toUpperCase();
        const avHtml = u.photoURL
          ? `<img src="${esc(u.photoURL)}" alt="${esc(u.name)}" />`
          : avLetter;
        row.innerHTML = `
          <div class="qc-av">${avHtml}</div>
          <div class="qc-info">
            <span class="qc-name">${esc(u.name || 'User')}</span>
            <span class="qc-email">${esc(u.email || '')}</span>
          </div>
          <div class="qc-actions">
            <button class="qc-btn qc-btn-voice" title="Voice Call" type="button">
              <span class="material-symbols-outlined">call</span>
            </button>
            <button class="qc-btn qc-btn-video" title="Video Call" type="button">
              <span class="material-symbols-outlined">videocam</span>
            </button>
          </div>
        `;

        row.querySelector(".qc-btn-voice")?.addEventListener("click", () => {
          window.startDirectCall(pid, "voice");
        });
        row.querySelector(".qc-btn-video")?.addEventListener("click", () => {
          window.startDirectCall(pid, "video");
        });

        quickList.appendChild(row);
      }
    }
  }

  openModal("start-call-modal");
};

let callFindTimer = null;
window.findCallUser = function(val) {
  clearTimeout(callFindTimer);
  const res = document.getElementById("call-find-result");
  if (!val || val.length < 3) {
    if (res) res.innerHTML = "";
    return;
  }
  callFindTimer = setTimeout(async () => {
    if (res) res.innerHTML = `<div style="color:var(--outline);font-size:.82rem;padding:8px 0">Searching contacts…</div>`;
    try {
      const q = query(collection(db, "users"), where("email", "==", val.trim().toLowerCase()), limit(1));
      const snap = await getDocs(q);
      if (snap.empty) {
        if (res) res.innerHTML = `<div style="color:var(--outline);font-size:.82rem;padding:8px 0">No user found with that email.</div>`;
        return;
      }
      const u = snap.docs[0].data();
      if (u.uid === currentUser?.uid) {
        if (res) res.innerHTML = `<div style="color:var(--outline);font-size:.82rem;padding:8px 0">That's your own email.</div>`;
        return;
      }
      usersCache.set(u.uid, u);
      const avHtml = u.photoURL
        ? `<img src="${esc(u.photoURL)}" alt="" style="width:100%;height:100%;border-radius:50%;object-fit:cover;" />`
        : (u.name || "?").charAt(0).toUpperCase();

      if (res) {
        res.innerHTML = `
          <div class="quick-contact-row" style="margin-top:8px;">
            <div class="qc-av">${avHtml}</div>
            <div class="qc-info">
              <span class="qc-name">${esc(u.name || 'User')}</span>
              <span class="qc-email">${esc(u.email || '')}</span>
            </div>
            <div class="qc-actions">
              <button class="qc-btn qc-call-voice" title="Voice Call" type="button">
                <span class="material-symbols-outlined">call</span>
              </button>
              <button class="qc-btn qc-call-video" title="Video Call" type="button">
                <span class="material-symbols-outlined">videocam</span>
              </button>
            </div>
          </div>
        `;
        res.querySelector(".qc-call-voice")?.addEventListener("click", () => {
          window.startDirectCall(u.uid, "voice");
        });
        res.querySelector(".qc-call-video")?.addEventListener("click", () => {
          window.startDirectCall(u.uid, "video");
        });
      }
    } catch (err) {
      console.warn("findCallUser error:", err);
      if (res) res.innerHTML = `<div style="color:var(--red);font-size:.82rem;padding:8px 0">Search failed: ${esc(err.message)}</div>`;
    }
  }, 350);
};

window.startDirectCall = async function(peerId, callType = "video") {
  closeModal("start-call-modal");
  const user = await fetchUserCached(peerId);
  if (!user) {
    toast("User profile could not be loaded", "err");
    return;
  }
  currentPeer = {
    id: user.uid,
    name: user.name || "User",
    email: user.email || "",
    photoURL: user.photoURL || null
  };
  window.startCall(callType);
};

window.toggleCallFullscreen = function() {
  const room = document.getElementById("call-room-view");
  if (!document.fullscreenElement) {
    if (room?.requestFullscreen) {
      room.requestFullscreen().catch(() => {});
    } else if (room?.webkitRequestFullscreen) {
      room.webkitRequestFullscreen();
    }
  } else {
    if (document.exitFullscreen) {
      document.exitFullscreen().catch(() => {});
    } else if (document.webkitExitFullscreen) {
      document.webkitExitFullscreen();
    }
  }
};

// ═══════════════════════════════════════════════════════
// ── GROUP CHATS MANAGEMENT ──
// ═══════════════════════════════════════════════════════
let newGroupSelectedMembers = new Map();
let newGroupPhotoURL = "";

function populateRecentContactsForGroup() {
  const container = document.getElementById("new-group-recent-contacts");
  if (!container) return;
  container.innerHTML = "";

  const contacts = [];
  const seenUids = new Set([currentUser.uid]);

  for (const c of allConvs) {
    if (c.isGroup) continue;
    const peerId = (c.participants || []).find(p => p !== currentUser.uid);
    if (!peerId || seenUids.has(peerId) || myBlockedUsers.includes(peerId)) continue;
    seenUids.add(peerId);
    const cached = usersCache.get(peerId);
    contacts.push({
      uid: peerId,
      name: cached?.name || "User",
      email: cached?.email || "",
      photoURL: cached?.photoURL || ""
    });
  }

  if (contacts.length === 0) {
    container.innerHTML = `<div style="color:var(--text3);font-size:.82rem;padding:8px 0;text-align:center;">No recent contacts. Use the search bar above.</div>`;
    return;
  }

  contacts.forEach(u => {
    const isAdded = newGroupSelectedMembers.has(u.uid);
    const item = document.createElement("div");
    item.className = "group-contact-pick-item";
    item.id = `pick-contact-${u.uid}`;
    item.innerHTML = `
      <div class="av" style="width:34px;height:34px;font-size:.8rem;">
        ${u.photoURL ? `<img src="${esc(u.photoURL)}"/>` : esc(initials(u.name))}
      </div>
      <div style="flex:1;min-width:0;">
        <div style="font-weight:600;font-size:.85rem;color:var(--text);">${esc(u.name)}</div>
        <div style="font-size:.76rem;color:var(--text3);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">${esc(u.email || "")}</div>
      </div>
      <button type="button" class="btn-pick ${isAdded ? 'picked' : ''}" style="padding:4px 10px;font-size:.78rem;border-radius:var(--radius-sm);cursor:pointer;" onclick="toggleGroupCandidateFromPick('${u.uid}', '${esc(u.name)}', '${esc(u.email)}', '${esc(u.photoURL)}')">
        ${isAdded ? 'Added ✓' : '+ Add'}
      </button>
    `;
    container.appendChild(item);
  });
}

window.toggleGroupCandidateFromPick = (uid, name, email, photoURL) => {
  if (newGroupSelectedMembers.has(uid)) {
    window.removeGroupMemberCandidate(uid);
  } else {
    window.addGroupMemberCandidate(uid, name, email, photoURL);
  }
};

function renderNewGroupChips() {
  const container = document.getElementById("new-group-selected-chips");
  const countEl = document.getElementById("new-group-member-count");
  if (!container) return;
  container.innerHTML = "";

  if (countEl) countEl.textContent = newGroupSelectedMembers.size;

  newGroupSelectedMembers.forEach((member, uid) => {
    const isMe = uid === currentUser.uid;
    const chip = document.createElement("div");
    chip.className = "member-chip";
    chip.innerHTML = `
      <span>${esc(member.name)}${isMe ? " (You)" : ""}</span>
      ${!isMe ? `<button type="button" onclick="removeGroupMemberCandidate('${uid}')" title="Remove">&times;</button>` : ""}
    `;
    container.appendChild(chip);
  });

  // Update pick buttons in recent contacts
  document.querySelectorAll(".group-contact-pick-item").forEach(item => {
    const uid = item.id.replace("pick-contact-", "");
    const btn = item.querySelector("button");
    if (btn) {
      const isAdded = newGroupSelectedMembers.has(uid);
      btn.className = `btn-pick ${isAdded ? 'picked' : ''}`;
      btn.textContent = isAdded ? 'Added ✓' : '+ Add';
    }
  });
}

window.openNewGroupModal = () => {
  closeModal('new-chat-modal');
  
  const nameInp = document.getElementById("new-group-name");
  const descInp = document.getElementById("new-group-desc");
  const searchInp = document.getElementById("new-group-search-email");
  const searchRes = document.getElementById("new-group-search-result");
  if (nameInp) nameInp.value = "";
  if (descInp) descInp.value = "";
  if (searchInp) searchInp.value = "";
  if (searchRes) searchRes.innerHTML = "";

  newGroupPhotoURL = "";
  const avPrev = document.getElementById("new-group-av-preview");
  if (avPrev) avPrev.innerHTML = `<span class="material-symbols-outlined">groups</span>`;
  const removeLink = document.getElementById("btn-remove-new-group-av");
  if (removeLink) removeLink.classList.add("hidden");

  newGroupSelectedMembers.clear();
  newGroupSelectedMembers.set(currentUser.uid, {
    uid: currentUser.uid,
    name: currentUser.displayName || currentUser.email?.split("@")[0] || "You",
    email: currentUser.email || "",
    photoURL: currentUser.photoURL || ""
  });

  renderNewGroupChips();
  populateRecentContactsForGroup();
  openModal('new-group-modal');
  setTimeout(() => nameInp?.focus(), 150);
};

window.handleNewGroupAvSelect = (e) => {
  const file = e.target.files[0];
  if (!file) return;
  e.target.value = "";
  openCropModal(file, "newGroup");
};

window.removeNewGroupAv = (e) => {
  if (e) e.stopPropagation();
  newGroupPhotoURL = "";
  const avPrev = document.getElementById("new-group-av-preview");
  if (avPrev) avPrev.innerHTML = `<span class="material-symbols-outlined">groups</span>`;
  const removeLink = document.getElementById("btn-remove-new-group-av");
  if (removeLink) removeLink.classList.add("hidden");
};

let searchGroupCandidateTimer = null;
window.searchGroupMemberCandidate = (val) => {
  clearTimeout(searchGroupCandidateTimer);
  const res = document.getElementById("new-group-search-result");
  if (!val || val.length < 3) { res.innerHTML = ""; return; }
  searchGroupCandidateTimer = setTimeout(async () => {
    res.innerHTML = `<div style="color:var(--text3);font-size:.82rem;padding:6px 0;">Searching...</div>`;
    try {
      const q = query(collection(db, "users"), where("email", "==", val.trim().toLowerCase()), limit(1));
      const snap = await getDocs(q);
      if (snap.empty) {
        res.innerHTML = `<div class="uc-notfound">No user found with that email.</div>`;
        return;
      }
      const u = { id: snap.docs[0].id, ...snap.docs[0].data() };
      if (u.id === currentUser.uid) {
        res.innerHTML = `<div style="color:var(--text3);font-size:.82rem;padding:6px 0;">That's you! You are already added as admin.</div>`;
        return;
      }
      if (newGroupSelectedMembers.has(u.id)) {
        res.innerHTML = `<div style="color:var(--text3);font-size:.82rem;padding:6px 0;">Already added</div>`;
        return;
      }
      res.innerHTML = `
        <div class="group-contact-pick-item" style="margin-top:6px;">
          <div class="av" style="width:32px;height:32px;font-size:.78rem;">
            ${u.photoURL ? `<img src="${esc(u.photoURL)}"/>` : esc(initials(u.name || "?"))}
          </div>
          <div style="flex:1;min-width:0;">
            <div style="font-weight:600;font-size:.86rem;color:var(--text);">${esc(u.name || "User")}</div>
            <div style="font-size:.76rem;color:var(--text3);">${esc(u.email || "")}</div>
          </div>
          <button type="button" class="btn-primary" style="padding:4px 10px;font-size:.78rem;" onclick="addGroupMemberCandidate('${u.id}', '${esc(u.name || "User")}', '${esc(u.email || "")}', '${esc(u.photoURL || "")}')">Add</button>
        </div>
      `;
    } catch (e) {
      res.innerHTML = `<div class="uc-notfound">Error searching user: ${esc(e.message)}</div>`;
    }
  }, 300);
};

window.addGroupMemberCandidate = (uid, name, email, photoURL) => {
  newGroupSelectedMembers.set(uid, { uid, name, email, photoURL });
  const searchInp = document.getElementById("new-group-search-email");
  const searchRes = document.getElementById("new-group-search-result");
  if (searchInp) searchInp.value = "";
  if (searchRes) searchRes.innerHTML = "";
  renderNewGroupChips();
};

window.removeGroupMemberCandidate = (uid) => {
  if (uid === currentUser.uid) return;
  newGroupSelectedMembers.delete(uid);
  renderNewGroupChips();
};

window.createGroupChat = async () => {
  const nameInp = document.getElementById("new-group-name");
  const descInp = document.getElementById("new-group-desc");
  const btn = document.getElementById("btn-submit-create-group");

  const name = nameInp?.value?.trim();
  const desc = descInp?.value?.trim() || "";

  if (!name) {
    toast("Please enter a group name", "err");
    nameInp?.focus();
    return;
  }
  if (newGroupSelectedMembers.size < 2) {
    toast("Please add at least 1 other member to the group", "err");
    return;
  }

  const prevText = btn?.innerHTML;
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<div class="spin" style="width:16px;height:16px;border-width:2px;display:inline-block;margin-right:6px;"></div>Creating...`;
  }

  try {
    const participantIds = Array.from(newGroupSelectedMembers.keys());
    const unreadMap = {};
    const hiddenUIMap = {};
    participantIds.forEach(id => {
      unreadMap[id] = 0;
      hiddenUIMap[id] = false;
    });

    const newGroupDoc = {
      isGroup: true,
      groupName: name,
      groupDesc: desc,
      groupPhotoURL: newGroupPhotoURL || "",
      createdBy: currentUser.uid,
      admins: [currentUser.uid],
      participants: participantIds,
      unread: unreadMap,
      hiddenUI: hiddenUIMap,
      lastAt: serverTimestamp(),
      lastMsg: `${currentUser.displayName || "Admin"} created group "${name}"`
    };

    const docRef = await addDoc(collection(db, "conversations"), newGroupDoc);

    // Initial system message
    await addDoc(collection(db, "conversations", docRef.id, "messages"), {
      type: "system",
      text: `${currentUser.displayName || "Admin"} created group "${name}"`,
      senderId: currentUser.uid,
      createdAt: serverTimestamp()
    });

    closeModal("new-group-modal");
    toast(`Group "${name}" created!`, "ok");

    openChat(docRef.id, null, { name: name, isGroup: true, photoURL: newGroupPhotoURL || "" }, {
      id: docRef.id,
      ...newGroupDoc
    });
  } catch (err) {
    console.error("createGroupChat error:", err);
    toast("Failed to create group: " + err.message, "err");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = prevText;
    }
  }
};

window.handleChatHeaderClick = () => {
  const isGroup = !!(currentConv?.isGroup || currentPeer?.isGroup);
  if (isGroup) {
    window.openGroupInfoModal();
  }
};

window.openGroupInfoModal = async () => {
  if (!currentConvId) return;
  const convSnap = await getDoc(doc(db, "conversations", currentConvId));
  if (!convSnap.exists()) return;
  currentConv = { id: convSnap.id, ...convSnap.data() };

  const nameEl = document.getElementById("group-info-name");
  const descEl = document.getElementById("group-info-desc");
  const subEl = document.getElementById("group-info-created-sub");
  const countEl = document.getElementById("group-members-label");
  const listEl = document.getElementById("group-members-list");
  const addInp = document.getElementById("group-add-member-inp");
  const addRes = document.getElementById("group-add-member-result");
  const btnDeleteAll = document.getElementById("btn-group-delete-all");
  const groupInfoAv = document.getElementById("group-info-av");
  const btnEditGroupAv = document.getElementById("btn-edit-group-av");
  const btnRemoveGroupAv = document.getElementById("btn-remove-existing-group-av");

  if (nameEl) nameEl.textContent = currentConv.groupName || "Group";
  if (descEl) descEl.textContent = currentConv.groupDesc || "No description provided.";

  const creatorUid = currentConv.createdBy;
  const creatorCached = creatorUid ? await fetchUserCached(creatorUid) : null;
  const creatorName = creatorUid === currentUser.uid ? "you" : (creatorCached?.name || "admin");
  if (subEl) subEl.textContent = `Created by ${creatorName} • ${fmtDate(currentConv.lastAt)}`;

  const participants = currentConv.participants || [];
  const admins = currentConv.admins || [creatorUid];
  const amIAdmin = admins.includes(currentUser.uid) || creatorUid === currentUser.uid;

  if (groupInfoAv) {
    if (currentConv.groupPhotoURL) {
      groupInfoAv.innerHTML = `<img src="${esc(currentConv.groupPhotoURL)}"/>`;
    } else {
      groupInfoAv.innerHTML = `<span class="material-symbols-outlined">groups</span>`;
    }
  }

  if (btnEditGroupAv) {
    btnEditGroupAv.classList.toggle("hidden", !amIAdmin);
  }

  if (btnRemoveGroupAv) {
    btnRemoveGroupAv.classList.toggle("hidden", !amIAdmin || !currentConv.groupPhotoURL);
  }

  if (btnDeleteAll) {
    btnDeleteAll.classList.toggle("hidden", !amIAdmin);
  }

  if (countEl) countEl.textContent = `Members (${participants.length})`;
  if (addInp) addInp.value = "";
  if (addRes) addRes.innerHTML = "";
  if (listEl) listEl.innerHTML = `<div style="text-align:center;padding:12px;color:var(--text3);font-size:.82rem;">Loading members...</div>`;

  openModal("group-info-modal");

  const memberProfiles = await Promise.all(participants.map(async uid => {
    const u = await fetchUserCached(uid);
    return {
      uid,
      name: u?.name || "User",
      email: u?.email || "",
      photoURL: u?.photoURL || "",
      isAdmin: admins.includes(uid) || uid === creatorUid,
      isMe: uid === currentUser.uid
    };
  }));

  memberProfiles.sort((a, b) => {
    if (a.isMe) return -1;
    if (b.isMe) return 1;
    if (a.isAdmin && !b.isAdmin) return -1;
    if (!a.isAdmin && b.isAdmin) return 1;
    return a.name.localeCompare(b.name);
  });

  if (listEl) {
    listEl.innerHTML = "";
    memberProfiles.forEach(m => {
      const item = document.createElement("div");
      item.className = "group-member-item";
      item.innerHTML = `
        <div class="av" style="width:36px;height:36px;font-size:.82rem;">
          ${m.photoURL ? `<img src="${esc(m.photoURL)}"/>` : esc(initials(m.name))}
        </div>
        <div class="group-member-meta">
          <div class="group-member-name">
            ${esc(m.name)} ${m.isMe ? '<span style="color:var(--text3);font-size:.76rem;font-weight:500;">(You)</span>' : ''}
          </div>
          <div class="group-member-sub">
            ${m.isAdmin ? '<span class="admin-badge">Admin</span>' : '<span style="color:var(--text3);font-size:.76rem;">Member</span>'}
          </div>
        </div>
        ${(amIAdmin && !m.isMe) ? `
          <button class="member-remove-btn" title="Remove ${esc(m.name)}" onclick="removeMemberFromGroup('${m.uid}', '${esc(m.name)}')">
            <span class="material-symbols-outlined">person_remove</span>
          </button>
        ` : ''}
      `;
      listEl.appendChild(item);
    });
  }
};

let searchAddMemberTimer = null;
window.searchGroupAddMemberCandidate = (val) => {
  clearTimeout(searchAddMemberTimer);
  const res = document.getElementById("group-add-member-result");
  if (!val || val.length < 3) { res.innerHTML = ""; return; }
  searchAddMemberTimer = setTimeout(async () => {
    res.innerHTML = `<div style="color:var(--text3);font-size:.82rem;padding:6px 0;">Searching...</div>`;
    try {
      const q = query(collection(db, "users"), where("email", "==", val.trim().toLowerCase()), limit(1));
      const snap = await getDocs(q);
      if (snap.empty) {
        res.innerHTML = `<div class="uc-notfound">No user found with that email.</div>`;
        return;
      }
      const u = { id: snap.docs[0].id, ...snap.docs[0].data() };
      if ((currentConv?.participants || []).includes(u.id)) {
        res.innerHTML = `<div style="color:var(--text3);font-size:.82rem;padding:6px 0;">Already a member of this group</div>`;
        return;
      }
      res.innerHTML = `
        <div class="group-contact-pick-item" style="margin-top:6px;">
          <div class="av" style="width:32px;height:32px;font-size:.78rem;">
            ${u.photoURL ? `<img src="${esc(u.photoURL)}"/>` : esc(initials(u.name || "?"))}
          </div>
          <div style="flex:1;min-width:0;">
            <div style="font-weight:600;font-size:.86rem;color:var(--text);">${esc(u.name || "User")}</div>
            <div style="font-size:.76rem;color:var(--text3);">${esc(u.email || "")}</div>
          </div>
          <button type="button" class="btn-primary" style="padding:4px 10px;font-size:.78rem;" onclick="addMemberToExistingGroup('${u.id}', '${esc(u.name || "User")}')">Add to Group</button>
        </div>
      `;
    } catch (e) {
      res.innerHTML = `<div class="uc-notfound">Error searching user: ${esc(e.message)}</div>`;
    }
  }, 300);
};

window.addMemberToExistingGroup = async (uid, name) => {
  if (!currentConvId) return;
  try {
    await updateDoc(doc(db, "conversations", currentConvId), {
      participants: arrayUnion(uid),
      [`unread.${uid}`]: 0,
      [`hiddenUI.${uid}`]: false
    });

    await addDoc(collection(db, "conversations", currentConvId, "messages"), {
      type: "system",
      text: `${currentUser.displayName || "Admin"} added ${name}`,
      senderId: currentUser.uid,
      createdAt: serverTimestamp()
    });

    toast(`${name} added to group ✓`, "ok");
    const inp = document.getElementById("group-add-member-inp");
    const res = document.getElementById("group-add-member-result");
    if (inp) inp.value = "";
    if (res) res.innerHTML = "";

    openGroupInfoModal();
  } catch (err) {
    console.error("addMemberToExistingGroup error:", err);
    toast("Failed to add member: " + err.message, "err");
  }
};

window.removeMemberFromGroup = async (uid, name) => {
  if (!currentConvId) return;
  if (!confirm(`Remove ${name} from this group?`)) return;
  try {
    await updateDoc(doc(db, "conversations", currentConvId), {
      participants: arrayRemove(uid)
    });

    await addDoc(collection(db, "conversations", currentConvId, "messages"), {
      type: "system",
      text: `${currentUser.displayName || "Admin"} removed ${name}`,
      senderId: currentUser.uid,
      createdAt: serverTimestamp()
    });

    toast(`${name} removed from group`, "ok");
    openGroupInfoModal();
  } catch (err) {
    console.error("removeMemberFromGroup error:", err);
    toast("Failed to remove member: " + err.message, "err");
  }
};

window.leaveCurrentGroup = async () => {
  if (!currentConvId || !currentConv) return;
  const groupName = currentConv.groupName || "this group";
  if (!confirm(`Are you sure you want to leave "${groupName}"?`)) return;
  try {
    const convId = currentConvId;
    closeModal("group-info-modal");
    document.getElementById("chat-ctx-menu")?.classList.add("hidden");

    await updateDoc(doc(db, "conversations", convId), {
      participants: arrayRemove(currentUser.uid),
      [`hiddenUI.${currentUser.uid}`]: true
    });

    await addDoc(collection(db, "conversations", convId, "messages"), {
      type: "system",
      text: `${currentUser.displayName || "A member"} left the group`,
      senderId: currentUser.uid,
      createdAt: serverTimestamp()
    });

    closeChat();
    toast(`You left "${groupName}"`, "info");
  } catch (err) {
    console.error("leaveCurrentGroup error:", err);
    toast("Failed to leave group: " + err.message, "err");
  }
};

window.deleteCurrentGroup = async () => {
  if (!currentConvId || !currentConv) return;
  const isAdmin = (currentConv.admins || []).includes(currentUser.uid) || currentConv.createdBy === currentUser.uid;
  if (!isAdmin) {
    toast("Only a group admin can delete the group for everyone", "err");
    return;
  }
  if (!confirm(`Permanently delete group "${currentConv.groupName}" for all members? This action cannot be undone.`)) return;

  try {
    const convId = currentConvId;
    closeModal("group-info-modal");
    document.getElementById("chat-ctx-menu")?.classList.add("hidden");

    const nowTs = Timestamp.now();
    const updatePayload = {
      lastMsg: "Group deleted by admin"
    };
    (currentConv.participants || []).forEach(p => {
      updatePayload[`hiddenUI.${p}`] = true;
      updatePayload[`cleared.${p}`] = nowTs;
    });

    closeChat();
    await updateDoc(doc(db, "conversations", convId), updatePayload);
    toast("Group deleted for everyone ✓", "ok");
  } catch (err) {
    console.error("deleteCurrentGroup error:", err);
    toast("Failed to delete group: " + err.message, "err");
  }
};

// ═══════════════════════════════════════════════════════
// ── AVATAR CROPPING & COMPRESSION SYSTEM (CLOUDINARY) ──
// ═══════════════════════════════════════════════════════

window.handleGroupInfoAvSelect = (e) => {
  const file = e.target.files[0];
  if (!file) return;
  e.target.value = "";
  openCropModal(file, "existingGroup");
};

window.removeExistingGroupAv = async () => {
  if (!currentConvId || !currentConv) return;
  const isAdmin = (currentConv.admins || []).includes(currentUser.uid) || currentConv.createdBy === currentUser.uid;
  if (!isAdmin) {
    toast("Only admins can change the group icon.", "err");
    return;
  }
  if (!confirm("Remove group icon and revert to default?")) return;
  try {
    toast("Removing group icon...", "info");
    await updateDoc(doc(db, "conversations", currentConvId), {
      groupPhotoURL: ""
    });
    await addDoc(collection(db, "conversations", currentConvId, "messages"), {
      type: "system",
      text: `${currentUser.displayName || "Admin"} removed the group icon`,
      senderId: currentUser.uid,
      createdAt: serverTimestamp()
    });
    currentConv.groupPhotoURL = "";
    const groupInfoAv = document.getElementById("group-info-av");
    if (groupInfoAv) groupInfoAv.innerHTML = `<span class="material-symbols-outlined">groups</span>`;
    const btnRemove = document.getElementById("btn-remove-existing-group-av");
    if (btnRemove) btnRemove.classList.add("hidden");
    const peerAv = document.getElementById("peer-av");
    if (peerAv) {
      peerAv.className = "av group-av";
      peerAv.innerHTML = `<span class="material-symbols-outlined group-glyph">groups</span>`;
    }
    toast("Group icon removed ✓", "ok");
  } catch (err) {
    console.error("removeExistingGroupAv error:", err);
    toast("Failed: " + err.message, "err");
  }
};

const cropperState = {
  img: null,
  canvas: null,
  ctx: null,
  viewportSize: 280,
  cropRadius: 110, // 220px diameter circular cutout
  scale: 1,
  minScale: 1,
  maxScale: 4,
  posX: 0,
  posY: 0,
  rotation: 0,
  isDragging: false,
  dragStartX: 0,
  dragStartY: 0,
  targetMode: null // 'account' | 'newGroup' | 'existingGroup'
};

let cropperEventsAttached = false;

window.openCropModal = (file, mode) => {
  if (!file) return;
  if (!file.type.startsWith("image/")) {
    toast("Please select an image file (PNG, JPG, WebP)", "err");
    return;
  }
  cropperState.targetMode = mode;

  const reader = new FileReader();
  reader.onload = (e) => {
    const img = new Image();
    img.onload = () => {
      cropperState.img = img;
      initCropperCanvas();
      openModal("image-crop-modal");
    };
    img.onerror = () => {
      toast("Failed to load selected image", "err");
    };
    img.src = e.target.result;
  };
  reader.readAsDataURL(file);
};

window.closeCropModal = () => {
  closeModal("image-crop-modal");
  cropperState.img = null;
  cropperState.isDragging = false;
};

function initCropperCanvas() {
  const canvas = document.getElementById("crop-canvas");
  if (!canvas) return;
  cropperState.canvas = canvas;
  cropperState.ctx = canvas.getContext("2d");

  const vp = cropperState.viewportSize;
  canvas.width = vp;
  canvas.height = vp;

  const img = cropperState.img;
  cropperState.rotation = 0;

  const cropDiameter = cropperState.cropRadius * 2;
  const scaleX = cropDiameter / img.naturalWidth;
  const scaleY = cropDiameter / img.naturalHeight;
  const baseScale = Math.max(scaleX, scaleY);

  cropperState.minScale = baseScale;
  cropperState.maxScale = baseScale * 4;
  cropperState.scale = baseScale;

  cropperState.posX = vp / 2;
  cropperState.posY = vp / 2;

  const zoomSlider = document.getElementById("crop-zoom-slider");
  if (zoomSlider) {
    zoomSlider.min = cropperState.minScale;
    zoomSlider.max = cropperState.maxScale;
    zoomSlider.step = (cropperState.maxScale - cropperState.minScale) / 100;
    zoomSlider.value = cropperState.scale;
  }

  setupCropperEvents();
  drawCropper();
}

function setupCropperEvents() {
  const canvas = cropperState.canvas;
  if (!canvas || cropperEventsAttached) return;
  cropperEventsAttached = true;

  const getPos = (e) => {
    const rect = canvas.getBoundingClientRect();
    const clientX = e.touches ? e.touches[0].clientX : e.clientX;
    const clientY = e.touches ? e.touches[0].clientY : e.clientY;
    return {
      x: (clientX - rect.left) * (canvas.width / rect.width),
      y: (clientY - rect.top) * (canvas.height / rect.height)
    };
  };

  const startDrag = (e) => {
    e.preventDefault();
    cropperState.isDragging = true;
    const p = getPos(e);
    cropperState.dragStartX = p.x - cropperState.posX;
    cropperState.dragStartY = p.y - cropperState.posY;
  };

  const moveDrag = (e) => {
    if (!cropperState.isDragging) return;
    e.preventDefault();
    const p = getPos(e);
    cropperState.posX = p.x - cropperState.dragStartX;
    cropperState.posY = p.y - cropperState.dragStartY;
    drawCropper();
  };

  const stopDrag = () => {
    cropperState.isDragging = false;
  };

  canvas.addEventListener("mousedown", startDrag);
  window.addEventListener("mousemove", moveDrag);
  window.addEventListener("mouseup", stopDrag);

  canvas.addEventListener("touchstart", startDrag, { passive: false });
  window.addEventListener("touchmove", moveDrag, { passive: false });
  window.addEventListener("touchend", stopDrag);

  // Wheel zoom
  canvas.addEventListener("wheel", (e) => {
    e.preventDefault();
    const delta = e.deltaY < 0 ? 0.08 : -0.08;
    const newScale = Math.min(cropperState.maxScale, Math.max(cropperState.minScale, cropperState.scale + delta * cropperState.minScale));
    cropperState.scale = newScale;
    const zoomSlider = document.getElementById("crop-zoom-slider");
    if (zoomSlider) zoomSlider.value = newScale;
    drawCropper();
  }, { passive: false });
}

function drawCropper() {
  const { canvas, ctx, img, viewportSize, cropRadius, posX, posY, scale, rotation } = cropperState;
  if (!canvas || !ctx || !img) return;

  ctx.clearRect(0, 0, viewportSize, viewportSize);

  // 1. Draw image with scale, position, rotation
  ctx.save();
  ctx.translate(posX, posY);
  ctx.rotate((rotation * Math.PI) / 180);
  ctx.scale(scale, scale);
  ctx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);
  ctx.restore();

  // 2. Draw dark vignette mask with circular cutout
  const cx = viewportSize / 2;
  const cy = viewportSize / 2;
  const r = cropRadius;

  ctx.save();
  ctx.fillStyle = "rgba(7, 10, 19, 0.78)";
  ctx.beginPath();
  ctx.rect(0, 0, viewportSize, viewportSize);
  ctx.arc(cx, cy, r, 0, Math.PI * 2, true);
  ctx.fill();

  // 3. Draw circular border guide
  ctx.lineWidth = 2.5;
  ctx.strokeStyle = "#6366f1"; // Primary indigo accent
  ctx.beginPath();
  ctx.arc(cx, cy, r, 0, Math.PI * 2);
  ctx.stroke();

  // 4. Subtle grid lines inside circle
  ctx.lineWidth = 1;
  ctx.strokeStyle = "rgba(255, 255, 255, 0.18)";
  ctx.beginPath();
  ctx.moveTo(cx - r * 0.94, cy - r / 3); ctx.lineTo(cx + r * 0.94, cy - r / 3);
  ctx.moveTo(cx - r * 0.94, cy + r / 3); ctx.lineTo(cx + r * 0.94, cy + r / 3);
  ctx.moveTo(cx - r / 3, cy - r * 0.94); ctx.lineTo(cx - r / 3, cy + r * 0.94);
  ctx.moveTo(cx + r / 3, cy - r * 0.94); ctx.lineTo(cx + r / 3, cy + r * 0.94);
  ctx.stroke();

  ctx.restore();
}

window.handleCropZoom = (val) => {
  cropperState.scale = parseFloat(val);
  drawCropper();
};

window.handleCropRotate = () => {
  cropperState.rotation = (cropperState.rotation + 90) % 360;
  drawCropper();
};

window.handleCropReset = () => {
  cropperState.rotation = 0;
  cropperState.scale = cropperState.minScale;
  cropperState.posX = cropperState.viewportSize / 2;
  cropperState.posY = cropperState.viewportSize / 2;
  const zoomSlider = document.getElementById("crop-zoom-slider");
  if (zoomSlider) zoomSlider.value = cropperState.minScale;
  drawCropper();
};

window.applyAndUploadCrop = async () => {
  const btn = document.getElementById("btn-save-cropped-image");
  const prevHtml = btn ? btn.innerHTML : "";
  if (btn) {
    btn.disabled = true;
    btn.innerHTML = `<div class="spin" style="width:16px;height:16px;border-width:2px;display:inline-block;margin-right:6px;"></div>Saving...`;
  }

  try {
    const { img, viewportSize, cropRadius, posX, posY, scale, rotation, targetMode } = cropperState;
    if (!img) return;

    // Render cropped 1:1 square onto offscreen canvas (512x512)
    const exportDim = 512;
    const exportCanvas = document.createElement("canvas");
    exportCanvas.width = exportDim;
    exportCanvas.height = exportDim;
    const exportCtx = exportCanvas.getContext("2d");
    exportCtx.imageSmoothingEnabled = true;
    exportCtx.imageSmoothingQuality = "high";

    const cropDiameter = cropRadius * 2;
    const exportRatio = exportDim / cropDiameter;
    const cx = viewportSize / 2;
    const cy = viewportSize / 2;

    exportCtx.translate(exportDim / 2, exportDim / 2);
    exportCtx.scale(exportRatio, exportRatio);
    exportCtx.translate(posX - cx, posY - cy);
    exportCtx.rotate((rotation * Math.PI) / 180);
    exportCtx.scale(scale, scale);
    exportCtx.drawImage(img, -img.naturalWidth / 2, -img.naturalHeight / 2);

    // Convert to compressed WebP blob (quality: 0.85) - drops size to ~30KB
    const blob = await new Promise((resolve) => {
      exportCanvas.toBlob((b) => {
        if (b) resolve(b);
        else exportCanvas.toBlob(resolve, "image/jpeg", 0.85);
      }, "image/webp", 0.85);
    });

    if (!blob) throw new Error("Canvas crop export failed");

    // Upload compressed blob to Cloudinary
    toast("Uploading avatar...", "info");
    const secureUrl = await uploadAvatarBlobToCloudinary(blob);

    if (targetMode === "account") {
      // 1. Update Firestore
      await updateDoc(doc(db, "users", currentUser.uid), { photoURL: secureUrl });
      // 2. Update memory cache
      const existingCache = usersCache.get(currentUser.uid) || {};
      usersCache.set(currentUser.uid, { ...existingCache, photoURL: secureUrl });
      // 3. Update Auth profile
      await updateProfile(currentUser, { photoURL: secureUrl });
      // 4. Update UI
      const pfAv = document.getElementById("pf-av");
      if (pfAv) pfAv.innerHTML = `<img src="${esc(secureUrl)}"/>`;
      avatarEl(document.getElementById("my-av"), "", secureUrl);
      const railAv = document.getElementById("rail-my-av");
      if (railAv) avatarEl(railAv, "", secureUrl);
      const sbAv = document.getElementById("settings-sb-av");
      if (sbAv) avatarEl(sbAv, "", secureUrl);

      const removeBtn = document.getElementById("btn-remove-pf-av");
      if (removeBtn) removeBtn.classList.remove("hidden");

      toast("Profile photo updated successfully! ✓", "ok");
    } else if (targetMode === "newGroup") {
      newGroupPhotoURL = secureUrl;
      const avPrev = document.getElementById("new-group-av-preview");
      if (avPrev) avPrev.innerHTML = `<img src="${esc(secureUrl)}"/>`;
      const removeLink = document.getElementById("btn-remove-new-group-av");
      if (removeLink) removeLink.classList.remove("hidden");
      toast("Group icon ready! ✓", "ok");
    } else if (targetMode === "existingGroup") {
      if (!currentConvId) return;
      await updateDoc(doc(db, "conversations", currentConvId), {
        groupPhotoURL: secureUrl
      });
      await addDoc(collection(db, "conversations", currentConvId, "messages"), {
        type: "system",
        text: `${currentUser.displayName || "Admin"} changed the group icon`,
        senderId: currentUser.uid,
        createdAt: serverTimestamp()
      });
      if (currentConv) currentConv.groupPhotoURL = secureUrl;
      const groupInfoAv = document.getElementById("group-info-av");
      if (groupInfoAv) groupInfoAv.innerHTML = `<img src="${esc(secureUrl)}"/>`;
      const peerAv = document.getElementById("peer-av");
      if (peerAv) {
        peerAv.className = "av";
        peerAv.innerHTML = `<img src="${esc(secureUrl)}"/>`;
      }
      const removeLink = document.getElementById("btn-remove-existing-group-av");
      if (removeLink) removeLink.classList.remove("hidden");
      toast("Group icon updated! ✓", "ok");
    }

    closeCropModal();
  } catch (err) {
    console.error("Avatar Crop & Upload Error:", err);
    toast("Failed: " + err.message, "err");
  } finally {
    if (btn) {
      btn.disabled = false;
      btn.innerHTML = prevHtml;
    }
  }
};

async function uploadAvatarBlobToCloudinary(blob) {
  const fd = new FormData();
  fd.append("file", blob, "avatar.webp");
  fd.append("upload_preset", "chatwave-ultra-profile");

  let res = await fetch("https://api.cloudinary.com/v1_1/dogwrel9i/image/upload", {
    method: "POST",
    body: fd
  });

  if (!res.ok) {
    // Fallback to secondary preset if first fails
    const fdFallback = new FormData();
    fdFallback.append("file", blob, "avatar.webp");
    fdFallback.append("upload_preset", "x7a9bc");
    res = await fetch("https://api.cloudinary.com/v1_1/dogwrel9i/image/upload", {
      method: "POST",
      body: fdFallback
    });
  }

  if (!res.ok) {
    throw new Error(`Cloudinary upload failed (${res.status})`);
  }

  const json = await res.json();
  return json.secure_url;
}

// ═══════════════════════════════════════════════════════
// ── OBSIDIAN WAVE LIGHTBOX CONTROLLER ──
// ═══════════════════════════════════════════════════════
let lightboxZoom = 1;

window.openLightbox = (url, senderName, timeStr) => {
  const modal = document.getElementById("image-lightbox-modal");
  const img = document.getElementById("lightbox-img");
  const senderEl = document.getElementById("lightbox-sender");
  const timeEl = document.getElementById("lightbox-time");
  const dlBtn = document.getElementById("lightbox-download-btn");
  const extBtn = document.getElementById("lightbox-external-btn");

  if (!modal || !img) return;

  lightboxZoom = 1;
  img.style.transform = `scale(1)`;
  img.src = url;

  if (senderEl) senderEl.textContent = senderName || "ChatWave User";
  if (timeEl) timeEl.textContent = timeStr || "";
  if (dlBtn) dlBtn.href = url;
  if (extBtn) extBtn.href = url;

  const zoomVal = document.getElementById("lightbox-zoom-val");
  if (zoomVal) zoomVal.textContent = "100%";

  modal.classList.remove("hidden");
};

window.closeLightbox = () => {
  const modal = document.getElementById("image-lightbox-modal");
  if (modal) modal.classList.add("hidden");
  const img = document.getElementById("lightbox-img");
  if (img) img.src = "";
};

window.zoomLightbox = (delta) => {
  const img = document.getElementById("lightbox-img");
  if (!img) return;
  lightboxZoom = Math.min(3.5, Math.max(0.5, lightboxZoom + delta));
  img.style.transform = `scale(${lightboxZoom})`;
  const zoomVal = document.getElementById("lightbox-zoom-val");
  if (zoomVal) zoomVal.textContent = `${Math.round(lightboxZoom * 100)}%`;
};

window.resetLightboxZoom = () => {
  const img = document.getElementById("lightbox-img");
  if (!img) return;
  lightboxZoom = 1;
  img.style.transform = `scale(1)`;
  const zoomVal = document.getElementById("lightbox-zoom-val");
  if (zoomVal) zoomVal.textContent = "100%";
};

// Global escape key handler for lightbox
document.addEventListener("keydown", (e) => {
  if (e.key === "Escape") {
    const lb = document.getElementById("image-lightbox-modal");
    if (lb && !lb.classList.contains("hidden")) {
      closeLightbox();
    }
  }
});
