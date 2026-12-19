export function groupIdentityGuardKeys(id:string){
  return ["group:retired-identity:"+id,"chat:group--"+id+":messages","chat:group--"+id+":delivery:outbox","media:retired-group:"+id+":messages","group:"+id+":features"]
}
