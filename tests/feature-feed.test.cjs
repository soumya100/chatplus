const test = require("node:test");
const assert = require("node:assert/strict");
const h = require("./helpers/group-api-harness.cjs");
const {createFeatureFeedRegistry} = h.loadRoute("src/lib/feature-feed.ts");
const data = id => ({polls:[{id}],events:[],announcements:[]});
const deferred = () => { let resolve,reject; const promise = new Promise((a,b)=>{resolve=a;reject=b}); return {promise,resolve,reject}; };

test("shared feature feed: 50 mounted cards coalesce one initial request and one refresh", async () => {
  const registry=createFeatureFeedRegistry();
  let calls=0;
  const initial=deferred();
  const results=[];
  const cleanup=Array.from({length:50},(_,i)=>registry.subscribe("account:community",async()=>{calls++;return initial.promise},snapshot=>{results[i]=snapshot}));
  try {
    const pending=registry.refresh("account:community");
    await Promise.resolve();
    assert.equal(calls,1);
    initial.resolve(data("poll1"));
    await pending;
    assert.ok(results.every(snapshot=>snapshot.data.polls[0].id==="poll1"));
    await Promise.all(Array.from({length:50},()=>registry.refresh("account:community")));
    assert.equal(calls,2);
  } finally {cleanup.forEach(fn=>fn());}
  await registry.refresh("account:community");
  assert.equal(calls,2);
});

test("shared feature feed: forced refresh ignores stale response and teardown aborts pending request",async()=>{
  const registry=createFeatureFeedRegistry();
  const old=deferred(),next=deferred();
  let calls=0, signal, latest;
  const close=registry.subscribe("u:c",s=>{signal=s;return ++calls===1?old.promise:next.promise},snapshot=>latest=snapshot);
  try{
    const first=registry.refresh("u:c");
    await Promise.resolve();
    const firstSignal=signal;
    const fresh=registry.refresh("u:c",true);
    await Promise.resolve();
    assert.equal(firstSignal.aborted,true);
    next.resolve(data("new"));
    await fresh;
    old.resolve(data("old"));
    await first;
    assert.equal(latest.data.polls[0].id,"new");
  }finally{close();}
  assert.equal(signal.aborted,true);
});

test("shared feature feed: account isolation and failed refresh clears prior private data",async()=>{
  const registry=createFeatureFeedRegistry();
  let a,b,denied=false;
  const closeA=registry.subscribe("accountA:c",async()=>{if(denied)throw Error("403");return data("a")},snapshot=>a=snapshot);
  const closeB=registry.subscribe("accountB:c",async()=>data("b"),snapshot=>b=snapshot);
  try{
    await Promise.all([registry.refresh("accountA:c"),registry.refresh("accountB:c")]);
    assert.equal(a.data.polls[0].id,"a");assert.equal(b.data.polls[0].id,"b");
    denied=true;
    await registry.refresh("accountA:c");
    assert.equal(a.data,null);assert.ok(a.error);assert.equal(b.data.polls[0].id,"b");
  }finally{closeA();closeB();}
});
