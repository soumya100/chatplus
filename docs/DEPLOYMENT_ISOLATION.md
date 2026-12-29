# ChatPlus deployment and credential isolation

## Production release

Deploy this workflow change through staging and review the full staging-to-main diff before merging. A push to main runs the seven checks in the PR quality gate. Automatic production deployment requires a successful gate, the production environment and a current main SHA. Keep Vercel Git deployment disabled in vercel.json. Check other deployment integrations separately.

Manual redeploy requires a successful quality gate in the latest main push run for the exact revision. If deployment failed after validation, check Vercel status before retrying. If validation failed, fix the failure or rerun the affected checks. Both deployment paths share one concurrency group. A newer push can still arrive during a remote build. Verify the production alias and commit after deployment. For rollback, use a reviewed revert through the same gate and check the health monitor and sign-in afterwards.

Both production jobs attach the tested SHA to a local `main` branch before invoking the Vercel CLI. They still compare that SHA against GitHub immediately before deployment. Afterwards, they check that the canonical production alias resolves to a ready deployment for the expected project, branch and SHA. A failed post-deploy check can occur after traffic has switched. Inspect the live alias before retrying. This check does not roll back a deployment, grant E2EE approval or change enrollment flags.

## Credential migration

Inventory project, team and branch settings by name and scope only. A staging override leaves other preview branches and local development exposed to any inherited values. Limit preview deployment access during migration. Avoid copying production credentials to new targets.

1. Prepare independent preview and local services first. Keep staging Redis, its key prefix, the staging Blob override and the dedicated attachment encryption key. Verify non-staging previews cannot select production storage before enabling them.
2. Schedule a staging session reset before replacing NEXTAUTH_SECRET. Check recovery codes and arrange a recovery path for enrolled accounts. Verify fresh sign-in, session expiry and recovery. Use separate secrets for other previews and development.
3. Inventory existing TOTP enrollments and legacy keys. Test recovery with disposable accounts. Migrate existing enrollments with a verified backup and rollback procedure or coordinate re-enrollment before changing CHATPLUS_TOTP_ENCRYPTION_KEY. Never overwrite the only usable key.
4. Configure a dedicated Google OAuth client with staging callbacks, a sandbox mail account, separate Pusher app and matching public settings, and a dedicated cron secret with its caller. Exercise Google login, email delivery, cross-account realtime updates and scheduled cleanup. Use separate provider quotas and keys for AI and search.
5. Once replacements work, restrict original settings to production. Review prior preview access and rotate exposed credentials with the provider in an approved maintenance window. Rebuild affected deployments and retire access to stale previews. Verify that old sessions and credentials are rejected where expected.
6. Repeat authenticated staging validation including attachment authorization, passkeys, E2EE and SAS. Keep experimental encryption and migration flags disabled in production. Verify unrelated previews and development have no production credentials.

Record deployment IDs, test run links and variable names only. Never paste secret values into logs, issues or pull requests.

## Opt-in pull request previews

A push to staging uses the existing staging branch overrides. A same-repository PR targeting staging with the `deploy-preview` label uses a separate project after the quality gate passes. Ordinary PRs require no preview credentials.

Before using the label, configure GitHub Actions secrets `VERCEL_PR_PROJECT_ID`, `VERCEL_PR_ORG_ID` and `VERCEL_PR_TOKEN`. Use a separate project with disposable services, no inherited production credentials and a token limited to the preview resources. Confirm the token's actual permissions with the provider. The workflow checks for distinct project IDs and token strings, which cannot prove permission scope. Do not copy the primary project's variables or connect the staging alias.

A missing configuration or reused project or token fails the requested preview. Remove the label to run validation alone. This job does not isolate existing deployments, change the primary project's shared secrets or protect against changes to the workflow itself. Review workflow changes before running them with secrets.
