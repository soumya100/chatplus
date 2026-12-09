# ChatPlus end-to-end encryption — architecture and release gates

Status: proposed architecture; no E2EE is active. This document does not claim that existing messages, groups, attachments, or AI conversations are end-to-end encrypted.

## Scope and threat model

Protect message contents against disclosure from Redis/backup access, Pusher delivery, blob storage, server logs, administrators and a delivery service that lacks endpoint keys. Preserve authenticated membership and authorization. The server still observes account identifiers, device routing, membership, timing, approximate message sizes and delivery metadata. E2EE cannot protect against a compromised endpoint, malicious recipient, screenshot, or malicious JavaScript served to the browser. Strengthen CSP, dependency integrity and deployment access accordingly. Login MFA/passkeys authenticate accounts; they are not chat encryption keys.

## Existing data paths (staging base 0bb91efbf2fe01bb44f6694f208956fa7491a631)

- `src/app/api/message/send/route.ts`: accepts text/media/replyTo, persists JSON and an outbox in Redis, broadcasts message through Pusher and sends user-channel notifications. Fingerprints currently incorporate plaintext.
- `src/lib/validations/message.ts`: message contract includes text, media URL, names, replies and feature content.
- `src/app/api/message/history/route.ts`: returns plaintext records and retries stored outbox events.
- `src/app/api/message/search/route.ts`: performs plaintext server-side search.
- `src/app/api/message/edit/route.ts` and `src/components/Chat/Messages.tsx`: edits, rendering, reply previews, forwarded content and history must be updated.
- `src/components/Chat/ChatInput.tsx`: uploads attachments and sends direct and group content, including voice/video paths.
- `src/components/Chat/index.tsx` and `src/lib/offline-message-queue.ts`: queue plaintext payloads and replay them from IndexedDB.
- `src/components/dashboardLayout/ChatList.tsx` and dashboard page: recent messages and browser notifications expose plaintext.
- `src/lib/community-attachment.ts`: AES-GCM using a server-held environment key, which is encryption at rest, not E2EE.
- Group/community features, pinned messages, reports, media cleanup, cross-device sync and administrator access also require review.

## Protocol selection gate

Do not build a proprietary ECDH/AES protocol, reuse login secrets, use a single global chat key or store private keys in Redis. Evaluate a maintained, reviewed browser-compatible protocol implementation.

Preferred spike: Matrix Rust crypto WASM (OlmMachine) using the official browser bindings, or the full matrix-js-sdk with a dedicated Matrix homeserver if that architecture is approved. The low-level state machine is not a drop-in encrypt/decrypt function: integrate its key query/upload/claim, to-device delivery, sync, cross-signing, verification, device revocation and persistence contracts. Compare security guarantees and group-session rotation with MLS (RFC 9420/RFC 9750); MLS needs an authentication service and delivery integration, not only a crypto library. Do not assume a native Node Signal addon works in a browser. Choose and pin a library only after a browser compatibility, license, maintenance, security advisory and threat-model review. Do not add a new external service without approval.

References:
- https://github.com/matrix-org/matrix-sdk-crypto-wasm
- https://matrix-org.github.io/matrix-js-sdk/
- https://www.rfc-editor.org/rfc/rfc9420.html
- https://www.rfc-editor.org/rfc/rfc9750.html
- https://github.com/signalapp/libsignal

## Rollout milestones

### 1. Browser protocol spike (blocking)
Use a disposable test environment; test two distinct browser devices, asynchronous first contact, authenticated device discovery, duplicate and out-of-order delivery, restart and key persistence. Select the protocol and exact dependency versions after demonstrating Chromium/Firefox/WebKit plus Android support. No production enablement.

### 2. Device trust and account lifecycle
Each device creates protocol-owned private keys locally and publishes only public device material and protocol-specific prekeys/key packages. Bind public material to authenticated accounts and explicit device authorization; require recent authentication to register/revoke devices. Use protocol-native identity verification and cross-signing or comparable authenticated fingerprints/QR checks. Treat unexpected identity changes as actionable, not silent trust. Keep private state in a dedicated account/device-scoped browser store; prevent cross-account access and concurrent-tab corruption. Explain lost-device/recovery behavior. A recovery backup, if supported, is encrypted on the client with a user-controlled recovery secret; the server cannot reset or recover that secret. Do not conflate TOTP or passkey secrets with E2EE keys.

### 3. Direct-message ciphertext transport
Introduce a versioned, strictly validated encrypted envelope distinct from legacy records. Protocol-specific bytes and metadata must come from the chosen library. Server checks session, sender/device binding, current chat membership, replay/idempotency, limits and membership state, but never decrypts. Make encrypted mode a durable conversation policy; enforce it atomically on writes, including edits, forwards, queued retries and older clients. Do not fall back to plaintext when encryption fails or a device is missing. Pusher carries encrypted data or opaque notification IDs only; account for provider event size limits, retry outbox and history synchronization. Idempotency fingerprints operate on ciphertext envelope and routing fields; retries reuse committed ciphertext and protocol state rather than re-encrypting ambiguously. Authenticate context with protocol mechanisms, including conversation, sender, message and relevant version/epoch metadata. Fail closed on tampering, replay, unsupported versions and revoked devices.

### 4. Client UI and content features
Decrypt only in authorized browser clients after receiving ciphertext. Show a lock and accurate protection status only when the negotiated protocol and durable policy are active. Distinguish unverified device, missing key, changed identity, offline, decrypt failure, unsupported client and legacy content. Provide local search of decrypted messages; never send search terms or decrypted content to server search. Redact previews from server-generated notifications; no plaintext in outbox, telemetry, local unencrypted caches or service workers. Encrypt reply text and edits, use explicit user-controlled forwarding and preserve delete/expiry semantics without promising deletion of recipients' copies. Offline queues store already-encrypted payloads; do not queue plaintext when keys are unavailable. Use existing authentication/ACLs for metadata.

### 5. Media and multiple devices
Encrypt media locally before upload with protocol-appropriate authenticated encryption, unique file keys, integrity verification and encrypted filename/type/size metadata where feasible. Deliver file keys through the encrypted message only. Store ciphertext in authorized blob paths; no plaintext thumbnails/transcoding/virus scanning by the server. Add size limits and safe client MIME handling. Use device-specific delivery and verified device linking; explicitly define whether and how old history is transferred. Revocation prevents new content access, not access to plaintext previously obtained. Test browser storage clearing, logout/account switching, backup and recovery.

### 6. Group and community rollout
Use protocol-native group key management; rotate sessions/epochs on membership and device changes, including removals and admin changes. Removed members must not decrypt new messages; new members must not automatically receive prior keys. Define policy for polls, events, announcements, pinned messages, community broadcast, media, server-side moderation, and membership visibility before enabling them. Public/legacy communities may remain explicitly unencrypted. Do not enable encrypted mode for unsupported content types by silently sending plaintext.

### 7. Migration and production gate
Start with opt-in new direct conversations in isolated staging, then validated incremental rollout. Existing server-readable history remains labeled legacy; do not imply retroactive confidentiality. Preserve old records without sharing or rewriting plaintext into encrypted history automatically. Downgrades cannot silently permit new plaintext sends in encrypted conversations: rollback may pause encrypted sends and retain read/decrypt support. No production feature flag may enable until security review and tests pass. Do not represent server-side attachment encryption or TLS as E2EE. AI assistant remains separate: prompts and attachments sent to NVIDIA or other providers are not E2EE to chat recipients; no automatic forwarding of decrypted private messages to AI.

## Required test evidence before launch

| Gate | Evidence |
| --- | --- |
| Cryptography | Official protocol vectors, tamper rejection, wrong key/room/device, replay, out-of-order, simultaneous sends, restarts; verify actual protocol library behavior. |
| Server confidentiality | Two independent browser sessions use unique sentinel plaintext. Inspect request bodies, Redis records, outbox, Pusher payloads, history responses, logs and notifications; sentinel absent, ciphertext decrypts only for authorized devices. |
| Device lifecycle | Key replacement warning, verified device enrollment, unauthorized registration denied, revoked device cannot read future messages, new account cannot access previous account store, recovery tested. |
| Authorization and downgrade | Nonmembers rejected, stale membership/epoch rejected, plaintext writes/edit/retry rejected in encrypted mode, unsupported versions fail closed, idempotent delivery. |
| Media | Ciphertext upload, encrypted metadata, integrity verification, wrong key fails, object access and expiry enforced. |
| Features | Local search, edit, replies, forward, delete, pin, offline retry, unread count, safe notification previews. |
| Group | Add/remove/rotate, no future access for removed members, documented history policy, concurrent membership changes. |
| Browser | Independent desktop Chrome/Firefox/WebKit, Android Chrome, mobile Safari, multitab, reload, offline/reconnect, keyboard and accessibility. |
| CI/security | Node 22/24, typecheck, lint, build, real Redis tests, CodeQL, dependency audit, VAPT, external cryptographic review. |

A green general CI run alone does not satisfy these gates. No E2EE claim is permitted until the relevant feature-specific evidence exists.

## Phase 2 experiment

The isolated browser interoperability fixture is under `experiments/e2ee/`. Candidate versions are Matrix Rust WASM 19.1.0 and Playwright 1.65.1. It intentionally does not wire into production, and uses permissive synthetic device trust only for protocol testing. Results must be verified from the E2EE protocol spike CI workflow; pending execution does not satisfy the release gate. Production library selection, device verification and authenticated transport remain blocking.

## Phase 3 — gated device registry

Phase 2 workflow [48285129748](https://github.com/soumya100/chatplus/actions/runs/48285129748) passed Chromium, Firefox, WebKit and Android emulation. The next commit adds an authenticated, default-disabled own-account registry at `/api/e2ee/devices`. Registration uses a 120-second challenge signed by the device's Ed25519 key (Matrix machine.sign statement); the proof binds account, origin, session version and both advertised public keys. It does not establish possession of the Curve25519 key independently or peer trust. Redis atomically consumes successful challenges, enforces account session version and limits (10 active / 64 lifetime records), prevents identity reuse and retains revoked records. No private key fields accepted. Registry mutations require recent full authentication and exact canonical origin. No peer directory, browser enrollment UI, cross-signing, prekey exchange, verified devices or encrypted delivery are enabled. Revocation is only a registry operation until encrypted transport enforces it. Keep `E2EE_DEVICE_REGISTRY_ENABLED=false` outside an explicitly isolated test deployment. CI and API/real Redis evidence required; no production feature activation.

### Phase 3 continuation

Real Redis registry concurrency/revocation tests passed in run 48286000968. The application route inventory now accounts for the new endpoint. The isolated browser fixture is extended to validate Matrix-generated signatures against the actual server registration policy, plus simulated independently obtained identity comparison. The experimental Security & Login device-management section lists own registrations and supports explicit revocation, without claiming trusted peers or active messaging encryption. Browser enrollment against the live API, human QR/SAS verification, cross-signing, device trust persistence and transport enforcement remain blocking. No runtime WASM dependency or production activation in this commit.

### Browser enrollment implementation (experimental)

The extended isolated browser workflow 48286748065 passed actual SDK challenge-signature validation and independent identity-comparison tests on all four profiles. The application now pins Matrix WASM 19.1.0 with upstream Matrix JS SDK lockfile integrity. The experimental settings UI explicitly registers the current browser, creates an account/origin-scoped SDK store with random local store secret, serializes enrollment with Web Locks, validates exact server challenge fields before signing, and refuses revoked or mismatched local identities. Public identity QR is informational only; it does not mark a peer trusted. Browser profile storage can be lost or compromised; the local store secret is stored in IndexedDB, not hardware-backed or a separate recovery credential. Runtime integration and bundling must pass CI and a real authenticated staging test; no production activation. Peer verification (SAS/QR ceremony), trusted device persistence, key distribution, rotation and actual ciphertext delivery remain blocking. The dependency lock entry was derived from upstream matrix-js-sdk's pinned 19.1.0 integrity; frozen install validates it.

### Same-account manual identity comparison

Commit a46c95e passed application CI 48288135472 (all nine validation jobs) and E2EE interop 48288135466. The next milestone implements explicit manual comparison of another same-account device's public identity code through an independently trusted channel. Codes bind account/origin scope, device ID and both public keys. Pins are local to the comparing browser and account, persisted separately from SDK key material, rechecked against the current directory when refreshed, and never automatically replaced after a key change. Revoked identities cannot be compared. The UI requires confirmation of independent acquisition and explicit removal of existing comparisons. This is a manual comparison only, not a Matrix SAS/QR verification ceremony, cross-signing, peer trust or authorization to distribute session keys. No server-side trust flag or encrypted chat changes. Browser enrollment/comparison against an authenticated staging deployment still requires verification; production registry remains disabled.

### Initial signed public-key publication

The gated `/api/e2ee/keys` POST endpoint accepts only bounded initial Matrix SDK signed public device/one-time/fallback key bundles. It verifies the account/origin-derived Matrix user ID, device registry identity, Ed25519 signatures over canonical supported Matrix objects, counts and key uniqueness, then atomically checks active device and account session version and stores an immutable initial bundle. Exact retries are idempotent; different uploads, replenishment, queries and claims are not yet supported. The browser explicitly publishes the SDK request and marks it sent only after a matching successful server response. Tests include real SDK bundle validation across browser profiles and Redis atomicity/revocation. No keys are distributed to peers yet; existing message transport is unchanged. Do not enable production E2EE or registry based on this milestone. The latest identity-comparison CI was still running when this milestone began.

### Signed device directory and one-time key claims (experimental)

Commit 4743944 passed all nine application validation jobs and the browser protocol spike. This milestone introduces `/api/e2ee/key-distribution` for signed query/claim requests. Both registry and distribution flags must be explicitly enabled. The proof binds origin/account/session version, active sender device, target, action, timestamp and nonce. Redis atomically rechecks both account records, both friendship indexes (or same account), active registry identity and nonce; queries return only active signed device bundles and never prekeys. Claims return at most one unused signed one-time key for the requested active device, record permanent consumption, never return fallback keys, and never reissue a claimed key after a lost response. Initial upload retries report the actual remaining count. Replenishment, browser request integration, trusted peer verification, to-device event transport and actual messaging remain pending. A successful query is not a verified peer identity; do not distribute Megolm keys until verified trust policy is implemented. Do not enable in production. API/Redis tests use synthetic identities; real authenticated staging validation is still required.

### Experimental browser peer session preparation

Commit 8c59bea passed application CI 48300172518 and E2EE workflow 48300172347. Browser distribution uses the same signed request statement as the server, validates exact Matrix user/device response envelopes, and hands signed device keys to the SDK for processing. The experimental settings section selects existing friends, retrieves signed devices, requires independently obtained identity codes for each device, and stores comparisons in account/local-device/peer-scoped IndexedDB. All current returned devices must match local pins before claiming any missing sessions; unexpected SDK claim targets fail closed. No automatic pin replacement. SDK receives one-time keys only for the expected devices and rechecks missing sessions after processing. This is not a full verification ceremony, a guarantee of complete directory visibility, or consent to send encrypted room keys. Lost claim responses consume keys; replenishment and partial-claim recovery remain pending. No to-device events, room keys, chat messages or production deployment. Real authenticated multi-user testing remains required.

### Foreground signed prekey replenishment

Commit 3a0ba44 passed all nine application checks and browser interop. The key endpoint now exposes owner-only, active-device inventory counts and accepts separately validated SDK refill requests behind the distribution flag. The initial bundle stays immutable; atomic refill rejects conflicting IDs, repeated key material under new IDs, revoked devices, stale sessions and excessive inventory. Exact retries never revive consumed keys. Claims read the original and refill pools, never fallback keys. Bounded history (2048 stored public keys per device) and 100 available keys require eventual device rotation/recovery; no silent reuse. The browser supplies actual server counts to the SDK, uploads its pending signed request and acknowledges only durable success. Foreground maintenance runs only while the experimental settings page is visible, registered and distribution-enabled (every two minutes); initial publication is explicit, and POST still requires recent full authentication. No service worker/background execution, encrypted delivery or production activation. Real Redis race/revocation tests and actual WASM refill validation are added; authenticated staging tests remain required.

### Authenticated encrypted device-event inbox (server milestone)

Commit 1c0fbaa passed application CI 48304820545 and E2EE workflow 48304820612. The new POST /api/e2ee/device-events endpoint is gated by all three E2EE flags and accepts only signed send/pull/ack operations. The signature binds origin, actor, session version, exact recipient device, nonce, timestamps and ciphertext envelope. The server validates registered Curve25519 identities and Redis atomically rechecks both active devices, account version, mutual friendship and request replay. Recipient-scoped inboxes are bounded at 64 pending and 512 retained records; events expire after seven days and acknowledgement removes ciphertext/proof while retaining a fingerprint tombstone until expiry. Pull is non-destructive, retry requires a fresh signed nonce and the same event identity; conflicting payloads are rejected. Acknowledgement is explicit and is not a cryptographic proof of successful decryption. Queue persistence depends on Redis durability. No same-account delivery, group delivery, background worker, Pusher integration, browser SDK event ingestion or encrypted message sending is enabled by this milestone. Browser integration must validate sender proof and pinned keys, durably process events through the SDK before acknowledging, and prove retries/duplicate handling. No production activation. Real authenticated staging validation and crypto review remain required.

### Browser-side encrypted diagnostic transport

Commit 5a3650c passed application CI 48306280632 and E2EE workflow 48306280622. The next milestone integrates explicit fixed diagnostic events using SDK Device.encryptToDeviceEvent and receiveSyncChangesMsc4186. Only independently compared peer devices are eligible. The sender stores the exact encrypted payload in an account/device/peer-scoped IndexedDB journal before sending, retrying identical ciphertext with a fresh proof. The recipient validates event envelopes, reconstructs and verifies the original sender signature using Web Crypto Ed25519 and checks the stable fingerprint against pinned keys. Only successful SDK decrypted diagnostics with matching sender curve key, sender ID, type and event ID produce a durable local receipt before ACK. Repeated delivery with the same fingerprint can retry ACK from that receipt; mismatch fails closed. Separate SDK and receipt stores are not transactionally atomic, so a crash between SDK processing and receipt persistence can leave a diagnostic stuck; no acknowledgement is issued for uncertain processing. A queue receipt is not recipient decryption confirmation. Browser Ed25519 availability, actual authenticated sender/recipient roundtrip and duplicate/reload recovery require staging validation. No room key sharing, chat message encryption, interactive verification, automatic device event polling or production activation. Fixed diagnostic transport is gated by all three experimental flags.
