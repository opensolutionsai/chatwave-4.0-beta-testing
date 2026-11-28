# Issue & Architecture Log #023: E2EE Vault Lock Gate, Zero-Knowledge Recovery Key, Verified Key Reset & Per-Conversation Key Cache

**Document Name**: `4cf63d4-2026-11-28-15-27-e2ee-vault-lock-recovery-key-and-key-continuity-fix.md`  
**Date**: November 28, 2026  
**Time**: 15:27 IST (3:27 PM)  
**Author / Engineers**: ChatWave Engineering Team & Antigravity AI  
**Scope**: End-to-End Encryption Vault (`users/{uid}/private/vault`), Full-Screen Lock Gate, Crockford Base32 Recovery Key, Identity-Verified Key Reset, Per-Conversation Key-ID Cache, Zero-Knowledge `lastMsg` Previews, and Firestore Security Rules (`firestore.rules`)  
**Git Commit Name**: `"fix(e2ee): enforce zero-knowledge vault lock, recovery key, verified reset, and per-conv key cache"`  
**Git Commit Hash**: `4cf63d4`  
**Branch**: `v4-hybrid-dev`

---

## 1. Overview & Problem Statement

### 1.1 The Issue in Full Detail (In Plain English)
During live testing on a new login session where the user could not recall their 6-digit E2EE PIN:
1. **Broken Lock Gate & Accidental Auto-Login**: Entering wrong PINs repeatedly followed by a blank submit (`""`) or clicking Cancel caused `loadMyPrivateKey()` to return `null`, and `onAuthStateChanged()` proceeded straight into `#app-screen` with `myPrivateKey === null`.
2. **Raw Ciphertext Exposure & Silent Plaintext Downgrade**: With `myPrivateKey === null`, `currentSharedKey` resolved to `null`, so `listenMessages()` skipped decryption and rendered raw Base64 ciphertext directly inside message bubbles, while `sendMsg()` silently fell back to unencrypted (`encrypted: false`) sends. Meanwhile, `sendMsg()` also wrote plaintext `lastMessage` into `conversations/{convId}`.
3. **Silent Keypair Overwrite Risk**: Empty `encryptedPrivKey: ""` or stale `persistentLocalCache()` / `doGoogle()` race conditions caused `loadMyPrivateKey()` to treat existing accounts as brand-new and overwrite `users/{uid}.publicKey`.
4. **Zero PIN Recovery Options**: Users who forgot their 6-digit PIN had no Recovery Key backup, no Recovery Key rotation, and no identity-verified key reset flow.
5. **Single Global Key State & Chat Metadata Clobbering**: A single global `currentSharedKey` could not handle mixed-key history across key rotations or async voice playback across chat switches, `openChat()`'s live peer listener never refreshed keys when a peer rotated `publicKey`, `users/{uid}.encryptedPrivKey` was readable by any authenticated user, `doRegister()` did not lowercase `email`, and `startChat()` wiped `lastMsg: ""` and `unread: {}` on existing conversations.

---

## 2. Technical Solution & Architecture

```
                         [ Firebase Auth Sign-In ]
                                     |
                     checkPendingGoogleResetRedirect()
                                     |
           +-------------------------+-------------------------+
           | Local privKey_<uid> matches server publicKeyId?    |
           v Yes                                               v No
  [ Silent Vault Boot ]                               [ Confirmed Server Read ]
  - Copy legacy v1 blob                                  (getDocFromServer)
    -> users/{uid}/private/vault                               |
  - deleteField() on users/{uid}            +------------------+------------------+
  - Enter #app-screen                       | Server confirmed no publicKey?      |
                                            v Yes                               v No
                                  [ Lock Screen: Setup ]              [ Lock Screen: Locked ]
                                  - Require 6-digit PIN               - PIN (5 tries -> 15s cooldown)
                                  - Optional Recovery Key             - Conditional Recovery Key (if set)
                                    (or Skip -> Settings)             - Verified Key Reset (Password /
                                                                        Google Popup + Redirect fallback)
                                                                      - Full Log Out (wipes local keys)
```

### 2.1 Zero-Knowledge Vault (`users/{uid}/private/vault`) & Crypto Envelope (`v: 2`)
- **Owner-Only Private Vault**: Moved wrapped key backups out of `users/{uid}` into `users/{uid}/private/vault`. On startup when `privKey_<uid>` is already in `localStorage`, `migrateLegacyEncryptedPrivKeyToVault()` silently copies legacy `encryptedPrivKey` as `v: 1` and deletes `users/{uid}.encryptedPrivKey` via `deleteField()` without prompting for a PIN; the next PIN entry upgrades `v: 1` -> `v: 2`.
- **v2 Wrapping Format**: Every wrapped secret (`encryptedPrivKey` and `recoveryEncryptedPrivKey`) uses a random **16-byte salt**, random **12-byte IV**, and stores `{ v: 2, alg: "AES-GCM", kdf: "PBKDF2-SHA256", iterations: 210000, salt, iv, ct }` while preserving legacy `v: 1` decryption (`uid + "chatwave_secure_salt"`, `100000` iterations).
- **Crockford Base32 Recovery Key**: 128-bit random recovery key formatted as `CW-XXXXX-XXXXX-XXXXX-XXXXX-XXXXXX` (`0123456789ABCDEFGHJKMNPQRSTVWXYZ`), normalized on unlock (`trim`, uppercase, strip `CW-`/spaces/hyphens, `I/L -> 1`, `O -> 0`), with 1-click Copy and `.txt` download.
- **Rotatable Recovery Key in Settings**: Users can skip the Recovery Key after initial PIN creation and generate or rotate it later in **Settings → Privacy & Security** (PIN-verified), overwriting `vault.recoveryEncryptedPrivKey` so any previous Recovery Key immediately stops unlocking the cloud vault without losing past chats.

### 2.2 Full-Screen Lock Gate & Identity-Verified Key Reset
- **Strict Gate**: Blocks `#app-screen` whenever `userDbData.publicKey` exists and `myPrivateKey === null`, or when offline without local keys (via confirmed `getDocFromServer()` guard preventing accidental keygen overwrite).
- **Hardened PIN Controls**: Rejects empty/short PINs inline, disables inputs/buttons during PBKDF2, enforces 6 digits on creation/reset (allowing 4+ on unlock for backward compatibility), tracks wrong attempts with a 15-second cooldown after 5 failures, and hides the Recovery Key unlock form when `vault.recoveryEncryptedPrivKey` is absent.
- **Verified Key Reset**:
  - Email/Password accounts require `reauthenticateWithCredential(EmailAuthProvider.credential(...))` (plus password reset email shortcut).
  - Google accounts use `reauthenticateWithPopup` with graceful `auth/popup-blocked` fallback to `reauthenticateWithRedirect` + `sessionStorage` flag `cw_pending_key_reset` resumed via `getRedirectResult(auth)` on reload.
  - Archives the previous public key into `users/{uid}.publicKeyHistory[oldKeyId]`, updates `publicKey` + `publicKeyId`, preserves the same 1:1 conversations, and clears local private keys (`privKey_<uid>`, `privKeysHistory_<uid>`) and caches on `doLogout()`.

### 2.3 Per-Conversation Key-ID Cache, Zero-Knowledge `lastMsg`, & Send Guards
- **Per-Conversation Cache**: Replaced global `currentSharedKey` with `convSharedKeysCache` (`Map<convId, Map<"${myKeyId}:${peerKeyId}", CryptoKey>>`) and `myPrivateKeysById`.
- **Key-ID Tagging & Legacy Fallback**: Outgoing E2EE messages tag `senderKeyId` and `recipientKeyId`. `getCandidateDecryptKeys()` tries the exact key pair first, then active keys, then falls back across `peerData.publicKeyHistory` for pre-update/rotated messages. `buildVoiceMsgEl()` captures local `{ convId, peerData }` context per player.
- **Zero-Knowledge `lastMsg` Previews**: 1:1 E2EE `sendMsg()` encrypts `lastMsg` via `encryptFieldWithIv()` (`lastMsgEncrypted`, `lastMsgIv`, `lastMsgSenderKeyId`, `lastMsgRecipientKeyId`, `lastMsgSenderId`), deletes legacy plaintext `lastMessage` via `deleteField()`, and decrypts previews in `listenConversations()`.
- **Plaintext-Send Guard & Locked UI**: Blocks 1:1 E2EE sends when `peerData.publicKey` exists and `myPrivateKey === null` (never blocking group chats or legacy non-E2EE peers), replaces undecryptable ciphertexts with `"🔒 Encrypted with a previous key — unable to decrypt on this device"`, renders a subtle `"Encryption keys updated"` pill on sender key transitions, lowercases `email` in `doRegister()`/`onAuthStateChanged()`, removes `doGoogle()`'s unmerged `setDoc()` race, and updates `startChat()` to preserve existing `lastMsg` and `unread` state.

### 2.4 Firestore Security Rules (`firestore.rules` via `firestore-rules-author`)
- Added owner-only `users/{uid}/private/vault` rules (`isValidPrivateVault`) and audited `users/{uid}`, `conversations/{convId}`, `conversations/{convId}/messages/{msgId}`, and `calls/{callId}` field allowlists and validators for all new vault, key-history, and encrypted-preview fields.
- Deployed live to `fir-chatwave-4-supa`.

---

## 3. Verification & Testing

| Verification Step | Target / Command | Status |
| :--- | :--- | :--- |
| **Syntax Checks** | `node --check webrtc.js; node --check app.js` | **PASS** (Exit 0) |
| **WebCrypto Self-Test** | `crypto_selftest.mjs` (`v2` PIN + Crockford `I/L/O` normalization, rotation invalidation, `v1` compat, ECDH key history) | **PASS** (`CRYPTO_SELFTEST_PASS`) |
| **Firestore Rules Compile & Deploy** | `firebase deploy --only firestore:rules --dry-run` & `firebase deploy --only firestore:rules` (`fir-chatwave-4-supa`) | **PASS** (`Deploy complete!`) |

---

## 4. Summary & Status
- **Files Modified**: `app.js`, `index.html`, `style.css`, `firestore.rules`
- **Commit**: `4cf63d4` on `v4-hybrid-dev` (local only, not pushed)
- **Live Rules**: Deployed to `fir-chatwave-4-supa`
