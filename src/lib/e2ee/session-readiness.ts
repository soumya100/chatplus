import {z} from "zod"
import {experimentalRoomSchema,experimentalGenerationSchema,megolmCiphertextSchema,messageRecipientSchema} from "./message-contract"

export const SESSION_CHALLENGE_TYPE="io.chatplus.e2ee.session_challenge.v1"
export const SESSION_RECEIPT_TYPE="io.chatplus.e2ee.session_receipt.v1"
export const SESSION_CHALLENGE_TTL_MS=10*60*1000
const id=z.string().regex(/^[a-f0-9]{32}$/)
const device=z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const secret=z.string().regex(/^[a-f0-9]{64}$/)
export const readinessEpochSchema=z.union([z.literal(""),id])
const metadata=z.object({
  readinessEpoch:readinessEpochSchema,
  challengeId:id,roomId:z.union([experimentalRoomSchema,z.string().regex(/^!chatplus-direct-[a-f0-9]{64}:chatplus\.invalid$/)]),sessionId:megolmCiphertextSchema.shape.session_id,
  senderDeviceId:device,recipientDeviceId:device,
  expiresAt:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict()
export const sessionChallengeMetadata=metadata
export const sessionChallengeSchema=metadata.extend({ciphertext:megolmCiphertextSchema}).strict()
export const sessionSecretSchema=metadata.extend({secret}).strict()
export type SessionMetadata=z.infer<typeof metadata>
export type SessionSecret=z.infer<typeof sessionSecretSchema>
// This attestation is signed by the recipient only after native Megolm
// decryption. It contains a commitment, never the challenge secret.
const confirmationFields=metadata.extend({
  generation:experimentalGenerationSchema,
  sender:messageRecipientSchema,
  recipient:messageRecipientSchema,
  commitment:secret,
  recipientAuthVersion:z.number().int().nonnegative().max(Number.MAX_SAFE_INTEGER),
  signedAt:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),
}).strict()
export const sessionConfirmationSchema=confirmationFields.extend({
  signature:z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]$/),
}).strict()
export type SessionConfirmation=z.infer<typeof sessionConfirmationSchema>
export const signedSessionReceiptSchema=sessionSecretSchema.extend({confirmation:sessionConfirmationSchema}).strict()
export function sessionConfirmationStatement(origin:string,senderAccount:string,recipientAccount:string,value:Omit<SessionConfirmation,"signature">){
  return JSON.stringify([value.roomId.startsWith("!chatplus-direct-")?"chatplus-e2ee-direct-session-confirmation-v1":"chatplus-e2ee-session-confirmation-v2",origin,senderAccount,recipientAccount,value.generation,value.readinessEpoch,value.challengeId,value.roomId,value.sessionId,value.senderDeviceId,value.recipientDeviceId,value.expiresAt,
    [value.sender.deviceId,value.sender.ed25519,value.sender.curve25519],[value.recipient.deviceId,value.recipient.ed25519,value.recipient.curve25519],value.commitment,value.recipientAuthVersion,value.signedAt])
}
export const sessionEvidenceSchema=metadata.extend({
  recipient:messageRecipientSchema,
  commitment:secret,
  confirmedAt:z.number().int().positive().optional(),
  confirmation:sessionConfirmationSchema.optional(),
}).strict()
export type SessionEvidence=z.infer<typeof sessionEvidenceSchema>
export function sessionCommitmentInput(origin:string,senderAccount:string,recipientAccount:string,value:SessionSecret){
  return JSON.stringify([value.roomId.startsWith("!chatplus-direct-")?"chatplus-e2ee-direct-session-challenge-v1":"chatplus-e2ee-session-challenge-v2",origin,senderAccount,recipientAccount,value.readinessEpoch,value.challengeId,value.roomId,value.sessionId,value.senderDeviceId,value.recipientDeviceId,value.expiresAt,value.secret])
}
export function sameSession(a:SessionMetadata,b:SessionMetadata){
  return a.readinessEpoch===b.readinessEpoch&&a.challengeId===b.challengeId&&a.roomId===b.roomId&&a.sessionId===b.sessionId&&a.senderDeviceId===b.senderDeviceId&&a.recipientDeviceId===b.recipientDeviceId&&a.expiresAt===b.expiresAt
}
export function validateSessionChallenge(raw:unknown,roomId:string,sender:{deviceId:string;curve25519:string},recipientId:string,now=Date.now()){
  const value=sessionChallengeSchema.parse(raw)
  if(value.roomId!==roomId||value.senderDeviceId!==sender.deviceId||value.recipientDeviceId!==recipientId||
    value.ciphertext.device_id!==sender.deviceId||value.ciphertext.sender_key!==sender.curve25519||
    value.ciphertext.session_id!==value.sessionId||value.expiresAt>now+SESSION_CHALLENGE_TTL_MS+60_000)throw new Error("Unexpected encrypted session challenge.")
  return value
}
export function sessionEvidenceCurrent(value:SessionEvidence|undefined,expected:{roomId:string;sessionId:string;senderDeviceId:string;recipient:z.infer<typeof messageRecipientSchema>;readinessEpoch?:string},now=Date.now()){
  return Boolean(value&&(expected.readinessEpoch===undefined||value.readinessEpoch===expected.readinessEpoch)&&value.roomId===expected.roomId&&value.sessionId===expected.sessionId&&value.senderDeviceId===expected.senderDeviceId&&
    value.recipientDeviceId===expected.recipient.deviceId&&value.recipient.deviceId===expected.recipient.deviceId&&
    value.recipient.ed25519===expected.recipient.ed25519&&value.recipient.curve25519===expected.recipient.curve25519&&value.expiresAt>now)
}

// A historical confirmedAt alone is not signed readiness evidence. Check
// the exact challenge, identities, epoch and bounded confirmation lifetime
// before verifying its signature with the current compared recipient key.
export function sessionConfirmationCurrent(evidence:SessionEvidence|undefined,expected:{roomId:string;sessionId:string;senderDeviceId:string;sender:z.infer<typeof messageRecipientSchema>;recipient:z.infer<typeof messageRecipientSchema>;generation:string;readinessEpoch?:string},now=Date.now()){
  if(!evidence||!sessionEvidenceCurrent(evidence,expected,now))return false
  const parsed=sessionConfirmationSchema.safeParse(evidence.confirmation)
  if(!parsed.success)return false
  const c=parsed.data
  const sameDevice=(a:z.infer<typeof messageRecipientSchema>,b:z.infer<typeof messageRecipientSchema>)=>a.deviceId===b.deviceId&&a.ed25519===b.ed25519&&a.curve25519===b.curve25519
  return sameSession(c,evidence)&&c.generation===expected.generation&&c.commitment===evidence.commitment&&
    c.sender.deviceId===c.senderDeviceId&&c.recipient.deviceId===c.recipientDeviceId&&sameDevice(c.sender,expected.sender)&&sameDevice(c.recipient,expected.recipient)&&
    c.signedAt>=c.expiresAt-SESSION_CHALLENGE_TTL_MS-60_000&&c.signedAt<c.expiresAt&&c.signedAt<=now+60_000&&
    Number.isSafeInteger(evidence.confirmedAt)&&evidence.confirmedAt!>0&&evidence.confirmedAt!<=now&&evidence.confirmedAt!<c.expiresAt&&c.signedAt<=evidence.confirmedAt!+60_000
}
