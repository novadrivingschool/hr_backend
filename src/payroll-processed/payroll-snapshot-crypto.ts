import { createCipheriv, createDecipheriv, randomBytes } from 'crypto';
import { InternalServerErrorException } from '@nestjs/common';

/**
 * AES-256-GCM para el PDF de payroll guardado al "Procesar".
 * Llave: env PAYROLL_SNAPSHOT_KEY = 32 bytes en base64 (o 64 hex). Generar con:
 *   openssl rand -base64 32
 * Formato del blob: iv(12) | authTag(16) | ciphertext. `aad` ata el blob a su
 * registro (company|employee|rango) para que no se pueda mover entre registros.
 * Falla cerrado: sin llave válida NUNCA se guarda ni se lee nada.
 */
function loadKey(): Buffer {
  const raw = (process.env.PAYROLL_SNAPSHOT_KEY ?? '').trim();
  if (!raw) {
    throw new InternalServerErrorException('PAYROLL_SNAPSHOT_KEY no está configurada en hr_backend.');
  }
  const key = /^[0-9a-fA-F]{64}$/.test(raw) ? Buffer.from(raw, 'hex') : Buffer.from(raw, 'base64');
  if (key.length !== 32) {
    throw new InternalServerErrorException('PAYROLL_SNAPSHOT_KEY debe ser de 32 bytes (base64 o 64 hex).');
  }
  return key;
}

export function encryptSnapshot(plain: Buffer, aad: string): Buffer {
  const key = loadKey();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(Buffer.from(aad, 'utf8'));
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, cipher.getAuthTag(), enc]);
}

export function decryptSnapshot(blob: Buffer, aad: string): Buffer {
  const key = loadKey();
  if (!blob || blob.length < 29) {
    throw new InternalServerErrorException('Snapshot de payroll corrupto.');
  }
  try {
    const decipher = createDecipheriv('aes-256-gcm', key, blob.subarray(0, 12));
    decipher.setAAD(Buffer.from(aad, 'utf8'));
    decipher.setAuthTag(blob.subarray(12, 28));
    return Buffer.concat([decipher.update(blob.subarray(28)), decipher.final()]);
  } catch {
    throw new InternalServerErrorException('No se pudo descifrar el snapshot de payroll (llave incorrecta o dato alterado).');
  }
}
