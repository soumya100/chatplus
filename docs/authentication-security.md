# ChatPlus authentication security

## Phase 1 capabilities

- Existing email/password authentication remains available.
- Passwordless email OTP sign-in is available from the login screen.
- Authenticator-based TOTP works with Microsoft Authenticator, Google Authenticator, and other RFC 6238-compatible apps.
- Recovery codes are generated once when authenticator verification is enabled.
- Google OAuth and Credentials sign-ins both enter an MFA-pending state when the user has enabled two-step verification.

## TOTP encryption configuration

Set `CHATPLUS_TOTP_ENCRYPTION_KEY` to a dedicated 32-byte (64 hexadecimal character) key in every deployment environment that uses the same Redis user records.

Generate a key locally:

```sh
openssl rand -hex 32
```

Do not commit the generated value, reuse `NEXTAUTH_SECRET`, or rotate the key without first migrating the encrypted TOTP secrets. TOTP enrollment returns HTTP 503 when this setting is missing or malformed. Password and OAuth login for accounts without TOTP remain available. Accounts that have already enrolled TOTP need the original encryption key to verify authenticator codes; recovery codes remain available if that key is unavailable.

## Authenticator enrollment

1. Sign in to ChatPlus and open **Dashboard → Security & Login**.
2. Start authenticator setup.
3. In Microsoft Authenticator, choose to add another account and select the option to enter a setup key manually.
4. Choose a time-based code and enter the displayed secret.
5. Enter the current six-digit code in ChatPlus to confirm enrollment.
6. Save the recovery codes in a secure location. They are shown only once.

The enrollment screen uses manual secret entry in this phase; it does not send the TOTP secret to a third-party QR-code service.

## Login behavior

- Email/password and email OTP are primary sign-in methods.
- If two-step verification is enabled, NextAuth issues a restricted MFA-pending JWT rather than an application session.
- The user must submit a valid TOTP or unused recovery code to complete the session. TOTP time steps or recovery hashes and the five-minute server-side login challenge are consumed in one Redis transaction.
- Middleware blocks application API routes and dashboard pages while MFA is pending. Only the explicit NextAuth session, csrf, signout and providers endpoints remain reachable while MFA is pending.
- Recovery codes are stored as SHA-256 hashes and consumed atomically.
- TOTP secrets are encrypted with AES-256-GCM.

## Operational notes

- The authenticator encryption key must be configured before enabling TOTP for real users. Keep it stable for as long as encrypted TOTP secrets exist.
- Security-setting changes require a session authenticated within the previous 10 minutes. Enabling or disabling MFA increments the account session version; previous JWTs are rejected by the server-side JWT callback.
- Disabling TOTP requires a current authenticator code or an unused recovery code.
- Existing sessions created before the MFA implementation do not contain the new authentication timestamp; users should sign out and sign in again before changing security settings.
- Passkeys, magic links, trusted devices, login history, and QR rendering are not part of this phase.

## Legacy migration and deployment gate

- Preserve the original `AUTH_ENCRYPTION_KEY`, `CHATPLUS_TOTP_ENCRYPTION_KEY` and `NEXTAUTH_SECRET` for existing records. Legacy recovery hashes depend on the original NextAuth secret.
- Legacy MFA migration is attempted after primary authentication; conflicting records or failed decryption deny login. Migration conservatively blocks the current TOTP drift window.
- Retired authentication endpoints return HTTP 410. The canonical settings endpoint is `/api/auth/totp` and email sign-in uses `/api/auth/email-login`.
- Use isolated staging Redis data and a distinct namespace; never run disposable Redis integration tests on shared data.
- Validate migration, session revocation, concurrent factor consumption and recovery-code handling before production rollout. These checks are release gates, not claims of completed validation.
- Do not remove the legacy key until migration completeness and rollback requirements are verified.
