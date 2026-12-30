# Redis backup and recovery

Daily encrypted Redis backup is off by default. Only main can use the backup environment. The schedule requests 20:47 UTC (02:17 IST next day). Check Actions for actual completion.

## Before enabling

1. Keep backup limited to main and backup-testing limited to test/b2-private-backup-probe. Never put production credentials in backup-testing. The B2 check writes two encrypted fixtures under checks/ and restores them into disposable Redis instances. It simulates Upstash responses. It never connects to production Redis. The probe expects a dedicated bucket below 10 MB including prior versions.
2. In backup set B2_KEY_ID, B2_APPLICATION_KEY, B2_BUCKET_NAME and B2_ENDPOINT. Use a private bucket matching the production guard, a single-bucket key with no prefix, ACL inspection, list, read and write access. Avoid bucket administration and withhold delete access while pruning is off. Verify lifecycle rules preserve backups.
3. Set BACKUP_REDIS_URL to the production Upstash HTTPS REST endpoint and BACKUP_REDIS_READ_ONLY_TOKEN to a dedicated ACL user REST token. The built-in Read Only token blocks SCAN. Grant only `~* -@all +scan +type +pttl +get +smembers +hgetall +lrange +zrange`. Never use a Standard token. Set BACKUP_KEY_HEX to 32 random bytes represented by 64 hexadecimal characters. Generate locally and keep an independent protected offline copy. Retain previous keys with their date ranges. Never paste credentials in chat, logs or commits.
4. Check provider usage, free allowances and account spending caps before activation. A run allows at most 4,000 Redis commands, 200 scan pages, 1,200 included keys and 30 MiB of serialized records. The bucket inventory must be complete and leave room for a maximum archive within 500 MB. These checks cannot guarantee zero cost across shared accounts. Leave disabled if headroom is uncertain.
5. Confirm the database is dedicated to ChatPlus except staging:, preview:, ci-smoke: and ci-passkeys: prefixes, which are skipped. Other keys are included. Only UTF-8 key names and strings, hashes, sets, sorted sets and lists are supported. A SCAN export can reflect concurrent changes. Absolute expirations are approximate. It is not an atomic snapshot. Preserve application encryption keys separately.
6. After approval, set repository variable BACKUP_MANUAL_ENABLED to true and manually run Daily encrypted Redis backup on main. This leaves scheduling off. Every run verifies the downloaded archive by restoring it to a fresh network-isolated Redis container with temporary storage before considering deletion. Validate the first archive independently with the offline key using the drill below. Turn off BACKUP_MANUAL_ENABLED after testing. Enable BACKUP_ENABLED separately only when ready for daily backups. Manual runs never delete. Keep BACKUP_PRUNE unset until recovery has been independently validated and deletion approved.

## Isolated encrypted-chat rehearsal

The isolated recovery job on `test/b2-private-backup-probe` uses fresh disposable Redis containers and a temporary archive key. Its twelve synthetic keys include a persistent direct-chat policy, sequence counter and index version, plus a message hash and two sorted indexes that expire. It compares values, scores and expiry times after both a logical restore and an RDB restore. The message is an opaque fixture. This checks storage integrity only. It cannot demonstrate decryption with browser keys or that a current production copy exists. The separate cloud probe is opt-in.

## Pre-merge read-only check

Use a trusted machine with Node 22+, local Docker running Linux containers, and the reviewed PR checkout. Confirm the source and free quota first. This reads included records into local memory using the real REST client. It uses an ephemeral encryption key, never contacts B2 and never sends Redis writes to Upstash. The disposable local Redis instance has no network, stores data in memory and is removed after verification. The check validates command acceptance and key count within expiration bounds. It cannot validate the production archive key or B2 configuration. Do not run on a shared workstation.

In PowerShell, supply the REST URL and enter only the dedicated backup ACL REST token at the masked prompt.

```powershell
$env:BACKUP_REDIS_URL = Read-Host 'Upstash HTTPS REST URL'
$token = Read-Host 'Backup ACL REST token' -AsSecureString
try {
  $env:BACKUP_REDIS_READ_ONLY_TOKEN = [System.Net.NetworkCredential]::new('', $token).Password
  node scripts/redis-recovery-check.cjs --local-read-only
  if ($LASTEXITCODE -ne 0) { throw 'Check failed' }
} finally {
  Remove-Item Env:BACKUP_REDIS_READ_ONLY_TOKEN, Env:BACKUP_REDIS_URL -ErrorAction SilentlyContinue
  $token.Dispose()
}
```

## Retention and alerts

With BACKUP_PRUNE set to true and version deletion allowed, scheduled runs may remove up to 12 older managed versions under redis-v1/ after verifying the new upload. All copies in the latest seven UTC dates are protected, plus the newest copy per older week for four available weeks and an eleven-copy floor when available. Inventory counts objects, including potentially failed uploads. Check recovery points before enabling, after missed runs and after key changes. Disable pruning during incidents.

Enable GitHub Actions failure notifications for the responsible account and verify delivery. Failures produce a run annotation and summary. Check the latest successful timestamp daily. Skipped or missing runs do not raise failure alerts. If a run fails, disable pruning, inspect quotas, credentials and supported types, and confirm the last recoverable version. Disable both BACKUP_MANUAL_ENABLED and BACKUP_ENABLED and cancel any active run to halt automation. Leave existing versions intact.

## Isolated recovery

On a trusted host with Node 22+, Docker and redis:7.4-alpine, download a verified redis-v1/ object version from B2 to a private encrypted directory. Use the corresponding offline key. In Bash run from the repository root with tracing off.

```bash
set +x
read -rs -p "Archive key (hex) " BACKUP_KEY_HEX
BACKUP_KEY_HEX="$BACKUP_KEY_HEX" node scripts/redis-export.cjs /private/archive.bin
unset BACKUP_KEY_HEX
```

The command creates a new network-isolated container and prints its name. Check DBSIZE, representative records, list ordering, sorted scores and remaining TTLs using docker exec and redis-cli locally. Expired records are skipped. Keep private values out of logs. Remove the disposable container and its volume with docker rm -fv followed by its exact printed name. Remove the local archive when finished.

For an incident, freeze writes, preserve the current database, validate recovery independently, and obtain approval for a separate replacement database and cutover. Verify login, message history and access controls before resuming writes. Keep the previous endpoint for rollback and reconcile newer writes first. This tool never performs a live cutover.
