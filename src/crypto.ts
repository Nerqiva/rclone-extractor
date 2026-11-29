import {
  scryptSync,
  randomBytes,
  createCipheriv,
  createDecipheriv,
} from "node:crypto";
import { SECRET_KEY } from "./config";

const prefix = "enc:v1:";
const salt_len = 16;
const iv_len = 12;
const tag_len = 16;
const key_len = 32;

export function encryptionEnabled(): boolean {
  return SECRET_KEY.length > 0;
}

// One salt per stored secret. Deriving it again on every read costs ~23 ms,
// so keep a small bounded cache keyed by salt. A new salt still pays scrypt.
const derivedKeys = new Map<string, Buffer>();
const max_cached_keys = 16;

function deriveKey(salt: Buffer): Buffer {
  const cacheKey = salt.toString("hex");
  const cached = derivedKeys.get(cacheKey);
  if (cached) return cached;
  const key = scryptSync(SECRET_KEY, salt, key_len);
  if (derivedKeys.size >= max_cached_keys) {
    const oldest = derivedKeys.keys().next().value;
    if (oldest) derivedKeys.delete(oldest);
  }
  derivedKeys.set(cacheKey, key);
  return key;
}

export function encrypt(plain: string): string {
  if (!encryptionEnabled()) return plain;
  const salt = randomBytes(salt_len);
  const iv = randomBytes(iv_len);
  const key = deriveKey(salt);
  const cipher = createCipheriv("aes-256-gcm", key, iv);
  const ciphertext = Buffer.concat([
    cipher.update(plain, "utf8"),
    cipher.final(),
  ]);
  const tag = cipher.getAuthTag();
  const payload = Buffer.concat([salt, iv, tag, ciphertext]);
  return prefix + payload.toString("base64");
}

export function isEncrypted(value: string): boolean {
  return value.startsWith(prefix);
}

export function decrypt(stored: string): string | undefined {
  if (!isEncrypted(stored)) return stored;
  if (!encryptionEnabled()) return undefined;
  try {
    const payload = Buffer.from(stored.slice(prefix.length), "base64");
    const salt = payload.subarray(0, salt_len);
    const iv = payload.subarray(salt_len, salt_len + iv_len);
    const tag = payload.subarray(salt_len + iv_len, salt_len + iv_len + tag_len);
    const ciphertext = payload.subarray(salt_len + iv_len + tag_len);
    const key = deriveKey(salt);
    const decipher = createDecipheriv("aes-256-gcm", key, iv);
    decipher.setAuthTag(tag);
    const plain = Buffer.concat([
      decipher.update(ciphertext),
      decipher.final(),
    ]);
    return plain.toString("utf8");
  } catch {
    console.warn("decrypt failed: wrong SECRET_KEY or corrupted value");
    return undefined;
  }
}
