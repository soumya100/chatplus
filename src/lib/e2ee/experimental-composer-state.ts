export type ExperimentalComposerState=
  |{kind:"ready"}
  |{kind:"retry";eventId:string}
  |{kind:"blocked";reason:string;eventId?:string}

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
