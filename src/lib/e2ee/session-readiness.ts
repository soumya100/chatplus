import {z} from "zod"
import {experimentalRoomSchema,megolmCiphertextSchema,messageRecipientSchema} from "./message-contract"

export const SESSION_CHALLENGE_TYPE="io.chatplus.e2ee.session_challenge.v1"
export const SESSION_RECEIPT_TYPE="io.chatplus.e2ee.session_receipt.v1"
export const SESSION_CHALLENGE_TTL_MS=10*60*1000
const id=z.string().regex(/^[a-f0-9]{32}$/)
const device=z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const secret=z.string().regex(/^[a-f0-9]{64}$/)
const metadata=z.object({
  challengeId:id,roomId:experimentalRoomSchema,sessionId:megolmCiphertextSchema.shape.session_id,
  senderDeviceId:device,recipientDeviceId:device,
  expiresAt:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict()
export const sessionChallengeMetadata=metadata
export const sessionChallengeSchema=metadata.extend({ciphertext:megolmCiphertextSchema}).strict()
export const sessionSecretSchema=metadata.extend({secret}).strict()
export type SessionMetadata=z.infer<typeof metadata>
export type SessionSecret=z.infer<typeof sessionSecretSchema>
export const sessionEvidenceSchema=metadata.extend({
  recipient:messageRecipientSchema,
  commitment:secret,
  confirmedAt:z.number().int().positive().optional(),
}).strict()
export type SessionEvidence=z.infer<typeof sessionEvidenceSchema>
export function sessionCommitmentInput(origin:string,senderAccount:string,recipientAccount:string,value:SessionSecret){
  return JSON.stringify(["chatplus-e2ee-session-challenge-v1",origin,senderAccount,recipientAccount,value.challengeId,value.roomId,value.sessionId,value.senderDeviceId,value.recipientDeviceId,value.expiresAt,value.secret])
}
export function sameSession(a:SessionMetadata,b:SessionMetadata){
  return a.challengeId===b.challengeId&&a.roomId===b.roomId&&a.sessionId===b.sessionId&&a.senderDeviceId===b.senderDeviceId&&a.recipientDeviceId===b.recipientDeviceId&&a.expiresAt===b.expiresAt
}
export function validateSessionChallenge(raw:unknown,roomId:string,sender:{deviceId:string;curve25519:string},recipientId:string,now=Date.now()){
  const value=sessionChallengeSchema.parse(raw)
  if(value.roomId!==roomId||value.senderDeviceId!==sender.deviceId||value.recipientDeviceId!==recipientId||
    value.ciphertext.device_id!==sender.deviceId||value.ciphertext.sender_key!==sender.curve25519||
    value.ciphertext.session_id!==value.sessionId||value.expiresAt>now+SESSION_CHALLENGE_TTL_MS+60_000)throw new Error("Unexpected encrypted session challenge.")
  return value
}
export function sessionEvidenceCurrent(value:SessionEvidence|undefined,expected:{roomId:string;sessionId:string;senderDeviceId:string;recipient:z.infer<typeof messageRecipientSchema>},now=Date.now()){
  return Boolean(value&&value.roomId===expected.roomId&&value.sessionId===expected.sessionId&&value.senderDeviceId===expected.senderDeviceId&&
    value.recipientDeviceId===expected.recipient.deviceId&&value.recipient.deviceId===expected.recipient.deviceId&&
    value.recipient.ed25519===expected.recipient.ed25519&&value.recipient.curve25519===expected.recipient.curve25519&&value.expiresAt>now)
}
