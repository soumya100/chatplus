import { z } from "zod"
import { messageRecipientsSchema, experimentalGenerationSchema } from "./message-contract"
import {sessionConfirmationSchema,sessionConfirmationStatement,type SessionConfirmation} from "./session-readiness"

export const CONSENT_TTL_MS=24*60*60*1000
const account=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
const device=z.string().regex(/^[A-Za-z0-9_-]{8,64}$/)
const offerId=z.string().regex(/^[a-f0-9]{32}$/)
const timestamp=z.number().int().positive().max(Number.MAX_SAFE_INTEGER)
const proof={deviceId:device,peerAccountId:account,generation:experimentalGenerationSchema,timestamp,nonce:z.string().regex(/^[a-f0-9]{64}$/),signature:z.string().regex(/^[A-Za-z0-9+/]{85}[AQgw]$/)}
export const consentRequestSchema=z.discriminatedUnion("action",[
  z.object({...proof,action:z.literal("initialize-friendship"),generation:z.literal("")}).strict(),
  z.object({...proof,action:z.literal("status")}).strict(),
  z.object({...proof,action:z.literal("readiness-context")}).strict(),
  z.object({...proof,action:z.literal("invalidate")}).strict(),
  z.object({...proof,action:z.literal("propose"),offerId,ownRoster:messageRecipientsSchema,peerRoster:messageRecipientsSchema}).strict(),
  z.object({...proof,action:z.literal("accept"),offerId,ownRoster:messageRecipientsSchema,peerRoster:messageRecipientsSchema}).strict(),
  z.object({...proof,action:z.literal("cancel"),offerId}).strict(),
  z.object({...proof,action:z.literal("approve-preparation"),offerId,activationRevision:offerId}).strict(),
  z.object({...proof,action:z.literal("commit-staging-pilot"),offerId,activationRevision:offerId,directPreparationId:offerId}).strict(),
  z.object({...proof,action:z.literal("commit-production-direct"),offerId,activationRevision:offerId,directPreparationId:offerId}).strict(),
  z.object({...proof,action:z.literal("attest"),offerId,confirmations:z.array(sessionConfirmationSchema).min(1).max(10),siblingConfirmations:z.array(sessionConfirmationSchema).max(9).optional(),directPreparationId:offerId.optional()}).strict(),
])
export type ConsentRequest=z.infer<typeof consentRequestSchema>
type ConsentOffer=Extract<ConsentRequest,{action:"propose"|"accept"}>
export type ConsentProof=Omit<ConsentRequest,"signature"> & Partial<Pick<ConsentOffer,"offerId"|"ownRoster"|"peerRoster">>&{confirmations?:SessionConfirmation[];siblingConfirmations?:SessionConfirmation[];activationRevision?:string;directPreparationId?:string}
function roster(rows:ConsentOffer["ownRoster"]){
  return [...rows].sort((a,b)=>a.deviceId<b.deviceId?-1:a.deviceId>b.deviceId?1:0).map(d=>[d.deviceId,d.ed25519,d.curve25519])
}
export function consentStatement(origin:string,actor:string,version:number,request:ConsentProof){
  if(request.action==="commit-staging-pilot")return JSON.stringify(["chatplus-e2ee-staging-cutover-v1",origin,actor,version,request.deviceId,request.peerAccountId,request.generation,request.timestamp,request.nonce,request.offerId,request.activationRevision,request.directPreparationId])
  if(request.action==="commit-production-direct")return JSON.stringify(["chatplus-e2ee-production-direct-v1",origin,actor,version,request.deviceId,request.peerAccountId,request.generation,request.timestamp,request.nonce,request.offerId,request.activationRevision,request.directPreparationId])
  if(request.action==="approve-preparation")return JSON.stringify(["chatplus-e2ee-activation-preparation-v1",origin,actor,version,request.deviceId,request.peerAccountId,request.generation,request.timestamp,request.nonce,request.offerId,request.activationRevision])
  if(request.action==="attest"&&request.directPreparationId)return JSON.stringify(["chatplus-e2ee-direct-consent-attest-v1",origin,actor,version,request.deviceId,request.peerAccountId,request.generation,request.timestamp,request.nonce,request.offerId,request.directPreparationId,request.confirmations?.map(c=>[sessionConfirmationStatement(origin,actor,request.peerAccountId,c),c.signature]),request.siblingConfirmations?.map(c=>[sessionConfirmationStatement(origin,actor,actor,c),c.signature])])
  if(request.action==="attest")return JSON.stringify([request.siblingConfirmations===undefined?"chatplus-e2ee-consent-attest-v1":"chatplus-e2ee-consent-attest-v2",origin,actor,version,request.deviceId,request.peerAccountId,request.generation,request.timestamp,request.nonce,request.offerId,request.confirmations?.map(c=>[sessionConfirmationStatement(origin,actor,request.peerAccountId,c),c.signature]),...(request.siblingConfirmations===undefined?[]:[request.siblingConfirmations.map(c=>[sessionConfirmationStatement(origin,actor,actor,c),c.signature])])])
  return JSON.stringify(["chatplus-e2ee-consent-v2",origin,actor,version,request.action,request.deviceId,request.peerAccountId,request.generation,request.timestamp,request.nonce,request.offerId||"",request.ownRoster?roster(request.ownRoster):null,request.peerRoster?roster(request.peerRoster):null])
}
export const readinessSchema=z.object({mutualConsent:z.boolean(),signedSessionReadiness:z.boolean(),publishedDeviceKeys:z.boolean(),legacyHistoryEmpty:z.boolean(),legacyOutboxEmpty:z.boolean(),legacyUploadWindowClear:z.boolean()}).strict()
const activationPreparationSchema=z.object({revision:offerId,eligible:z.boolean(),approvedByMe:z.boolean(),approvedByPeer:z.boolean(),bothApproved:z.boolean()}).strict()
const pilotCutoverSchema=z.object({production:z.literal(true).optional(),eligible:z.boolean(),approvedByMe:z.boolean(),approvedByPeer:z.boolean(),committed:z.boolean()}).strict()
const common={generation:experimentalGenerationSchema,activationAllowed:z.literal(false),encryptionActive:z.literal(false),plaintextBlocked:z.boolean(),readiness:readinessSchema}
export const consentStatusSchema=z.discriminatedUnion("state",[
  z.object({...common,state:z.literal("none")}).strict(),
  z.object({...common,state:z.literal("offered"),offerId,expiresAt:timestamp,proposedByMe:z.boolean()}).strict(),
  z.object({...common,state:z.literal("agreed"),offerId,expiresAt:timestamp,proposedByMe:z.boolean(),readinessEpoch:offerId,activationPreparation:activationPreparationSchema.optional(),directPreparationId:offerId.optional(),directSessionReadiness:z.boolean().optional(),pilotCutover:pilotCutoverSchema.optional()}).strict(),
])
export type ConsentStatus=z.infer<typeof consentStatusSchema>
