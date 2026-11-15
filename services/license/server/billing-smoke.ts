// Explicit deployed HTTPS protocol check, not native/audio or billing evidence.
// Run inside Docker only: never open the live Docker SQLite file from Windows.
import { randomUUID } from "node:crypto";
import { setTimeout as delay } from "node:timers/promises";
import { billingAdmin, changeBilling } from "./billing.js";
import { quotaDay } from "./quota.js";
import { digest, hashPassword, openStore, revoke, secret } from "./store.js";
if (process.argv[2] !== "--run" || process.platform === "win32") throw new Error("Explicit container-only --run required");
const db = openStore("/data/authorization.sqlite");
const id = randomUUID(), username = `billingqa_${id.slice(0,8)}`, password = secret(), meterId = randomUUID(), qmeter = randomUUID();
const hashes: string[] = [];
const check = (value: unknown, label: string) => { if (!value) throw new Error(label); };
async function post(path: string, body: unknown, token?: string) {
  const r = await fetch(`https://zhushou.aiemail.xin/api/v1/${path}`, { method: "POST", redirect: "error", signal: AbortSignal.timeout(20_000), headers: { "content-type": "application/json", ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
  const data = r.status === 204 ? {} : await r.json();
  if (typeof data.token === "string") hashes.push(digest(data.token));
  return { status: r.status, data, noStore: r.headers.get("cache-control")?.includes("no-store") };
}
try {
  db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,created_at) VALUES(?,?,?,'student',?,?)").run(id,username,await hashPassword(password),Date.now()+300_000,Date.now());
  changeBilling(db,id,{action:"configure",mode:"billing",rateCents:200,name:"HTTPS QA",expectedRevision:0,operationId:randomUUID(),confirm:true},Date.now(),"operator-smoke","local");
  const loginBody = { username,password,version:"1.2.4",quotaReport:{meterId:qmeter,days:[{day:quotaDay(Date.now()),usedMs:0}]},billingReport:{protocol:1,meterId,slices:[]} };
  const old = await post("login",{username,password,version:"1.2.2",quotaReport:loginBody.quotaReport});
  check(old.status===426 && old.data.update?.version==="1.2.4","billing legacy upgrade gate");
  const login = await post("login",loginBody);
  check(login.status===200 && login.noStore && login.data.billing?.mode==="billing","HTTPS billing login");
  const token = login.data.token as string;
  check(!/rate|amount|price/i.test(JSON.stringify(login.data.billing)),"client price leak");
  const start = Date.now(); await delay(1000);
  const resetAt = Date.now();
  const operation = {action:"reset",mode:"billing",rateCents:200,name:"HTTPS QA next",expectedRevision:1,operationId:randomUUID(),confirm:true};
  changeBilling(db,id,operation,resetAt,"operator-smoke","local");
  changeBilling(db,id,operation,resetAt+1,"operator-smoke","local");
  await delay(1000); const end = Date.now();
  // Deliberately withheld across the reset, then repeated: synthetic protocol
  // interval over real elapsed time, no claim that audio actually ran.
  const heartbeat = {...loginBody,translating:false,audioSources:"none",billingReport:{protocol:1,meterId,slices:[{seq:1,start,end}]}};
  const first = await post("heartbeat",heartbeat,token), repeated = await post("heartbeat",heartbeat,token);
  check(first.status===200 && repeated.status===200 && repeated.data.billing.ackSeq===1,"HTTPS receipt/dedup");
  const cycles = billingAdmin(db,id).cycles;
  check(cycles.length===2 && cycles.find(c=>c.endedAt!==null)?.usedMs===resetAt-start && cycles.find(c=>c.endedAt===null)?.usedMs===end-resetAt,"late report reset split");
  check(billingAdmin(db,id).changes.some(c=>(c as {action:string}).action==="late_report"),"late correction history");
  check((await post("logout",heartbeat,token)).status===204,"HTTPS logout");
  console.log("PASS: deployed HTTPS billing login, old-client gate, no client prices, withheld interval across reset, duplicate reset/report, correction history, logout. No audio or model calls; not two-PC/native acceptance.");
} finally {
  db.transaction(()=>{
    revoke(db,id);
    for(const table of ["billing_slices","billing_cycles","billing_acks","billing_operations","billing_changes","billing_settings","quota_meters","usage_daily","audit"]) db.prepare(`DELETE FROM ${table} WHERE user_id=?`).run(id);
    db.prepare("DELETE FROM activity_log WHERE actor_id=? OR target_id=? OR attempted_name=?").run(id,id,username);
    db.prepare("DELETE FROM accounts WHERE id=?").run(id);
    db.prepare("DELETE FROM rate_limits WHERE bucket=?").run(`account:${digest(username)}`);
    for(const hash of hashes) db.prepare("DELETE FROM revocations WHERE token_hash=?").run(hash);
  }).immediate();
  db.close(); console.log("Temporary billing QA account and its records removed; formal accounts unchanged.");
}
