import { createHash } from "node:crypto"

// A durable deny-plaintext latch, deliberately independent of runtime
// encryption flags. Missing means legacy; any stored value means deny.
// No public activation or downgrade API exists at this milestone.
export function conversationPolicyKey(chatId: string): string {
    const ids = chatId.split("--")
    const scope = !chatId.startsWith("group--") && ids.length === 2 && ids.every(Boolean)
        ? ["direct", ...ids.sort()]
        : ["unsupported", chatId]
    return "e2ee:conversation-policy:" + createHash("sha256").update(JSON.stringify(scope)).digest("hex")
}

export const PLAINTEXT_POLICY_ERROR = "Conversation requires encrypted messaging; plaintext writes are disabled."
