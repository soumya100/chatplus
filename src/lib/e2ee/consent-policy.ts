import {createPublicKey,verify} from "node:crypto"
import {consentStatement,type ConsentRequest} from "./consent-contract"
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
