# Direct text enrollment

Default off. The implementation is awaiting independent security review. No deployment setting can substitute for that review. Never test activation on an existing user conversation.

The production path requires the canonical ChatPlus Vercel domain, main, unprefixed Redis, the device, consent, SAS, message transport and direct ciphertext flags, and all of the following server settings.

- E2EE_DIRECT_REVIEWED_SHA must match the exact reviewed VERCEL_GIT_COMMIT_SHA. This is an operator assertion, not proof of review.
- E2EE_PRODUCTION_DIRECT_PAIR contains exactly two consenting account IDs separated by a comma. No wildcards.
- E2EE_PRODUCTION_DIRECT_ENABLED must equal true. Leave staging controls unset.

Use dedicated QA accounts first. Enroll browsers, confirm device identities independently, exchange direct keys and attest readiness. Both people must approve preparation and then separately approve permanent encryption for the same direct candidate. Verify both chat ID orders reject ordinary messages, both people can send and decrypt after reload, and revocation blocks the affected browser. Test with physical mobile devices before broadening availability.

Only empty direct chats qualify. Existing history, pending delivery or an active upload can prevent activation. Never clear messages or queues to force eligibility. Attachments and group chat are outside this path. Text lasts up to 30 days with a limit of 2,048 messages. Loss of browser keys can cause permanent loss of access.

To stop new enrollment turn off E2EE_PRODUCTION_DIRECT_ENABLED. Leave reader, device and delivery services running. Committed policies remain permanent. Never remove the policy or roll back to a build unaware of the plaintext block.

## Verify setup scope

After the reviewed build is deployed, the two approved accounts should see **Set up encrypted text** in their direct chat. The chat stays labeled **Not end-to-end encrypted** during preparation. Existing history, uploads or queues can still block final activation. Other chats should show **Why?** and no test composer. Production rejects synthetic test messages.

On a revision change, new device enrollment and approvals pause until the new revision has been reviewed. Keep the device registry, key transport and direct message services available. Check that previously enrolled users can read their activated chat and revoke a device. Changing the approved pair does not revoke any device or undo an activation.

## Resolve a blocked encrypted message

In an already activated direct chat, compare all current devices and check history first. If the oldest local message has expired or the device list changed, the sender can select **Check receipt and set aside if unknown**. Confirm only if the sender accepts that the message might never arrive. The browser checks the server again and acts only on the selected message. A matching receipt confirms server acceptance. If delivery remains unknown, the browser saves the original encrypted message separately and stops retrying it. Later messages can proceed when the session is ready.

Use **Set aside on this browser** and **Check receipt** to look for later acceptance without resending. These checks need the original browser and are available for up to 30 days after setting a message aside. The local copy is removed after confirmed acceptance or during expiry cleanup. A failed lookup or local write leaves the pending message in place. Never send a new copy based only on a missing receipt.
