# Authentication release staging gate

## Verified baseline
Commit 328bea13f3977386932830aeed76ea41722ee18d passed GitHub Actions run 47050430843. This is CI evidence, not live certification. Revalidate any subsequent code changes.

## Preflight (blocking)
- Configure CHATPLUS_TOTP_ENCRYPTION_KEY as a dedicated 64-hex secret in preview; retain the original key if canonical records exist.
- If legacy enrolled records exist, restore the original AUTH_ENCRYPTION_KEY and preserve the original NEXTAUTH_SECRET. Never substitute a random key for an existing encryption key.
- Confirm effective preview Redis namespace and preferably a separate database, separate session secret, isolated Blob and realtime resources, and approved test mail recipients.
- Verify preview NEXTAUTH_URL and registered Google callback URL match the intended deployment.
- Back up user records and test restoration before migration. Never run FLUSHDB against shared or live data.
- Deploy only the approved CI-green commit to preview. Do not promote or merge into production as part of this gate.

## Live acceptance matrix
Record commit, preview URL, timestamp, tester, result and redacted evidence for each row. All rows start NOT RUN.

| ID | Scenario | Expected |
| --- | --- | --- |
| AUTH-01 | Password login, MFA disabled | Full session |
| AUTH-02 | Email OTP delivery and login | Actual mail arrives; code single-use |
| AUTH-03 | Google OAuth login | Correct account and callback |
| AUTH-04 | Microsoft Authenticator enrollment | Valid code enables MFA; recovery codes shown once |
| AUTH-05 | Password, OTP and Google login with MFA | Restricted session until valid second factor |
| AUTH-06 | Invalid, expired and replayed factor/challenge | No full session |
| AUTH-07 | Recovery code and concurrent reuse | One successful consumption |
| AUTH-08 | Cancel MFA and restart | No privileged access; fresh primary authentication |
| AUTH-09 | Enable/disable MFA with multiple sessions | Previous sessions revoked |
| AUTH-10 | Legacy fixture migration | Original secret and unused recovery codes preserved; no bypass |
| AUTH-11 | Missing key and conflicting enrollment | Fail closed |
| AUTH-12 | Signup and password reset | Real mail delivery and single-use token |
| APP-01 | Messaging, groups, communities, notifications | Authorized journeys work; cross-user access denied |
| APP-02 | AI chat, images, PDF, Excel and attachments | Correct output and ownership enforcement |
| APP-03 | SuperAdmin and ordinary accounts | Least privilege; pending MFA cannot access admin |
| SEC-01 | Authenticated security testing | No unresolved release-blocking findings |
| OPS-01 | Runtime logs and rollback rehearsal | No secret leakage; recovery procedure verified |

## Rollback
Stop rollout on failed authentication, unexpected migration or data integrity issues. A code rollback alone may not restore legacy MFA records after migration; validate compatible data restoration or forward remediation on isolated fixtures before any production release. Preserve encryption keys and backups. Never overwrite newer production user data blindly.

## Signoff
CI pass is necessary but insufficient. Require live acceptance evidence, environment isolation confirmation, backup/restore verification, and explicit production approval. Current status: staging not certified.
