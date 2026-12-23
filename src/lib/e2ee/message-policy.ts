import { createHash, createPublicKey, verify } from "node:crypto"
import { experimentalRoomInput, experimentalMessageStatement, EXPERIMENTAL_MESSAGE_RETENTION_MS, type ExperimentalMessageRequest } from "./message-contract"
type RegisteredIdentity = {deviceId:string;ed25519:string;curve25519:string;revokedAt:number|null}

export function experimentalRoomFor(origin:string,actor:string,peer:string,generation="") {
  return "!chatplus-test-"+createHash("sha256").update(experimentalRoomInput(origin,actor,peer,generation)).digest("hex")+":chatplus.invalid"
}
export function verifyExperimentalMessage(origin:string,actor:string,version:number,request:ExperimentalMessageRequest,own:RegisteredIdentity,now=Date.now(),generation="") {
  try {
    if(actor===request.peerAccountId || own.revokedAt!==null || own.deviceId!==request.deviceId ||
       !Number.isSafeInteger(version) || version<0 || Math.abs(request.timestamp-now)>60_000 ||
       request.roomId!==experimentalRoomFor(origin,actor,request.peerAccountId,generation)) return false
    if(request.action==="send" && (request.createdAt>now || request.createdAt<=now-EXPERIMENTAL_MESSAGE_RETENTION_MS ||
       request.content.device_id!==own.deviceId || request.content.sender_key!==own.curve25519)) return false
    if(request.action==="send"&&request.ownRecipients?.some(d=>d.deviceId===own.deviceId||d.curve25519===own.curve25519||d.ed25519===own.ed25519))return false
    const publicKey=createPublicKey({key:{kty:"OKP",crv:"Ed25519",x:Buffer.from(own.ed25519,"base64").toString("base64url")},format:"jwk"})
    return verify(null,Buffer.from(experimentalMessageStatement(origin,actor,version,request)),publicKey,Buffer.from(request.signature,"base64"))
  } catch { return false }
}
