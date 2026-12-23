# Media and message lifecycle

[Wiki home](README.md)

## Upload flow

Chat attachments use Vercel Blob. POST /api/upload uses the Vercel Blob client upload protocol and requires a valid NextAuth session before issuing an upload token. The route enforces a 30 MiB maximum, an explicit MIME allow-list, random object suffixes, and rejection of SVG, HTML and XHTML.

The browser upload helper is src/lib/mediaUpload.ts. The server route is authoritative even if the browser UI filters file types.

## Supported content

The current allow-list includes PNG, JPEG, GIF, WebP, video/audio MIME types, PDF, Word documents, plain text and ZIP archives. See src/app/api/upload/route.ts for exact values. File extensions alone are not proof of content type.

## Media messages

The message-send route accepts text and optional attachment metadata including media URL, media type, filename, size and duration. A message must contain text or an attachment. The route authenticates, validates, rate-limits and authorizes the conversation/group.

## Disappearing messages

Group settings may configure a disappearing-message duration. The send route calculates expiresAt when the setting is enabled. Expiry entries are indexed in Redis and processed by GET /api/cron/cleanup-expired-messages.

The cleanup endpoint requires the header Authorization: Bearer <CRON_SECRET>. If CRON_SECRET is absent or does not match, it returns HTTP 401.

## Cleanup behavior

The cleanup job backfills older expiry records once, then processes bounded batches. When a message references a Vercel Blob URL on the application's public Blob host, the job attempts to delete that object before removing the message from the chat index. Blob deletion failures are retained for retry.

Configure a deployment scheduler to invoke the endpoint periodically with the bearer secret. Never expose CRON_SECRET in browser code, query strings, logs or source control.

## Lossless storage for new attachments

Chat uploads (including voice and video notes) and AI documents try browser
gzip from 2 KiB. Keep it only when it saves at least 1 KiB and 5%. Otherwise
upload the original, including on browsers without compression streams.
AI vision images retain their provider-readable URL. Avatars use the existing
WebP pipeline. No background migration or additional storage service is needed.

The cp-gzip-v1 path records original bytes and type. Message metadata, limits,
forwarding, ownership and cleanup still use the original size and canonical
storage URL. A raw compressed Blob URL returns gzip data. Use ChatPlus to
recover original downloads. Compressed previews require browser decompression
streams and download the entire compressed object before playback. Unpacked
media keeps native streaming. AI extraction checks ownership before expanding.

Community announcements compress before encryption. The private storage
record carries gzipSize when applicable. The authorized download route checks
the encrypted length, authenticates the payload, bounds expansion and checks
the original digest. Unmarked uploads follow their existing read path.
Rollbacks must retain the readers once compressed files have been stored.

### Rolling back compression writes

Set `NEXT_PUBLIC_ATTACHMENT_COMPRESSION=off` and rebuild the reader-capable
release. Deploy this build and refresh existing browser tabs. The switch is
public and inlined at build time. Existing tabs can still write gzip until
refreshed. Existing compressed chat files, AI documents and encrypted
community attachments remain readable. Check both an older compressed
download and a new ordinary upload before resuming traffic. Remove the
override and rebuild to resume compression.

Never promote a pre-reader deployment once compressed files exist. For a
two-step rollout, deploy the reader-capable build with writes off first,
retain it as the rollback target, then enable compression in a new build.
