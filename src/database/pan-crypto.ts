import {
  createCipheriv,
  createDecipheriv,
  createHmac,
  randomBytes,
} from 'node:crypto';

function getEncryptionKey(): Buffer {
  const configured = process.env.PTERP_PAN_ENCRYPTION_KEY;
  if (!configured) {
    throw new Error(
      'PTERP_PAN_ENCRYPTION_KEY is required for encrypted private-value storage.',
    );
  }
  const key = Buffer.from(configured, 'base64');
  if (key.length !== 32) {
    throw new Error(
      'PTERP_PAN_ENCRYPTION_KEY must be a base64-encoded 32-byte key.',
    );
  }
  return key;
}

export function fingerprintPan(pan: string): string {
  return createHmac('sha256', getEncryptionKey())
    .update(pan.trim().toUpperCase())
    .digest('hex');
}

export function encryptPrivateValue(value: string): string {
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', getEncryptionKey(), iv);
  const ciphertext = Buffer.concat([
    cipher.update(value, 'utf8'),
    cipher.final(),
  ]);
  return `enc:v1:${iv.toString('base64')}:${cipher.getAuthTag().toString('base64')}:${ciphertext.toString('base64')}`;
}

export function decryptPrivateValue(encryptedValue: string): string {
  const parts = encryptedValue.split(':');
  const [ivValue, tagValue, ciphertextValue] = parts.slice(2);
  if (
    parts[1] !== 'v1' ||
    !ivValue ||
    !tagValue ||
    !ciphertextValue
  ) {
    throw new Error(
      'Stored private value uses an unsupported encryption format.',
    );
  }
  const decipher = createDecipheriv(
    'aes-256-gcm',
    getEncryptionKey(),
    Buffer.from(ivValue, 'base64'),
  );
  decipher.setAuthTag(Buffer.from(tagValue, 'base64'));
  return Buffer.concat([
    decipher.update(Buffer.from(ciphertextValue, 'base64')),
    decipher.final(),
  ]).toString('utf8');
}

export function encryptPan(pan: string): string {
  return encryptPrivateValue(pan.trim().toUpperCase());
}

export function decryptPan(value: string): string {
  return decryptPrivateValue(value);
}
