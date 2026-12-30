// The irreversible cutover pilot is restricted to a dedicated staging
// deployment and one explicitly configured disposable QA friendship.
// Never reuse a live account pair; a Redis prefix alone is insufficient.
export function stagingCutoverAllowed(origin:string,actor:string,peer:string,env:Record<string,string|undefined>=process.env){
  const flags=["E2EE_DEVICE_REGISTRY_ENABLED","E2EE_KEY_DISTRIBUTION_ENABLED","E2EE_DEVICE_EVENTS_ENABLED","E2EE_EXPERIMENTAL_MESSAGES_ENABLED","E2EE_CONSENT_ENABLED","E2EE_DIRECT_CIPHERTEXT_PILOT_ENABLED","E2EE_STAGING_CUTOVER_ENABLED"]
  // Exercise the same signed cutover and staging-prefixed Lua in disposable
  // GitHub Actions Redis. A hosted deployment can never use this branch.
  if(origin==="http://localhost:3102"){
    if(env.GITHUB_ACTIONS!=="true"||env.GITHUB_REPOSITORY!=="soumya100/chatplus"||
       env.VERCEL!==undefined||env.VERCEL_ENV!==undefined||env.VERCEL_URL!==undefined||
       env.NEXTAUTH_URL!==origin||env.REDIS_KEY_PREFIX!=="staging:"||
       env.UPSTASH_REDIS_REST_URL!=="http://127.0.0.1:8079"||
       env.CHATAPP_STAGING_CONFIRMATION!==undefined||env.E2EE_STAGING_CUTOVER_PAIR!==undefined||
       !flags.every(key=>env[key]==="true"))return false
    const pair=(env.CHATAPP_DISPOSABLE_CI_PAIR||"").split(",")
    return pair.length===2&&pair.every(id=>/^[a-f0-9]{32}$/.test(id))&&actor!==peer&&pair.includes(actor)&&pair.includes(peer)
  }
  if(origin!=="https://chatplus-git-staging-soumya100s-projects.vercel.app"||env.REDIS_KEY_PREFIX!=="staging:"||
     env.VERCEL_ENV!=="preview"||env.VERCEL_GIT_COMMIT_REF!=="staging"||
     env.CHATAPP_STAGING_CONFIRMATION!=="staging-only"||!flags.every(key=>env[key]==="true"))return false
  const pair=(env.E2EE_STAGING_CUTOVER_PAIR||"").split(",")
  const valid=(id:string)=>/^[A-Za-z0-9_-]{1,128}$/.test(id)&&!id.includes("--")
  return pair.length===2&&pair.every(valid)&&pair[0]!==pair[1]&&actor!==peer&&pair.includes(actor)&&pair.includes(peer)
}

const productionOrigin="https://chatplus-delta.vercel.app"

// A partial rollout or misconfigured production alias must never expose
// staging test controls. Only new enrollment uses the reviewed pair.
export function productionScope(origin:string|null,env:Record<string,string|undefined>=process.env){
  return env.VERCEL_ENV==="production"||origin===productionOrigin||
    env.NEXTAUTH_URL?.replace(/\/$/,"")===productionOrigin
}

export function canEnrollDevice(origin:string,actor:string,env:Record<string,string|undefined>=process.env){
  if(!productionScope(origin,env))return true
  const peer=env.E2EE_PRODUCTION_DIRECT_PAIR?.split(",").find(id=>id!==actor)
  return !!peer&&productionCutoverAllowed(origin,actor,peer,env)
}

// Independent from the synthetic cutover. Disabling enrollment must not
// remove reader access or unlock a conversation after commitment.
export function productionCutoverAllowed(origin:string,actor:string,peer:string,env:Record<string,string|undefined>=process.env){
  const canonical=productionOrigin
  if(origin!==canonical||env.NEXTAUTH_URL?.replace(/\/$/,"")!==canonical||
     env.VERCEL_ENV!=="production"||env.VERCEL_GIT_COMMIT_REF!=="main"||
     env.REDIS_KEY_PREFIX||env.CHATAPP_STAGING_CONFIRMATION||env.CHATAPP_DISPOSABLE_CI_PAIR||
     env.E2EE_STAGING_CUTOVER_PAIR||env.E2EE_STAGING_CUTOVER_ENABLED==="true")return false
  const review=env.E2EE_DIRECT_REVIEWED_SHA
  if(!review||!/^[a-f0-9]{40}$/.test(review)||review!==env.VERCEL_GIT_COMMIT_SHA)return false
  const flags=["E2EE_DEVICE_REGISTRY_ENABLED","E2EE_KEY_DISTRIBUTION_ENABLED","E2EE_DEVICE_EVENTS_ENABLED",
    "E2EE_EXPERIMENTAL_MESSAGES_ENABLED","E2EE_CONSENT_ENABLED","E2EE_DIRECT_CIPHERTEXT_PILOT_ENABLED",
    "E2EE_SAS_ENABLED","E2EE_PRODUCTION_DIRECT_ENABLED"]
  if(!flags.every(key=>env[key]==="true"))return false
  const pair=(env.E2EE_PRODUCTION_DIRECT_PAIR||"").split(",")
  return pair.length===2&&actor!==peer&&pair.includes(actor)&&pair.includes(peer)&&
    pair.every(id=>/^[A-Za-z0-9_-]{1,120}$/.test(id)&&!id.includes("--")&&id!=="group")
}
