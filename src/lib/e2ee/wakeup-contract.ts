import {z} from "zod"

const account=z.string().regex(/^[A-Za-z0-9_-]{1,128}$/)
export const E2EE_WAKEUP_PREFIX="private-e2ee-wakeup__"
export const E2EE_WAKEUP_EVENT="experimental_ciphertext_pending"
export const e2eeWakeupSchema=z.object({version:z.literal(1)}).strict()
export const experimentalSendReceiptSchema=z.object({eventId:z.string().regex(/^[a-f0-9]{32}$/),sequence:z.number().int().positive().max(Number.MAX_SAFE_INTEGER),duplicate:z.boolean()}).strict()
export function e2eeWakeupChannel(accountId:string):string{
  return E2EE_WAKEUP_PREFIX+account.parse(accountId)
}
export function isOwnE2eeWakeupChannel(channel:string,accountId:string):boolean{
  return account.safeParse(accountId).success&&channel===e2eeWakeupChannel(accountId)
}
