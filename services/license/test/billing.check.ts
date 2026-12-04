import { test } from "node:test";
import assert from "node:assert/strict";
import { randomBytes, randomUUID } from "node:crypto";
import { amountCents, billingAdmin, billingSettings, billingSnapshot, changeBilling, parseBillingReport, recordBilling } from "../server/billing.js";
import { digest, hashPassword, openStore, secret } from "../server/store.js";
import { createApp } from "../server/app.js";
import { KeyPool } from "../server/key-pool.js";
import { quotaDay } from "../server/quota.js";
function fixture() {
  const db = openStore(":memory:"), time = Date.UTC(2026,10,7);
  db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,created_at) VALUES('s','student','unused','student',?,?)").run(time + 100 * 86400_000,time);
  db.prepare("INSERT INTO releases VALUES('1.2.4',?,2048,?)").run('a'.repeat(64),time);
  const configure = (at: number, extra: Record<string,unknown> = {}) => changeBilling(db,"s",{ action: "configure",mode: "billing",rateCents: 1000,name: "第一期",expectedRevision: billingSettings(db,"s").revision,operationId: randomUUID(),confirm: true,...extra },at,"admin","127.0.0.1");
  const record = (meter: string, slices: { seq: number; start: number; end: number }[], at: number) => db.transaction(() => recordBilling(db,"s",parseBillingReport({ protocol: 1,meterId: meter,slices },at),at)).immediate();
  return { db,time,configure,record };
}
test("defaults preserve daily quotas, manual cycles do not backfill, next price does not reprice history", () => {
  const { db,time,configure,record } = fixture(); try {
    assert.equal(billingSettings(db,"s").mode,"daily");
    assert.equal(billingSettings(db,"s").next_rate,200);
    const meter = randomUUID(); record(meter,[{seq: 1,start: time-1000,end: time}],time);
    configure(time); assert.equal(billingAdmin(db,"s").cycles[0].usedMs,0);
    record(meter,[{seq: 2,start: time,end: time+900_000}],time+900_000);
    configure(time+900_001,{rateCents: 2000});
    let v = billingAdmin(db,"s"); assert.equal(v.cycles[0].rateCents,1000); assert.equal(v.cycles[0].amountCents,250); assert.equal(v.nextRateCents,2000);
    configure(time+900_002,{action: "reset",rateCents: 2000}); v = billingAdmin(db,"s");
    assert.equal(v.cycles.length,2); assert.equal(v.cycles[0].rateCents,2000); assert.equal(v.cycles[1].amountCents,250);
    assert.equal((db.prepare("SELECT daily_limit_minutes FROM accounts WHERE id='s'").get() as {daily_limit_minutes:number}).daily_limit_minutes,60);
    assert.equal(amountCents(1800,1000),1); assert.equal(amountCents(1799,1000),0);
  } finally { db.close(); }
});
test("reset retries are idempotent, concurrent forms conflict, mode changes archive and restart", () => {
  const { db,time,configure } = fixture(); try {
    configure(time);
    const body = {action: "reset",mode: "billing",rateCents: 1000,name: "第二期",expectedRevision: 1,operationId: randomUUID(),confirm: true};
    const a = changeBilling(db,"s",body,time+1000,"admin","ip");
    const b = changeBilling(db,"s",body,time+2000,"admin","ip"); assert.deepEqual(a,b);
    assert.throws(()=>changeBilling(db,"s",{...body,operationId:randomUUID()},time+2000,"admin","ip"),/billing_revision_conflict/);
    assert.throws(()=>changeBilling(db,"s",{...body,rateCents:42},time+2000,"admin","ip"),/billing_operation_conflict/);
    configure(time+3000,{mode:"daily"}); assert.equal(billingSnapshot(db,"s").period,null);
    configure(time+4000); assert.equal(billingAdmin(db,"s").cycles.length,3);
    assert.equal(billingAdmin(db,"s").cycles[0].usedMs,0);
  } finally { db.close(); }
});
test("duplicate, out-of-order and overlapping computer reports never double bill; late reports split at reset", () => {
  const { db,time,configure,record } = fixture(); try {
    configure(time); const meter = randomUUID(), other = randomUUID();
    record(meter,[{seq:2,start:time+1000,end:time+2000}],time+2000);
    assert.equal(billingSnapshot(db,"s",meter).ackSeq,0);
    record(meter,[{seq:1,start:time,end:time+1000}],time+2000);
    assert.equal(billingSnapshot(db,"s",meter).ackSeq,2);
    record(meter,[{seq:1,start:time,end:time+1000}],time+2000);
    record(other,[{seq:1,start:time,end:time+2000}],time+2000);
    assert.equal(billingAdmin(db,"s").cycles[0].usedMs,2000);
    configure(time+3000,{action:"reset"});
    record(meter,[{seq:3,start:time+2000,end:time+5000}],time+5000);
    const v=billingAdmin(db,"s"); assert.equal(v.cycles[0].usedMs,2000);assert.equal(v.cycles[1].usedMs,3000);
    const correction = v.changes.find(c=>(c as {action:string}).action==='late_report') as {detail:string};
    assert(correction);
    const detail = JSON.parse(correction.detail);
    assert.equal(detail.before.usedMs,2000); assert.equal(detail.after.usedMs,3000);
    assert.throws(()=>record(meter,[{seq:1,start:time,end:time+999}],time+5000),/billing_sequence_conflict/);
    assert.equal(billingAdmin(db,"s").cycles[1].usedMs,3000);
  } finally { db.close(); }
});
test("invalid reports/configurations are rejected and expiry caps counted time without losing receipts", () => {
  const {db,time,configure,record}=fixture(); try {
    const meter=randomUUID(); configure(time);
    for(const slices of [[{seq:0,start:time,end:time+1}],[{seq:1,start:time,end:time+10_000}],[{seq:1,start:time,end:time}]] ) assert.throws(()=>parseBillingReport({protocol:1,meterId:meter,slices},time),/invalid_billing_report/);
    for(const extra of [{confirm:false},{rateCents:1.1},{rateCents:-1},{name:"bad\n"}]) assert.throws(()=>configure(time+1,extra),/invalid_billing_configuration/);
    db.prepare("UPDATE accounts SET expires_at=? WHERE id='s'").run(time+500);
    record(meter,[{seq:1,start:time,end:time+1000}],time+1000);
    assert.equal(billingAdmin(db,"s").cycles[0].usedMs,500);
    assert.equal(billingSnapshot(db,"s",meter).ackSeq,1);
    record(meter,[{seq:2,start:time+1000,end:time+2000}],time+2000);
    assert.equal(billingAdmin(db,"s").cycles[0].usedMs,500);
  } finally {db.close();}
});
test("real HTTP contracts: CSRF, per-account legacy gate, login/heartbeat/logout, no client prices, takeover isolation",async()=>{
  const {db,time,configure}=fixture();let now=time; const password=secret(), hash=await hashPassword(password),adminToken=secret(),csrf=secret();
  db.prepare("UPDATE accounts SET password_hash=? WHERE id='s'").run(hash);
  db.prepare("INSERT INTO accounts(id,username,password_hash,role,created_at) VALUES('a','admin',?,'admin',?)").run(hash,time);
  db.prepare("INSERT INTO admin_sessions VALUES(?,?,?,?,?)").run(digest(adminToken),'a',digest(csrf),time,time);
  const pool=new KeyPool(db,randomBytes(32));pool.save({name:'fixture',apiKey:'sk-'+secret(),workspaceId:'ws-fixture',capacity:5},time);
  const app=await createApp({db,keyPool:pool,origin:'https://test.invalid',now:()=>now});
  const admin={cookie:`tc_admin=${adminToken}`,origin:'https://test.invalid','x-teacher-cui-admin':'1','x-csrf-token':csrf};
  const qmeter=randomUUID(),meter=randomUUID();
  const body=(version='1.2.4',mid=meter)=>({username:'student',password,version,quotaReport:{meterId:qmeter,days:[{day:quotaDay(now),usedMs:0}]},...(version==='1.2.4'?{billingReport:{protocol:1,meterId:mid,slices:[]}}:{})});
  const post=(url:string,payload:unknown,token?:string)=>app.inject({method:'POST',url:'/api/v1/'+url,payload,headers:token?{authorization:`Bearer ${token}`}:{}});
  try {
    const legacy=await post('login',body('1.2.2'));assert.equal(legacy.statusCode,200);
    assert.throws(()=>configure(time+1),/billing_legacy_session/);
    await post('logout',{},legacy.json().token);configure(time+1);now+=100;
    const refused=await post('login',body('1.2.2'));assert.equal(refused.statusCode,426);assert.equal(refused.json().update.version,'1.2.4');
    const login=await post('login',body());assert.equal(login.statusCode,200);const token=login.json().token;
    assert.equal(login.json().billing.mode,'billing'); assert(!JSON.stringify(login.json().billing).includes('rate'));
    now+=1000; const heartbeat={...body(),billingReport:{protocol:1,meterId:meter,slices:[{seq:1,start:time+100,end:now}]},audioSources:'both',translating:true};
    const h=await post('heartbeat',heartbeat,token);assert.equal(h.statusCode,200);assert.equal(h.json().billing.period.usedMs,1000);
    const pending=await post('login',body('1.2.4',randomUUID()));assert.equal(pending.statusCode,409);
    assert.equal((await post('heartbeat',heartbeat,token)).statusCode,200);
    const taken=await post('takeover',{challenge:pending.json().challenge});assert.equal(taken.statusCode,200);
    assert.equal((await post('heartbeat',heartbeat,token)).statusCode,401);
    assert.equal((await app.inject({url:'/api/v1/admin/accounts/s/billing'})).statusCode,401);
    const change={action:'reset',mode:'billing',name:'new',rateCents:2000,expectedRevision:1,operationId:randomUUID(),confirm:true};
    const mutation=await app.inject({method:'POST',url:'/api/v1/admin/accounts/s/billing',headers:admin,payload:change});assert.equal(mutation.statusCode,200);
    assert.equal((await app.inject({method:'POST',url:'/api/v1/admin/accounts/s/billing',headers:{...admin,'x-csrf-token':'bad'},payload:change})).statusCode,403);
  } finally {await app.close();db.close();}
});

test("current cycle rate editing and total-hours cap auto-stop & recovery", async () => {
  const { db, time, configure, record } = fixture(); let now = time;
  const password = secret(), hash = await hashPassword(password);
  db.prepare("UPDATE accounts SET password_hash=? WHERE id='s'").run(hash);
  const pool = new KeyPool(db, randomBytes(32));
  pool.save({ name: "fixture", apiKey: "sk-" + secret(), workspaceId: "ws-fixture", capacity: 5 }, time);
  const app = await createApp({ db, keyPool: pool, origin: "https://test.invalid", now: () => now });
  const qmeter = randomUUID(), meter = randomUUID();
  const body = (slices: { seq: number; start: number; end: number }[] = []) => ({
    username: "student", password, version: "1.3.8",
    quotaReport: { meterId: qmeter, days: [{ day: quotaDay(now), usedMs: 0 }] },
    billingReport: { protocol: 1, meterId: meter, slices },
  });
  const post = (url: string, payload: unknown, token?: string) =>
    app.inject({ method: "POST", url: "/api/v1/" + url, payload, headers: token ? { authorization: `Bearer ${token}` } : {} });
  try {
    // 1. Start capped billing cycle with 1 hour (60 min) limit and ¥2.00/h.
    configure(time, { rateCents: 200, limitMinutes: 60, name: "60分测试包" });
    record(meter, [{ seq: 1, start: time, end: time + 1_800_000 }], time + 1_800_000);
    let view = billingAdmin(db, "s");
    assert.equal(view.cycles[0].rateCents, 200);
    assert.equal(view.cycles[0].amountCents, 100);
    assert.equal(view.cycles[0].limitMinutes, 60);
    assert.equal(view.cycles[0].remainingMs, 1_800_000);

    // 2. Edit current cycle unit price directly to ¥4.00/h without resetting cycle.
    configure(time + 1_800_001, { rateCents: 300, currentRateCents: 400, limitMinutes: 60 });
    view = billingAdmin(db, "s");
    assert.equal(view.cycles.length, 1);
    assert.equal(view.cycles[0].rateCents, 400);
    assert.equal(view.cycles[0].amountCents, 200);
    assert.equal(view.nextRateCents, 300);

    // 3. Log in and push usage over 60 minutes via heartbeat -> auto-disabled immediately.
    now = time + 1_800_002;
    const login = await post("login", body());
    assert.equal(login.statusCode, 200);
    const token = login.json().token;
    now = time + 3_600_002;
    const hit = await post("heartbeat", { ...body([{ seq: 2, start: time + 1_800_002, end: now }]), audioSources: "system", translating: true }, token);
    assert.equal(hit.statusCode, 403);
    assert.equal(hit.json().code, "account_disabled");
    assert.equal((db.prepare("SELECT disabled FROM accounts WHERE id='s'").get() as { disabled: number }).disabled, 1);
    assert.equal(billingAdmin(db, "s").capStopped, true);

    // 4. Raising limit to 2 hours (120 min) automatically re-enables the cap-stopped account.
    configure(now + 1000, { rateCents: 300, currentRateCents: 400, limitMinutes: 120 });
    assert.equal((db.prepare("SELECT disabled FROM accounts WHERE id='s'").get() as { disabled: number }).disabled, 0);
    assert.equal(billingAdmin(db, "s").capStopped, false);
    const relogin = await post("login", body());
    assert.equal(relogin.statusCode, 200);
  } finally { await app.close(); db.close(); }
});
