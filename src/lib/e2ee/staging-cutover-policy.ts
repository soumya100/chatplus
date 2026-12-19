// The irreversible cutover pilot is restricted to a dedicated staging
// deployment and one explicitly configured disposable QA friendship.
// Never reuse a live account pair; a Redis prefix alone is insufficient.
export function stagingCutoverAllowed(origin:string,actor:string,peer:string,env:Record<string,string|undefined>=process.env){
  const flags=["E2EE_DEVICE_REGISTRY_ENABLED","E2EE_KEY_DISTRIBUTION_ENABLED","E2EE_DEVICE_EVENTS_ENABLED","E2EE_EXPERIMENTAL_MESSAGES_ENABLED","E2EE_CONSENT_ENABLED","E2EE_DIRECT_CIPHERTEXT_PILOT_ENABLED","E2EE_STAGING_CUTOVER_ENABLED"]
  if(origin!=="https://chatplus-git-staging-soumya100s-projects.vercel.app"||env.REDIS_KEY_PREFIX!=="staging:"||
     env.VERCEL_ENV!=="preview"||env.VERCEL_GIT_COMMIT_REF!=="staging"||
     env.CHATAPP_STAGING_CONFIRMATION!=="staging-only"||!flags.every(key=>env[key]==="true"))return false
  const pair=(env.E2EE_STAGING_CUTOVER_PAIR||"").split(",")
  const valid=(id:string)=>/^[A-Za-z0-9_-]{1,128}$/.test(id)&&!id.includes("--")
  return pair.length===2&&pair.every(valid)&&pair[0]!==pair[1]&&actor!==peer&&pair.includes(actor)&&pair.includes(peer)
}
