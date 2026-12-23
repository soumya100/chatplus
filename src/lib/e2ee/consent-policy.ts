import {createPublicKey,verify} from "node:crypto"
import {consentStatement,type ConsentRequest} from "./consent-contract"
import {SESSION_CHALLENGE_TTL_MS,sessionConfirmationStatement,type SessionConfirmation} from "./session-readiness"
import {experimentalRoomFor} from "./message-policy"
import {directRoomFor} from "./direct-message-policy"
type Identity={deviceId:string;ed25519:string;curve25519:string;revokedAt:number|null}
export function verifyConsent(origin:string,actor:string,version:number,request:ConsentRequest,identity:Identity,now=Date.now()){
  try{
    if(actor===request.peerAccountId||actor.includes("--")||request.peerAccountId.includes("--")||identity.revokedAt!==null||
      identity.deviceId!==request.deviceId||!Number.isSafeInteger(version)||version<0||Math.abs(request.timestamp-now)>60_000)return false
    if((request.action==="propose"||request.action==="accept")&&!request.ownRoster.some(d=>d.deviceId===identity.deviceId&&d.ed25519===identity.ed25519&&d.curve25519===identity.curve25519))return false
    const key=createPublicKey({key:{kty:"OKP",crv:"Ed25519",x:Buffer.from(identity.ed25519,"base64").toString("base64url")},format:"jwk"})
    return verify(null,Buffer.from(consentStatement(origin,actor,version,request)),key,Buffer.from(request.signature,"base64"))
  }catch{return false}
}

export function verifyReadinessConfirmations(origin:string,actor:string,request:Extract<ConsentRequest,{action:"attest"}>,own:Identity,peers:Identity[],now=Date.now(),ownDevices:Identity[]=[]){
  try{
    const active=peers.filter(d=>d.revokedAt===null)
    const siblings=ownDevices.filter(d=>d.revokedAt===null&&d.deviceId!==own.deviceId)
    const siblingConfirmations=request.siblingConfirmations||[]
    if(!active.length||active.length!==request.confirmations.length||siblings.length!==siblingConfirmations.length)return false
    const room=request.directPreparationId?directRoomFor(origin,actor,request.peerAccountId,request.generation,request.directPreparationId):experimentalRoomFor(origin,actor,request.peerAccountId,request.generation)
    const ids=new Set<string>(),challenges=new Set<string>()
    const same=(a:SessionConfirmation["sender"],b:Identity)=>a.deviceId===b.deviceId&&a.ed25519===b.ed25519&&a.curve25519===b.curve25519
    const session=request.confirmations[0].sessionId
    const epoch=request.confirmations[0].readinessEpoch
    if(!epoch)return false
    for(const {c,account,roster} of [...request.confirmations.map(c=>({c,account:request.peerAccountId,roster:active})),...siblingConfirmations.map(c=>({c,account:actor,roster:siblings}))]){
      const peer=roster.find(d=>d.deviceId===c.recipientDeviceId)
      const identity=JSON.stringify([account,c.recipientDeviceId])
      if(!peer||ids.has(identity)||challenges.has(c.challengeId)||!same(c.sender,own)||!same(c.recipient,peer)||c.senderDeviceId!==own.deviceId||
        c.roomId!==room||c.generation!==request.generation||c.readinessEpoch!==epoch||c.sessionId!==session||c.expiresAt<=now||c.expiresAt>now+SESSION_CHALLENGE_TTL_MS+60000||
        c.signedAt>=c.expiresAt||c.signedAt>now+60000||c.signedAt<c.expiresAt-SESSION_CHALLENGE_TTL_MS-60000)return false
      const key=createPublicKey({key:{kty:"OKP",crv:"Ed25519",x:Buffer.from(peer.ed25519,"base64").toString("base64url")},format:"jwk"})
      if(!verify(null,Buffer.from(sessionConfirmationStatement(origin,actor,account,c)),key,Buffer.from(c.signature,"base64")))return false
      ids.add(identity);challenges.add(c.challengeId)
    }
    return true
  }catch{return false}
}
