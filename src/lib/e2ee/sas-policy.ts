import {createPublicKey,verify} from "node:crypto"
import {sasStatement,validateSasEvent,type SasRequest} from "./sas-contract"

type Identity={deviceId:string;ed25519:string;curve25519:string;revokedAt:number|null}
export function verifySasRequest(origin:string,actor:string,version:number,request:SasRequest,own:Identity,peer:Identity,now=Date.now()){
  try{
    if(actor===request.peerAccountId||actor.includes("--")||request.peerAccountId.includes("--")||own.revokedAt!==null||peer.revokedAt!==null||
      own.deviceId!==request.deviceId||peer.deviceId!==request.peerDeviceId||!Number.isSafeInteger(version)||version<0||Math.abs(request.timestamp-now)>60_000)return false
    if(request.action==="send"&&!validateSasEvent(request.event,request.flowId,own.deviceId))return false
    const publicKey=createPublicKey({key:{kty:"OKP",crv:"Ed25519",x:Buffer.from(own.ed25519,"base64").toString("base64url")},format:"jwk"})
    return verify(null,Buffer.from(sasStatement(origin,actor,version,request)),publicKey,Buffer.from(request.signature,"base64"))
  }catch{return false}
}
