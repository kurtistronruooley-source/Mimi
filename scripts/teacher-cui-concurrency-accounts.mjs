// Operator-only disposable clients for the explicitly authorized concurrency run.
// Credentials travel over stdin/in memory only. Never print returned bodies.
import { spawnSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { writeFileSync } from 'node:fs';

export const scopedOperatorSource = `
import {openStore,hashPassword,revoke,digest} from './dist/server/store.js';
const input=JSON.parse(await new Promise(resolve=>{let data='';process.stdin.on('data',c=>data+=c);process.stdin.on('end',()=>resolve(data));}));
if(![5,20].includes(input.accounts.length) || input.accounts.some(a=>!new RegExp('^qa'+input.accounts.length+'_[a-f0-9]{12}$').test(a.username)||!/^[a-f0-9-]{36}$/.test(a.id))) throw new Error('Invalid scoped test accounts');
const db=openStore('/data/authorization.sqlite');
try {
 if(input.mode==='create') {
  const hashes=[];
  for(const a of input.accounts) hashes.push(await hashPassword(a.password));
  db.transaction(()=>input.accounts.forEach((a,i)=>db.prepare("INSERT INTO accounts(id,username,password_hash,role,expires_at,disabled,created_at) VALUES(?,?,?,'student',?,0,?)").run(a.id,a.username,hashes[i],Date.now()+600000,Date.now()))).immediate();
 } else if(input.mode==='cleanup') {
  db.transaction(()=>{for(const a of input.accounts){
   const row=db.prepare("SELECT id FROM accounts WHERE id=? AND username=? AND role='student'").get(a.id,a.username);
   if(!row) continue;
   const hashes=db.prepare('SELECT token_hash FROM sessions WHERE user_id=?').all(a.id);
   revoke(db,a.id);
   for(const table of ['audit','usage_daily']) db.prepare('DELETE FROM '+table+' WHERE user_id=?').run(a.id);
   db.prepare('DELETE FROM accounts WHERE id=? AND username=?').run(a.id,a.username);
   db.prepare('DELETE FROM rate_limits WHERE bucket=?').run('account:'+digest(a.username));
   for(const h of hashes) db.prepare('DELETE FROM revocations WHERE token_hash=?').run(h.token_hash);
  }}).immediate();
 } else if(input.mode!=='status') throw new Error('Unknown scoped operation');
 let accounts=0,sessions=0,online=0;
 for(const a of input.accounts){
  accounts+=db.prepare('SELECT count(*) n FROM accounts WHERE id=? AND username=?').get(a.id,a.username).n;
  const session=db.prepare('SELECT last_seen FROM sessions WHERE user_id=?').get(a.id);
  if(session){sessions++;if(Date.now()-session.last_seen<75000)online++;}
 }
 console.log(JSON.stringify({accounts,sessions,online}));
} finally {db.close();}
`;

export async function withFiveLoggedInClients(run) {
  return withLoggedInClients(5, run);
}

export async function withLoggedInClients(count, run, { allowPartial = false } = {}) {
  if (![5, 20].includes(count)) throw new Error('unsupported_test_client_count');
  const accounts = Array.from({ length: count }, () => ({ id: randomUUID(), username: `qa${count}_${randomBytes(6).toString('hex')}`, password: randomBytes(24).toString('base64url'), token: null }));
  const report = { createdAt: new Date().toISOString(), simulatedDesktopWindows: false, actualHttpsLogins: true, clientCount: count, logins: [], heartbeats: [], onlineChecks: [], cleanup: null };
  const scoped = mode => {
    const child = spawnSync('docker', ['exec', '-i', 'teacher-cui-authorization', 'node', '--input-type=module', '-e', scopedOperatorSource], {
      input: JSON.stringify({ mode, accounts }), encoding: 'utf8', timeout: 20000, windowsHide: true,
    });
    if (child.error || child.status !== 0) throw new Error(`scoped_${mode}_failed`);
    return JSON.parse(child.stdout);
  };
  const request = async (path, body, token) => {
    const started = performance.now();
    let status = 0;
    try {
      const response = await fetch(`https://zhushou.aiemail.xin/api/v1/${path}`, { method: 'POST', signal: AbortSignal.timeout(12000), redirect: 'error', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) });
      status = response.status;
      const data = response.status === 204 ? {} : await response.json();
      return { status, ms: Math.round(performance.now() - started), data, errorCategory: null };
    } catch (error) {
      const code = error?.cause?.code;
      const errorCategory = status ? 'invalid_response_body' : error?.name === 'TimeoutError' ? 'request_timeout' :
        ['ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOTFOUND', 'UND_ERR_SOCKET', 'UND_ERR_CONNECT_TIMEOUT'].includes(code) ? code : 'request_failed';
      return { status, ms: Math.round(performance.now() - started), data: {}, errorCategory };
    }
  };
  try {
    scoped('create');
    const logins = await Promise.all(accounts.map(async (account, index) => {
      const result = await request('login', { username: account.username, password: account.password, version: '1.1.2' });
      account.token = typeof result.data.token === 'string' ? result.data.token : null;
      report.logins.push({ client: index + 1, status: result.status, ms: result.ms, errorCategory: result.errorCategory });
      account.password = ''; return result.status === 200 && account.token !== null;
    }));
    const activeAccounts = accounts.filter((_, index) => logins[index]);
    report.loggedInClientCount = activeAccounts.length;
    report.partialLoginsAllowed = allowPartial;
    if (!activeAccounts.length || (!allowPartial && !logins.every(Boolean))) throw new Error('test_client_login_failed');
    console.log(JSON.stringify({ requestedClients: count, loggedInClients: activeAccounts.length }));
    const clients = {
      count: activeAccounts.length,
      async heartbeat(translating) {
        const results = await Promise.all(activeAccounts.map(async (account) => {
          const result = await request('heartbeat', { translating, audioSources: translating ? 'microphone' : 'none' }, account.token);
          report.heartbeats.push({ client: accounts.indexOf(account) + 1, status: result.status, ms: result.ms, translating, errorCategory: result.errorCategory });
          return result.status === 200;
        }));
        const status = scoped('status'); report.onlineChecks.push(status);
        return results.every(Boolean) && status.sessions >= activeAccounts.length && status.online >= activeAccounts.length;
      },
      report,
    };
    return await run(clients);
  } finally {
    await Promise.all(accounts.filter(a => a.token).map(a => request('logout', {}, a.token)));
    report.cleanup = scoped('cleanup');
    // Persist safe evidence even when login fails before the provider run starts.
    const reportPath = `.private/teacher-cui-authorization-concurrency-${Date.now()}.json`;
    writeFileSync(reportPath, JSON.stringify(report, null, 2));
    console.log(JSON.stringify({ authorizationReportPath: reportPath }));
    console.log(JSON.stringify({ authorizationClientReport: report }));
    accounts.forEach(a => { a.password = ''; a.token = null; });
    if (report.cleanup.accounts !== 0 || report.cleanup.sessions !== 0) throw new Error('test_client_cleanup_incomplete');
  }
}
