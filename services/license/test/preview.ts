// Disposable, loopback-only UI preview. Not copied into the deployment image.
import { resolve } from "node:path";
import { createApp } from "../server/app.js";
import { digest, hashPassword, openStore, secret } from "../server/store.js";
import { KeyPool } from "../server/key-pool.js";
import { randomBytes } from "node:crypto";
import { changeBilling, recordBilling } from "../server/billing.js";
import { randomUUID } from "node:crypto";
const db = openStore(":memory:"), now = Date.now();
const admin = "preview-admin", token = secret();
db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,disabled,created_at) VALUES(?,?,?,'admin',NULL,0,?)").run(admin, "界面预览", await hashPassword(secret()), now);
db.prepare("INSERT INTO admin_sessions VALUES(?,?,?,?,?)").run(digest(token), admin, digest(secret()), now, now);
for (let n = 1; n <= 3; n++) {
  const id = `preview-${n}`;
  db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,disabled,created_at,owner_name) VALUES(?,?,?,'student',?,0,?,?)").run(id, `student-${n.toString().padStart(2, "0")}`, await hashPassword(secret()), now + n * 86400_000, now, n === 1 ? "张同学" : "");
  db.prepare("INSERT INTO audit VALUES(?,?,?,?,'192.0.2.15')").run(`event-${n}`, id, "login", now - n * 3600_000);
  if (n === 1) for (let i = 1; i <= 40; i++) db.prepare("INSERT INTO audit VALUES(?,?,?,?,'192.0.2.15')").run(`history-${i}`, id, "login", now - (i + 1) * 3600_000);
  if (n === 1) db.prepare("INSERT INTO sessions(token_hash,user_id,last_seen,created_at,ip,version,audio_sources,translating) VALUES(?,?,?,?,?,?,?,?)").run(digest(secret()), id, now, now, "192.0.2.15", "1.1.0", "both", 1);
  db.prepare("INSERT INTO usage_daily VALUES(?,?,?,?)").run(id, new Date(now + 8 * 3600_000).toISOString().slice(0,10), n * 7200, n * 3600);
}
const app = await createApp({ db, keyPool: new KeyPool(db, randomBytes(32)), origin: "http://127.0.0.1:18461", webRoot: resolve("dist/web") });
db.prepare("INSERT INTO releases VALUES('1.2.4',?,2048,?)").run('a'.repeat(64),now);
changeBilling(db,'preview-2',{action:'configure',mode:'billing',rateCents:1800,name:'11月陪跑',operationId:randomUUID(),expectedRevision:0,confirm:true},now-3600_000,admin,'127.0.0.1');
recordBilling(db,'preview-2',{protocol:1,meterId:randomUUID(),slices:[{seq:1,start:now-1800_000,end:now}]},now);
app.get("/preview", async (_request, reply) => { reply.setCookie("tc_admin", token, { path: "/api/v1/admin", httpOnly: true, sameSite: "strict" }); return reply.redirect("/admin/"); });
await app.listen({ host: "127.0.0.1", port: 18461 });
console.log("Loopback-only disposable admin preview ready; no real accounts or provider traffic.");
