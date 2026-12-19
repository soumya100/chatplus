const assert = require("node:assert/strict");
const { randomUUID } = require("node:crypto");
const requestId = () => "v1-"+Date.now()+"-"+randomUUID();

async function openPollComposer(base, page, name, question) {
  await page.goto(base+"/dashboard/communities",{waitUntil:"domcontentloaded"});
  await page.locator("aside button").filter({hasText:name}).first().click();
  await page.getByRole("button",{name:"Polls & events",exact:true}).click();
  await page.getByPlaceholder("Ask a question",{exact:true}).fill(question);
  await page.getByPlaceholder("Option 1",{exact:true}).fill("Choice Alpha");
  await page.getByPlaceholder("Option 2",{exact:true}).fill("Choice Beta");
}
async function openCard(base, page, groupId, featureId) {
  await page.goto(base+"/dashboard/chats/group--"+encodeURIComponent(groupId),{waitUntil:"domcontentloaded"});
  const card = page.locator("[data-feature-id="+JSON.stringify(featureId)+"]");
  await card.waitFor({state:"visible",timeout:30000});
  return card;
}

async function verifyCommunityJourney({ base, admin, member, outsider, community, groupIds, marker }) {
    const endpoint = "/api/community/"+encodeURIComponent(community.id)+"/features";
    const api = async (page, path, expected=200, data) => {
      const response = await page.request.fetch(base+path, { method: data === undefined ? "GET" : "POST", data, maxRedirects: 0 });
      assert.equal(response.status(), expected, path+" unexpected HTTP "+response.status());
      return response.json();
    };
    await api(outsider.page,endpoint,403);
    await api(member.page,endpoint,403,{action:"createPoll",question:marker+" unauthorized?",options:["A","B"],requestId:requestId()});
    const question = marker+" shared poll?";
    await openPollComposer(base,admin.page,community.name,question);
    let firstPayload, firstResult;
    let resolveFirst, rejectFirst;
    const firstSent = new Promise((resolve,reject)=>{ resolveFirst=resolve; rejectFirst=reject; });
    await admin.page.route("**"+endpoint,async route=>{
        if(route.request().method()!=="POST") return route.continue();
        try {
          firstPayload = route.request().postDataJSON();
          const response = await route.fetch();
          assert.equal(response.status(),200);
          firstResult = await response.json();
          assert.ok(firstResult.result?.id);
          await route.abort("failed");
          resolveFirst();
        } catch(error) { await route.abort().catch(()=>{}); rejectFirst(error); }
    });
    await admin.page.getByRole("button",{name:"Create poll",exact:true}).click();
    let timer;
    try {
      await Promise.race([firstSent,new Promise((_,reject)=>{
        timer=setTimeout(()=>reject(new Error("Lost-response test did not submit")),30000);
      })]);
    } finally { clearTimeout(timer); }
    await admin.page.unroute("**"+endpoint);
    await openPollComposer(base,admin.page,community.name,question);
    let secondPayload;
    await admin.page.route("**"+endpoint,async route=>{
      if(route.request().method()==="POST") secondPayload=route.request().postDataJSON();
      await route.continue();
    });
    const retryResponse = admin.page.waitForResponse(r=>r.url()===base+endpoint && r.request().method()==="POST");
    await admin.page.getByRole("button",{name:"Create poll",exact:true}).click();
    const retry = await retryResponse;
    assert.equal(retry.status(),200);
    const replay = await retry.json();
    assert.equal(secondPayload.requestId,firstPayload.requestId,"Reload must reuse the pending request identifier");
    assert.equal(replay.result.id,firstResult.result.id);
    assert.equal(replay.replayed,true);
    await admin.page.unroute("**"+endpoint);
    const pollId = firstResult.result.id;
    const state = await api(admin.page,endpoint);
    assert.equal(state.features.polls.filter(p=>p.question===question).length,1);
    for (const groupId of groupIds) {
      const history = await api(member.page,"/api/message/history?chatId="+encodeURIComponent("group--"+groupId)+"&limit=50");
      assert.equal(history.messages.filter(m=>m.featureId===pollId).length,1);
    }
    let card = await openCard(base,member.page,groupIds[0],pollId);
    await card.getByRole("button",{name:/Choice Alpha/}).click();
    await card.getByRole("button",{name:/Choice Alpha/,pressed:true}).waitFor();
    card = await openCard(base,member.page,groupIds[1],pollId);
    await card.getByRole("button",{name:/Choice Alpha/,pressed:true}).waitFor();
    await card.getByRole("button",{name:/Choice Beta/}).click();
    await card.getByRole("button",{name:/Choice Beta/,pressed:true}).waitFor();
    card = await openCard(base,member.page,groupIds[0],pollId);
    await card.getByRole("button",{name:/Choice Beta/,pressed:true}).waitFor();
    const eventPayload = {action:"createEvent",title:marker+" shared event",startsAt:Date.now()+3600000,requestId:requestId()};
    const event = await api(admin.page,endpoint,200,eventPayload);
    const eventReplay = await api(admin.page,endpoint,200,eventPayload);
    assert.equal(eventReplay.result.id,event.result.id);
    await api(admin.page,endpoint,409,{...eventPayload,title:"Different"});
    card = await openCard(base,member.page,groupIds[0],event.result.id);
    await card.getByRole("button",{name:"going",exact:true}).click();
    await card.getByRole("button",{name:"going",exact:true,pressed:true}).waitFor();
    card = await openCard(base,member.page,groupIds[1],event.result.id);
    await card.getByRole("button",{name:"going",exact:true,pressed:true}).waitFor();
    await card.getByRole("button",{name:"maybe",exact:true}).click();
    await card.getByRole("button",{name:"maybe",exact:true,pressed:true}).waitFor();
    card = await openCard(base,member.page,groupIds[0],event.result.id);
    await card.getByRole("button",{name:"maybe",exact:true,pressed:true}).waitFor();
    await api(outsider.page,endpoint,403,{action:"votePoll",pollId,optionIds:[firstResult.result.options[0].id]});
    console.log("Cross-group poll retry, voting, RSVP and role checks passed.");
}

module.exports = { verifyCommunityJourney };
