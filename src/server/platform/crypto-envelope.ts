import crypto from 'node:crypto';

const CIPHER_ALGO = 'aes-256-gcm';
const IV_BYTES = 12;
const VERSION_PREFIX = 'v1';

function deriveAes256Key(masterKey: string): Buffer {
  const trimmed = masterKey.trim();
  if (Buffer.byteLength(trimmed, 'utf8') < 32) {
    throw new Error('APP_ENCRYPTION_KEY must be at least 32 bytes.');
  }
  if (/^[0-9a-f]{64}$/i.test(trimmed)) {
    return Buffer.from(trimmed, 'hex');
  }
  return crypto.createHash('sha256').update(trimmed, 'utf8').digest();
}

/**
 * Encrypts sensitive PII (such as beneficiary bank account numbers) using AES-256-GCM
 * with a per-row CSPRNG 96-bit nonce and Authenticated Associated Data (AAD) binding the
 * ciphertext to a specific tenant and row ID.
 */
export function encryptSensitiveValue(
  plaintext: string,
  masterKey: string,
  aad: string
): string {
  const key = deriveAes256Key(masterKey);
  const iv = crypto.randomBytes(IV_BYTES);
  const cipher = crypto.createCipheriv(CIPHER_ALGO, key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const encrypted = Buffer.concat([
    cipher.update(plaintext, 'utf8'),
    cipher.final(),
  ]);
  const authTag = cipher.getAuthTag();
  return `${VERSION_PREFIX}:${iv.toString('hex')}:${authTag.toString('hex')}:${encrypted.toString('hex')}`;
}

/**
 * Decrypts AES-256-GCM envelope ciphertext and verifies both the authentication tag and
 * the tenant/row AAD binding. Throws if tampered or decrypted under a different AAD/key.
 */
export function decryptSensitiveValue(
  ciphertext: string,
  masterKey: string,
  aad: string
): string {
  const parts = ciphertext.split(':');
  if (parts.length !== 4 || parts[0] !== VERSION_PREFIX) {
    throw new Error('Malformed encrypted envelope format.');
  }
  const [, ivHex, tagHex, dataHex] = parts;
  const key = deriveAes256Key(masterKey);
  const iv = Buffer.from(ivHex ?? '', 'hex');
  const authTag = Buffer.from(tagHex ?? '', 'hex');
  const encrypted = Buffer.from(dataHex ?? '', 'hex');

  if (iv.length !== IV_BYTES || authTag.length !== 16) {
    throw new Error('Invalid AES-256-GCM envelope parameters.');
  }

  const decipher = crypto.createDecipheriv(CIPHER_ALGO, key, iv);
  decipher.setAAD(Buffer.from(aad, 'utf8'));
  decipher.setAuthTag(authTag);
  const decrypted = Buffer.concat([
    decipher.update(encrypted),
    decipher.final(),
  ]);
  return decrypted.toString('utf8');
}

/**
 * Computes a keyed HMAC-SHA256 blind index so duplicate bank accounts can be detected
 * without storing plaintext or decrypting other rows.
 */
export function computeSensitiveBlindIndex(
  normalizedValue: string,
  masterKey: string
): string {
  const key = deriveAes256Key(masterKey);
  return crypto
    .createHmac('sha256', key)
    .update(`blind-index:v1:${normalizedValue}`)
    .digest('hex');
}
