import { createHash } from "node:crypto"

// A durable deny-plaintext latch, deliberately independent of runtime
// encryption flags. Missing means legacy; any stored value means deny.
// Only a separately gated disposable staging pilot may create this policy.
// No downgrade or production activation API exists.
export function conversationPolicyKey(chatId: string): string {
    const ids = chatId.split("--")
    const scope = !chatId.startsWith("group--") && ids.length === 2 && ids.every(Boolean)
        ? ["direct", ...ids.sort()]
        : ["unsupported", chatId]
    return "e2ee:conversation-policy:" + createHash("sha256").update(JSON.stringify(scope)).digest("hex")
}

export const PLAINTEXT_POLICY_ERROR = "Conversation requires encrypted messaging; plaintext writes are disabled."

// A conservative high-water mark for issued legacy Blob tokens, shared by
// both direct-chat aliases. Expiry does not prove provider uploads drained.
export function legacyUploadWatermarkKey(chatId:string){
    return conversationPolicyKey(chatId)+":legacy-upload-valid-until"
}
