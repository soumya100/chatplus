# Community experience release gate

Status: verification in progress. Do not promote this branch to production until all mandatory gates pass.

## Evidence as of 2026-12-03

- CI #978 (commit 476fa037b330a38f9ad983eada2fbcdc2483cadf): all nine validation jobs succeeded. This covers the initial encrypted attachment implementation.
- Later upload hardening and notification retention changes require a fresh successful complete CI run. Earlier success does not certify later commits.
- Disposable Redis maximum-capacity test previously passed with 20 groups, 2,000 unique members and 5,100 recipient-group deliveries. This is not a hosted Redis benchmark.
- Authenticated staging browser suite is implemented but has not been executed successfully against the release candidate.

## Configuration gate

- Preview Redis namespace must be isolated from production; verify the effective namespace, not merely variable presence.
- Configure COMMUNITY_ATTACHMENT_ENCRYPTION_KEY as 32 cryptographically random bytes in hexadecimal, separately for staging and production. Generate with openssl rand -hex 32. Keep backed up; do not rotate without a migration. Never commit the value.
- Verify BLOB_READ_WRITE_TOKEN, CRON_SECRET and NEXTAUTH_URL against the intended preview. Confirm cron actually executes for the environment; preview cron scheduling is not assumed.
- Configure dedicated QA accounts and community for authenticated-staging-validation.yml. The second fixture group can be discovered or provisioned by the test, subject to recipient-isolation checks. Do not run write tests against real user communities.

## Notification and attachment policy

- Pending personal alerts are retained for 30 days. Unread counts and underlying message history are independent. Delivery is application-level at-least-once within the retention window, not guaranteed OS display.
- Community attachment uploads are limited to 3 MiB and PDF, PNG, JPEG or UTF-8 TXT. File signatures and encrypted storage do not constitute malware scanning. Attachments expire after 90 days; physical deletion is asynchronous and depends on cleanup execution. Membership is checked before and after download retrieval.
- Monitor Redis memory, request latency, notification retrieval failures, expired attachment backlog and storage failures. Verify provider limits with synthetic staging data before accepting maximum-capacity production traffic.

## Mandatory remaining release gates

- [ ] Latest full CI: unit/API regression, Redis, lint, typecheck, build, cross-browser smoke, CodeQL, secret scanning, ZAP and quality gate.
- [ ] Preview deployment READY at exact approved commit.
- [ ] Authenticated staging workflow: cross-group polls/RSVPs, lost-response retries, encrypted attachment round trip, notification recovery and role boundaries.
- [ ] Authenticated accessibility audit at mobile and desktop widths.
- [ ] Hosted Redis/Blob performance and lifecycle validation; failure/recovery and cleanup smoke.
- [ ] Review remaining security findings and operational limitations; approve retention and file-format policy.
- [ ] Record backup, rollback target and deployment approval. No automatic production promotion.

Run authenticated staging validation through GitHub Actions only after verifying fixture configuration and deployment identity. Attach run links and observed results to the release PR; do not represent an unexecuted test as passed.
