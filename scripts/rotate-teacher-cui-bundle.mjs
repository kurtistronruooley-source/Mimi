// Re-seal an existing native bundle with a private replacement key, without
// logging either credential or creating a plaintext workspace/config file.
import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { existsSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
const inputPath = ".private/teacher-cui-key-replacement.json";
const bundlePath = ".private/teacher-cui.bundle.json";
const temporaryPath = ".private/.teacher-cui.bundle.next";
const aad = Buffer.from("local.teachercui.translate.dpapi.v1");
let input, oldKey, oldPlain, nextPlain, nextKey;
try {
  input = readFileSync(inputPath);
  const replacement = JSON.parse(input).apiKey;
  if (typeof replacement !== "string" || !/^sk-[A-Za-z0-9._-]+$/.test(replacement)) throw new Error();
  const previous = JSON.parse(readFileSync(bundlePath, "utf8"));
  oldKey = Buffer.from(previous.key, "base64");
  const encrypted = Buffer.from(previous.ciphertext, "base64");
  const decrypt = createDecipheriv("aes-256-gcm", oldKey, Buffer.from(previous.nonce, "base64"));
  decrypt.setAAD(aad); decrypt.setAuthTag(encrypted.subarray(-16));
  oldPlain = Buffer.concat([decrypt.update(encrypted.subarray(0, -16)), decrypt.final()]);
  const values = JSON.parse(oldPlain);
  const workspace = values.workspaceId;
  if (typeof workspace !== "string" || !workspace) throw new Error();
  values.apiKey = replacement;
  nextPlain = Buffer.from(JSON.stringify(values)); nextKey = randomBytes(32);
  const nonce = randomBytes(12), cipher = createCipheriv("aes-256-gcm", nextKey, nonce);
  cipher.setAAD(aad);
  const ciphertext = Buffer.concat([cipher.update(nextPlain), cipher.final(), cipher.getAuthTag()]);
  const verify = createDecipheriv("aes-256-gcm", nextKey, nonce);
  verify.setAAD(aad); verify.setAuthTag(ciphertext.subarray(-16));
  const verifiedPlain = Buffer.concat([verify.update(ciphertext.subarray(0, -16)), verify.final()]);
  const verified = JSON.parse(verifiedPlain); verifiedPlain.fill(0);
  if (verified.apiKey !== replacement || verified.workspaceId !== workspace) throw new Error();
  writeFileSync(temporaryPath, JSON.stringify({ key: nextKey.toString("base64"),
    nonce: nonce.toString("base64"), ciphertext: ciphertext.toString("base64") }), { flag: "wx" });
  renameSync(temporaryPath, bundlePath);
  console.log("Native bundle key replaced; workspace preserved. No network request made.");
} catch {
  console.error("Private bundle replacement failed; inspect local inputs without sharing them.");
  process.exitCode = 1;
} finally {
  for (const buffer of [input, oldKey, oldPlain, nextPlain, nextKey]) buffer?.fill(0);
  if (existsSync(inputPath)) unlinkSync(inputPath);
  if (existsSync(temporaryPath)) unlinkSync(temporaryPath);
}
