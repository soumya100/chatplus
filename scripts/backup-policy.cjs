"use strict";
const day=86400000;
const managed=/^redis-v1\/(\d{4}-\d{2}-\d{2}T\d{2}-\d{2}-\d{2}Z)-[a-f0-9-]{36}\.bin$/;
function inventory(list,limit) {
  if(list.IsTruncated!==false || !Array.isArray(list.Versions??[])) throw Error("Incomplete bucket inventory");
  const items=list.Versions??[];
  let total=0;
  for(const item of items) {
    if(!Number.isSafeInteger(item.Size) || item.Size<0) throw Error("Invalid object size");
    total+=item.Size;
  }
  if(total>limit) throw Error("Bucket safety limit reached");
  return items;
}
// Keep newest copy per UTC date for 7 dates and per ISO week for four
// preceding weeks. A minimum of 11 successful copies survive missed runs.
function expired(items,now) {
  const copies=items.filter(v=>managed.test(v.Key) && v.IsLatest===true && v.VersionId && v.VersionId!=="null")
    .map(v=>({...v,time:Date.parse(v.LastModified)}));
  if(copies.some(v=>!Number.isFinite(v.time) || v.time>now+day)) throw Error("Invalid version date");
  copies.sort((a,b)=>b.time-a.time);
  const dates=new Set(),weeks=new Set(),remove=[];
  const today=Math.floor(now/day);
  for(const item of copies) {
    const date=Math.floor(item.time/day);
    const week=Math.floor((date+3)/7);
    if(date>=today-6 && !dates.has(date)) dates.add(date);
    else if(date<today-6 && weeks.size<4 && !weeks.has(week)) weeks.add(week);
    else if(date<today-6) remove.push(item);
  }
  return remove.slice(Math.max(0,11-(copies.length-remove.length)));
}
module.exports={inventory,expired};
