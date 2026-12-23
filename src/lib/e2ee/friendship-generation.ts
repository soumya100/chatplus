import {createHash} from "node:crypto"

// Separate from consent and the permanent plaintext-denial latch. Existing
// friendships without a generation are legacy; every new acceptance rotates it.
export function friendshipGenerationKey(a:string,b:string){
  return "e2ee:friendship-generation:"+createHash("sha256").update(JSON.stringify([a,b].sort())).digest("hex")
}
