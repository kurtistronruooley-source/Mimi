// Encryption is packaging obfuscation, NOT protection against binary extraction.
import { createCipheriv, randomBytes } from 'node:crypto';
import { readFileSync, writeFileSync, mkdirSync, unlinkSync } from 'node:fs';
import { resolve } from 'node:path';
const directory = resolve('.private');
const input = resolve(directory, 'credentials-input.json');
const plain = readFileSync(input);
const values = JSON.parse(plain);
if (typeof values.apiKey !== 'string' || !values.apiKey.startsWith('sk-') ||
    typeof values.workspaceId !== 'string' || !/^[a-zA-Z0-9-]{1,63}$/.test(values.workspaceId)) {
  throw new Error('Invalid private credential input');
}
const key = randomBytes(32), nonce = randomBytes(12);
const cipher = createCipheriv('aes-256-gcm', key, nonce);
cipher.setAAD(Buffer.from('local.teachercui.translate.dpapi.v1'));
const ciphertext = Buffer.concat([cipher.update(plain), cipher.final(), cipher.getAuthTag()]);
mkdirSync(directory, { recursive: true });
writeFileSync(resolve(directory, 'teacher-cui.bundle.json'), JSON.stringify({
  key: key.toString('base64'), nonce: nonce.toString('base64'), ciphertext: ciphertext.toString('base64'),
}));
plain.fill(0); key.fill(0);
unlinkSync(input);
console.log('Encrypted native bundle prepared; plaintext input removed.');
