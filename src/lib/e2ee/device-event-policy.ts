import { createPublicKey, verify } from "node:crypto"
import { deviceEventStatement, DEVICE_EVENT_RETENTION_MS, type DeviceEventRequest } from "./device-event-contract"

type Identity = { deviceId: string; ed25519: string; curve25519: string; revokedAt: number | null }
export function verifyDeviceEventRequest(origin: string, actor: string, authVersion: number, request: DeviceEventRequest, own: Identity, peer: Identity, now = Date.now()) {
  try {
    if(request.directActivationId&&request.directPreparationId)return false
    if((request.directPreparationId||request.directActivationId)&&(!request.generation||(actor===request.peerAccountId&&!request.conversationAccountId)))return false
    if (request.conversationAccountId&&(actor!==request.peerAccountId||request.conversationAccountId===actor))return false
    if ((actor === request.peerAccountId && ((!request.conversationAccountId&&request.generation!=="") || request.deviceId===request.peerDeviceId)) || own.deviceId !== request.deviceId || peer.deviceId !== request.peerDeviceId ||
        own.revokedAt !== null || peer.revokedAt !== null || !Number.isSafeInteger(authVersion) || authVersion < 0 ||
        Math.abs(now - request.timestamp) > 60_000) return false
    if (request.action === "send" && (request.createdAt > now || request.createdAt <= now - DEVICE_EVENT_RETENTION_MS ||
        request.envelope.senderKey !== own.curve25519 || request.envelope.recipientKey !== peer.curve25519)) return false
    const publicKey = createPublicKey({ key: { kty: "OKP", crv: "Ed25519", x: Buffer.from(own.ed25519, "base64").toString("base64url") }, format: "jwk" })
    return verify(null, Buffer.from(deviceEventStatement(origin, actor, authVersion, request)), publicKey, Buffer.from(request.signature, "base64"))
  } catch { return false }
}
