// Content-free source/frontend/native packaging check. No provider envelope is
// allowed in V1.2 installers. This is not a reverse-engineering guarantee.
import { createDecipheriv } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, lstatSync, readFileSync, readdirSync } from "node:fs";
import { join, resolve } from "node:path";

const envelope = JSON.parse(readFileSync(".private/teacher-cui.bundle.json", "utf8"));
const encrypted = Buffer.from(envelope.ciphertext, "base64");
const key = Buffer.from(envelope.key, "base64");
const decipher = createDecipheriv("aes-256-gcm", key, Buffer.from(envelope.nonce, "base64"));
decipher.setAAD(Buffer.from("local.teachercui.translate.dpapi.v1"));
decipher.setAuthTag(encrypted.subarray(-16));
const plain = Buffer.concat([decipher.update(encrypted.subarray(0, -16)), decipher.final()]);
const credentials = JSON.parse(plain);
let additional = [];
if (process.argv.includes("--stdin-pairs")) {
  try {
    const input = readFileSync(0, "utf8");
    if (Buffer.byteLength(input) > 16384) throw new Error();
    additional = JSON.parse(input);
    if (!Array.isArray(additional) || additional.some(pair => typeof pair.apiKey !== "string" || typeof pair.workspaceId !== "string")) throw new Error();
  } catch { throw new Error("Invalid private scanner input"); }
}
const needles = [credentials.apiKey, credentials.workspaceId, envelope.key,
  ...additional.flatMap(pair => [pair.apiKey, pair.workspaceId])]
  .flatMap(value => [Buffer.from(value), Buffer.from(value, "utf16le")]);
plain.fill(0); key.fill(0);
const files = new Set(execFileSync("git", ["ls-files", "-c", "-o", "--exclude-standard", "-z"])
  .toString("utf8").split("\0").filter(Boolean).map(file => resolve(file)));
function collect(directory) {
  if (!existsSync(directory)) return;
  const info = lstatSync(directory);
  if (info.isSymbolicLink()) return;
  if (info.isFile()) { files.add(resolve(directory)); return; }
  for (const entry of readdirSync(directory, { withFileTypes: true })) {
    const path = join(directory, entry.name);
    if (entry.isSymbolicLink()) continue;
    if (entry.isDirectory()) collect(path);
    else if (entry.isFile()) files.add(resolve(path));
  }
}
collect("dist");
for (const directory of process.argv.slice(2).filter(value => value !== "--stdin-pairs")) collect(directory);
let scanned = 0, leaks = 0;
for (const file of files) {
  if (!existsSync(file) || !lstatSync(file).isFile()) continue;
  const bytes = readFileSync(file);
  scanned++;
  if (needles.some(needle => bytes.includes(needle))) leaks++;
}
console.log(JSON.stringify({ scannedFiles: scanned, filesContainingPrivateValues: leaks,
  scope: "public-source-frontend-and-explicit-runtime-directories", binaryExtractionResistance: false }));
if (leaks) process.exitCode = 1;
