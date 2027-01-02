export type BlockedDirectHead={eventId:string;createdAt:number;fingerprint:string}
export type ExperimentalComposerState=(
  |{kind:"ready"}
  |{kind:"retry";eventId:string;queueCount?:number}
  |{kind:"blocked";reason:string;eventId?:string;queueCount?:number;blockedHead?:BlockedDirectHead}
)&{held?:BlockedDirectHead[]}

type Identity={deviceId:string;ed25519:string;curve25519:string}
type Pending={eventId:string;createdAt:number;recipients:Identity[];ownRecipients?:Identity[];content:{device_id:string;sender_key:string}}
type Marker={expiresAt:number;recipients:Identity[];ownRecipients?:Identity[]}
export function experimentalComposerState(input:{identity:Identity;peer:Identity[];siblings:Identity[];pending?:Pending;marker?:Marker;now:number;retentionMs:number}):ExperimentalComposerState{
  const {identity,peer,siblings,pending,marker,now,retentionMs}=input
  const same=(a:Identity[],b:Identity[])=>JSON.stringify(a)===JSON.stringify(b)
  if(!peer.length)return {kind:"blocked",reason:"No compared peer devices."}
  if(pending){
    if(pending.createdAt+retentionMs<=now)return {kind:"blocked",eventId:pending.eventId,reason:"Pending ciphertext expired. Do not resend it as a new message."}
    if(!same(pending.recipients,peer)||!same(pending.ownRecipients||[],siblings)||pending.content.device_id!==identity.deviceId||pending.content.sender_key!==identity.curve25519)return {kind:"blocked",eventId:pending.eventId,reason:"Pending ciphertext is bound to a different device roster. Review recovery in Security settings."}
    return {kind:"retry",eventId:pending.eventId}
  }
  if(!marker||marker.expiresAt<=now||!same(marker.recipients,peer)||!same(marker.ownRecipients||[],siblings))return {kind:"blocked",reason:"Exchange a fresh test room key for all current devices in Security settings."}
  return {kind:"ready"}
}

// A failed compose may already have durable ciphertext. Never clear an
// unrelated draft or silently turn a retry into a fresh encryption.
export function matchesPendingDraft(state:ExperimentalComposerState,attemptId:string|null){
  return Boolean(attemptId&&state.kind==="retry"&&state.eventId===attemptId)
}

// Proactive rotation leaves headroom before the native 100-message limit.
// Missing, expired or mismatched markers require a new compared fanout.
export function directRotationNeeded(marker:(Marker&{sentCount?:number})|undefined,peer:Identity[],siblings:Identity[],now:number){
  return !marker||!Number.isFinite(marker.expiresAt)||marker.expiresAt<=now+120000||
    !Number.isSafeInteger(marker.sentCount??0)||(marker.sentCount??0)<0||(marker.sentCount??0)>=80||
    JSON.stringify(marker.recipients)!==JSON.stringify(peer)||JSON.stringify(marker.ownRecipients||[])!==JSON.stringify(siblings)
}
export function directMaintenanceDecision(input:{trusted:boolean;pending:boolean;claimInterrupted:boolean;batchDecision:"new"|"resume"|"restart"|"blocked"|"no-recovery";rotationNeeded:boolean}):"rotate"|"retrieve"|"manual"{
  if(!input.trusted||input.claimInterrupted||input.batchDecision==="blocked"||input.batchDecision==="restart"||input.batchDecision==="no-recovery")return "manual"
  if(input.pending)return "retrieve"
  return input.batchDecision==="resume"||input.rotationNeeded?"rotate":"retrieve"
}
