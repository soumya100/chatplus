// A native SDK transaction and the application journal cannot be committed
// together. Never guess whether an interrupted native acknowledgement ran.
export type RoomKeyPacketProgress="queued"|"marking"|"marked"
export type RoomKeyBatchStage="sending"|"finalizing"
export function roomKeyRecoveryDecision(batch:unknown,explicitRecovery:boolean):"new"|"resume"|"restart"|"blocked"|"no-recovery"{
  if(batch===undefined)return explicitRecovery?"no-recovery":"new"
  if(!batch||typeof batch!=="object")return explicitRecovery?"restart":"blocked"
  const b=batch as {version?:unknown;stage?:unknown;packets?:unknown}
  const safe=b.version===2&&b.stage==="sending"&&Array.isArray(b.packets)&&b.packets.length>0&&
    b.packets.every(p=>p&&typeof p==="object"&&(p.progress==="queued"||p.progress==="marked"))
  // An explicit recovery may abandon a journal, but never automatically
  // re-send an ambiguous SDK request. A fresh group session is mandatory.
  if(explicitRecovery)return "restart"
  return safe?"resume":"blocked"
}
