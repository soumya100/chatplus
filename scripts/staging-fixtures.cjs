const assert = require("node:assert/strict");
const { randomUUID, randomBytes } = require("node:crypto");
const { appendFileSync } = require("node:fs");
const { Redis } = require("@upstash/redis");
const bcrypt = require("bcryptjs");
const { validateStagingOrigin, assertCredentialsOrigin, protectionHeaders } = require("./staging-target.cjs");

// The private ownership key is separate from profile data and email indexes.
// Never reset an account that was not created by this fixture installer.
const ensureAccount = `
local id = redis.call('GET', KEYS[1])
if id then
  if id ~= ARGV[1] or redis.call('GET',KEYS[2]) ~= id then return 0 end
  local user = cjson.decode(redis.call('GET', KEYS[3]))
  if user.id ~= id or user.email ~= ARGV[2] or user.suspendedAt or (user.auth and user.auth.totp and user.auth.totp.enabled) then return 0 end
  user.password = ARGV[3]
  user.auth = user.auth or {}
  user.auth.sessionVersion = (tonumber(user.auth.sessionVersion) or 0) + 1
  redis.call('SET',KEYS[3],cjson.encode(user))
else
  if redis.call('EXISTS',KEYS[2],KEYS[3]) ~= 0 then return 0 end
  redis.call('SET',KEYS[1],ARGV[1])
  redis.call('SET',KEYS[2],ARGV[1])
  redis.call('SET',KEYS[3],ARGV[4])
end
redis.call('SADD',KEYS[4],ARGV[1])
return 1`;

async function fixture(db, prefix, role, suffix) {
  assert.match(suffix, /^[a-f0-9]{32}$/);
  assert.ok(["admin","member","outsider","superadmin","alice","bob","observer"].includes(role));
  assert.ok(prefix === 'ci-smoke:' || prefix === 'staging:');
  const email = "qa-" + role + "-" + suffix + "@example.invalid";
  const marker = prefix + "qa:v1:" + email;
  const id = await db.get(marker) || randomUUID();
  assert.match(id, /^[a-f0-9-]{36}$/);
  const password = randomBytes(24).toString("hex");
  const hash = await bcrypt.hash(password, 12);
  const user = { id, email, password: hash, name: "QA " + role };
  const ok = await db.eval(ensureAccount, [marker, prefix + "user:email:" + email,
    prefix + "user:" + id, prefix + "users"], [id,email,hash,JSON.stringify(user)]);
  assert.equal(ok, 1, "Refusing to change an unrelated or protected account");
  return { id, email, password };
}

function configuration(env) {
  assert.equal(env.GITHUB_ACTIONS, "true");
  assert.equal(env.GITHUB_REPOSITORY, "soumya100/chatplus");
  assert.equal(env.GITHUB_REF, "refs/heads/staging");
  assert.equal(env.GITHUB_EVENT_NAME, "workflow_dispatch");
  assert.equal(env.CHATAPP_E2EE_REDIS_PREFIX, "staging:");
  assert.match(env.CHATAPP_E2EE_REDIS_REST_URL, /^https:\/\/[a-z0-9-]+\.upstash\.io$/);
  assert.ok(env.CHATAPP_FIXTURE_REDIS_TOKEN?.length > 32);
  assert.match(env.CHATAPP_TEST_SUPERADMIN_EMAIL, /^qa-superadmin-[a-f0-9]{32}@example\.invalid$/);
  return validateStagingOrigin(env);
}

async function provision() {
  const env = process.env;
  const base = configuration(env);
  const suffix = env.CHATAPP_TEST_SUPERADMIN_EMAIL.split("-")[2].split("@")[0];
  const providers = await fetch(base + "/api/auth/providers", {
    redirect: "manual", headers: protectionHeaders(), signal: AbortSignal.timeout(15000)
  });
  if (providers.status !== 200) {
    console.error("Staging provider preflight returned HTTP", providers.status,
      "automation credential configured:", Boolean(env.VERCEL_AUTOMATION_BYPASS_SECRET));
  }
  await assertCredentialsOrigin(base, providers);
  const db = new Redis({ url: env.CHATAPP_E2EE_REDIS_REST_URL, token: env.CHATAPP_FIXTURE_REDIS_TOKEN });
  const { login, request, signOut } = require("./staging-validation.cjs");
  const output = [];
  function publish(key, value) {
    assert.match(value, /^[a-zA-Z0-9_.@-]{1,128}$/);
    console.log("::add-mask::" + value);
    output.push("CHATAPP_TEST_" + key + "=" + value);
  }
  const ids = {};
  const owner = { label:"admin", jar:new Map() };
  try {
    for (const role of ["admin","member","outsider","superadmin"]) {
      const user = await fixture(db, "staging:", role, suffix);
      ids[role] = user.id;
      publish(role.toUpperCase()+"_EMAIL",user.email);
      publish(role.toUpperCase()+"_PASSWORD",user.password);
      if (role === "admin") {
        await login(owner,user.email,user.password);
        assert.equal(owner.id,user.id,"Staging application must use the selected database");
      }
    }
    if (env.PROVISION_ENCRYPTION_USERS === "true") {
      const peers = {};
      for (const [role, label] of [["alice","ALICE"],["bob","BOB"],["observer","OUTSIDER"]]) {
        const user = await fixture(db, "staging:", role, suffix);
        peers[role] = user.id;
        publish("E2EE_"+label+"_ID", user.id);
        publish("E2EE_"+label+"_EMAIL", user.email);
        publish("E2EE_"+label+"_PASSWORD", user.password);
      }
      assert.equal(new Set(Object.values(peers)).size, 3);
      for (const [role, id] of Object.entries(peers)) {
        const friends = await db.smembers("staging:user:"+id+":friends");
        const expected = role === "alice" ? peers.bob : role === "bob" ? peers.alice : null;
        assert.ok(friends.every(friend => expected && friend === expected),
          "Encryption fixtures must not have unrelated contacts");
      }
      await db.sadd("staging:user:"+peers.alice+":friends", peers.bob);
      await db.sadd("staging:user:"+peers.bob+":friends", peers.alice);
    }
    async function api(path, body) {
      const response = await request(owner,path,body ? {
        method:"POST",headers:{"Content-Type":"application/json",origin:base},body:JSON.stringify(body)
      } : {});
      assert.equal(response.status,body ? 201 : 200);
      return response.json();
    }
    const groups = await api("/api/group/list");
    const {communities} = await api("/api/community");
    assert.ok(groups.length<=2 && communities.length<=1);
    const name = "Staging QA group";
    let first = groups.find(group => group.name===name);
    if (!first) {
      assert.ok(!groups.length && !communities.length);
      first = (await api("/api/group/create",{name,memberIds:[ids.member]})).group;
    }
    const roster = await api("/api/group/"+encodeURIComponent(first.id)+"/members");
    assert.deepEqual(roster.members.map(person=>person.id).sort(),[ids.admin,ids.member].sort());
    assert.ok(roster.adminIds.includes(ids.admin));
    const community = communities[0] || (await api("/api/community",{
      name:"Staging QA community",groupIds:[first.id]
    })).community;
    assert.ok(community.groupIds.includes(first.id));
    assert.deepEqual([...community.memberIds].sort(),[ids.admin,ids.member].sort());
    publish("GROUP_ID",first.id);
    publish("COMMUNITY_ID",community.id);
    // The community journey verifies membership before creating the second group.
  } finally {
    if (owner.id) await signOut(owner);
  }
  appendFileSync(env.GITHUB_ENV,output.join("\n")+"\n");
}

module.exports = { configuration, fixture };
if (require.main === module) provision().catch(error=>{
  console.error("Staging fixture setup failed",error.name,error.stack?.split("\n").filter(line=>/^\s+at .*staging-fixtures\.cjs:\d+/.test(line)));
  process.exitCode=1;
});
