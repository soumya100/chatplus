# Isolated browser E2EE protocol spike

This is a disposable interoperability fixture, not an application encryption feature. It uses exact candidate versions Matrix Rust crypto WASM 19.1.0 and Playwright 1.65.1, separate from the ChatPlus application dependency graph. Run from this directory:

```sh
npm install --ignore-scripts --no-fund --package-lock=false
npx playwright install --with-deps chromium firefox webkit
npm test
```

The localhost server only serves allowlisted package files. Synthetic account/device IDs, a fixture-only storage passphrase, and a simulated in-memory key directory/transport are used. The browser SDK creates device and one-time keys, establishes Olm sessions, sends room keys and encrypts messages with Megolm. Browser contexts do not share storage. Test rejection of outsiders, wrong rooms and modified ciphertext, out-of-order delivery and receiver reload. Android uses browser emulation, not a physical device.

This fixture deliberately permits unverified devices to isolate primitive interoperability. It does NOT implement verified device trust, cross-signing, key transparency, authenticated server endpoints, production key storage, revocation, replay/deduplication policy, multi-device sync, or live Redis/Pusher confidentiality. No runtime imports, environment settings or production deployments. Do not reuse its permissive trust policy or fixture passphrase. The isolated experiment pins direct versions but does not commit a generated lockfile; resolve and review the complete dependency graph and lockfile before integrating into the application.

Reference: https://github.com/matrix-org/matrix-sdk-crypto-wasm/tree/v19.1.0 ; upstream API documentation https://matrix-org.github.io/matrix-sdk-crypto-wasm/classes/OlmMachine.html

Enrollment extension: the fixture copies the actual application device-policy TypeScript module into a temporary local directory and imports it using Node 22 type stripping. It verifies SDK-produced Ed25519 challenge signatures against that policy, rejects modified account/session/public-key statements, and simulates independent key comparison before setting SDK-local trust. The comparison channel is simulated, not a QR scan or production cross-signing flow. Temporary policy files are removed after the run.
