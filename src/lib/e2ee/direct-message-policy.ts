import {createHash,createPublicKey,verify} from "node:crypto"
import {directPolicySchema,directRoomInput,directMessageStatement,type DirectPolicy,type DirectMessageRequest} from "./direct-message-contract"
import {EXPERIMENTAL_MESSAGE_RETENTION_MS} from "./message-contract"

// v2 is a server-writer fence, not a change to signed message or room identity.
// Old v1 policy records remain reserved but are deliberately not authorized.
// Never automatically rewrite an existing irreversible policy.
// Prefix keeps the policy an opaque string even with Redis automatic JSON
// deserialization. Unknown/reserved/corrupt policies still deny plaintext,
// but must never authorize a ciphertext route.
export const DIRECT_POLICY_PREFIX="chatplus-e2ee-direct-v2:"
export function directRoomFor(origin:string,actor:string,peer:string,generation:string,activationId:string){
  return "!chatplus-direct-"+createHash("sha256").update(directRoomInput(origin,actor,peer,generation,activationId)).digest("hex")+":chatplus.invalid"
}
export function decodeDirectPolicy(raw:unknown,origin:string,actor:string,peer:string,generation:string,now=Date.now()):DirectPolicy|null{
  try{
    if(typeof raw!=="string"||!raw.startsWith(DIRECT_POLICY_PREFIX)||raw.length>2048||actor===peer)return null
    const p=directPolicySchema.parse(JSON.parse(raw.slice(DIRECT_POLICY_PREFIX.length)))
    const participants=[actor,peer].sort()
    if(p.participants[0]!==participants[0]||p.participants[1]!==participants[1]||p.generation!==generation||p.activatedAt>now||
       p.roomId!==directRoomFor(origin,actor,peer,generation,p.activationId))return null
    return p
  }catch{return null}
}
export function encodeDirectPolicy(policy:DirectPolicy){
  return DIRECT_POLICY_PREFIX+JSON.stringify(directPolicySchema.parse(policy))
}
type Identity={deviceId:string;ed25519:string;curve25519:string;revokedAt:number|null}
export function verifyDirectMessage(origin:string,actor:string,version:number,request:DirectMessageRequest,own:Identity,policy:DirectPolicy,now=Date.now()){
  try{
    const participants=[actor,request.peerAccountId].sort()
    if(actor===request.peerAccountId||policy.participants[0]!==participants[0]||policy.participants[1]!==participants[1]||policy.activatedAt>now||
       request.roomId!==policy.roomId||request.activationId!==policy.activationId||own.revokedAt!==null||own.deviceId!==request.deviceId||
       !Number.isSafeInteger(version)||version<0||Math.abs(request.timestamp-now)>60000)return false
    if(request.action==="send"&&(request.createdAt<policy.activatedAt||request.createdAt>now||request.createdAt<=now-EXPERIMENTAL_MESSAGE_RETENTION_MS||
      request.content.device_id!==own.deviceId||request.content.sender_key!==own.curve25519||
      request.ownRecipients.some(d=>d.deviceId===own.deviceId||d.ed25519===own.ed25519||d.curve25519===own.curve25519)))return false
    const key=createPublicKey({key:{kty:"OKP",crv:"Ed25519",x:Buffer.from(own.ed25519,"base64").toString("base64url")},format:"jwk"})
    return verify(null,Buffer.from(directMessageStatement(origin,actor,version,request)),key,Buffer.from(request.signature,"base64"))
  }catch{return false}
}
