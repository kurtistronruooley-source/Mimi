import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { PoolError } from "./key-pool.js";
import type { Store } from "./store.js";

export type SpeechCredential = { key: string; region: string; version: number };
export class SpeechConfiguration {
  private master: Buffer;
  constructor(private db: Store, master: Buffer) { if (master.length !== 32) throw new PoolError("key_store_unavailable"); this.master = Buffer.from(master); }
  private read(): SpeechCredential | undefined {
    const row = this.db.prepare("SELECT encrypted,version FROM speech_configuration WHERE id=1").get() as { encrypted: string; version: number } | undefined;
    if (!row) return;
    let plain: Buffer | undefined;
    try {
      const bytes = Buffer.from(row.encrypted, "base64"), cipher = createDecipheriv("aes-256-gcm", this.master, bytes.subarray(0, 12));
      cipher.setAAD(Buffer.from(`speech:${row.version}`)); cipher.setAuthTag(bytes.subarray(-16));
      plain = Buffer.concat([cipher.update(bytes.subarray(12, -16)), cipher.final()]);
      const data = JSON.parse(plain.toString()) as SpeechCredential;
      if (!valid(data.key, data.region)) throw new Error();
      return { key: data.key, region: data.region, version: row.version };
    } catch { throw new PoolError("key_store_unavailable"); } finally { plain?.fill(0); }
  }
  status() { const c = this.read(); return { configured: !!c, region: c?.region ?? "", version: c?.version ?? 0, keyMask: c ? `${c.key.slice(0, 4)}••••••••${c.key.slice(-4)}` : "" }; }
  issue() { return this.read(); }
  save(key: unknown, region: unknown) {
    if (typeof key === "string") key = key.trim();
    if (typeof region === "string") region = region.trim().toLowerCase();
    if (!valid(key, region)) throw new PoolError("invalid_speech_configuration");
    return this.db.transaction(() => {
      const old = this.db.prepare("SELECT version FROM speech_configuration WHERE id=1").get() as { version: number } | undefined;
      const version = (old?.version ?? 0) + 1;
      const iv = randomBytes(12), cipher = createCipheriv("aes-256-gcm", this.master, iv), plain = Buffer.from(JSON.stringify({ key, region }));
      cipher.setAAD(Buffer.from(`speech:${version}`));
      try {
        const encrypted = Buffer.concat([iv, cipher.update(plain), cipher.final(), cipher.getAuthTag()]).toString("base64");
        this.db.prepare("INSERT INTO speech_configuration(id,encrypted,version) VALUES(1,?,?) ON CONFLICT(id) DO UPDATE SET encrypted=excluded.encrypted,version=excluded.version").run(encrypted, version);
      } finally { plain.fill(0); }
      return this.status();
    }).immediate();
  }
}
function valid(key: unknown, region: unknown): key is string { return typeof key === "string" && /^[A-Za-z0-9]{32,128}$/.test(key) && typeof region === "string" && /^[a-z0-9]{2,32}$/.test(region); }
