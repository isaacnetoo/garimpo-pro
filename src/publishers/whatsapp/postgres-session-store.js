import { createCipheriv, createDecipheriv, createHash, randomBytes } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { query } from '../../db.js';

// Store do RemoteAuth (whatsapp-web.js) gravando o zip da sessão no Postgres
// existente. É o que faz a sessão sobreviver a restart/deploy/spin-down no
// Render free, onde o filesystem é efêmero e não há Persistent Disk.
//
// Interface exigida pelo RemoteAuth: sessionExists/save/extract/delete,
// recebendo { session } (e { session, path } no extract). O RemoteAuth
// comprime a sessão para `<dataPath>/<session>.zip` antes de chamar save(),
// por isso o store precisa conhecer o mesmo dataPath.
//
// Segurança: o zip contém a sessão autenticada do WhatsApp (equivale a estar
// logado). Se houver segredo (WHATSAPP_SESSION_ENCRYPTION_KEY ou, na falta,
// ADMIN_PASSWORD), o arquivo é criptografado com AES-256-GCM antes de ir pro
// banco. Trocar o segredo invalida o backup (será preciso ler o QR de novo).
const MAGIC = Buffer.from('GPWA1');
const SESSION_NAME_RE = /^[-_\w]+$/;

export function encryptSessionArchive(buffer, secret) {
  if (!secret) return buffer;
  const key = createHash('sha256').update(String(secret)).digest();
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  const ciphertext = Buffer.concat([cipher.update(buffer), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), ciphertext]);
}

export function decryptSessionArchive(buffer, secret) {
  if (!buffer.subarray(0, MAGIC.length).equals(MAGIC)) return buffer;
  if (!secret) {
    throw new Error('Sessão do WhatsApp no banco está criptografada, mas nenhum segredo está configurado (WHATSAPP_SESSION_ENCRYPTION_KEY/ADMIN_PASSWORD).');
  }
  const key = createHash('sha256').update(String(secret)).digest();
  const iv = buffer.subarray(MAGIC.length, MAGIC.length + 12);
  const tag = buffer.subarray(MAGIC.length + 12, MAGIC.length + 28);
  const ciphertext = buffer.subarray(MAGIC.length + 28);
  const decipher = createDecipheriv('aes-256-gcm', key, iv);
  decipher.setAuthTag(tag);
  try {
    return Buffer.concat([decipher.update(ciphertext), decipher.final()]);
  } catch {
    throw new Error('Não foi possível descriptografar a sessão do WhatsApp salva no banco (segredo trocado?). Será preciso ler o QR Code novamente.');
  }
}

export class PostgresWhatsAppSessionStore {
  constructor({ dataPath, queryFn = query, encryptionSecret } = {}) {
    if (!dataPath) throw new Error('PostgresWhatsAppSessionStore requer dataPath.');
    this.dataPath = dataPath;
    this.query = queryFn;
    this.encryptionSecret = encryptionSecret
      ?? process.env.WHATSAPP_SESSION_ENCRYPTION_KEY
      ?? process.env.ADMIN_PASSWORD
      ?? null;
    this.ensured = null;
  }

  async ensureTable() {
    if (!this.ensured) {
      this.ensured = this.query(`CREATE TABLE IF NOT EXISTS whatsapp_sessions (
        session_name TEXT PRIMARY KEY,
        archive BYTEA NOT NULL,
        size_bytes BIGINT NOT NULL,
        encrypted BOOLEAN NOT NULL DEFAULT FALSE,
        updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
      )`).catch(error => {
        this.ensured = null;
        throw error;
      });
    }
    return this.ensured;
  }

  validateSession(session) {
    if (!SESSION_NAME_RE.test(String(session || ''))) {
      throw new Error(`Nome de sessão WhatsApp inválido: ${session}`);
    }
    return String(session);
  }

  async sessionExists({ session }) {
    await this.ensureTable();
    const result = await this.query(
      'SELECT 1 FROM whatsapp_sessions WHERE session_name=$1',
      [this.validateSession(session)]
    );
    return result.rowCount > 0;
  }

  async save({ session }) {
    const name = this.validateSession(session);
    const zipPath = resolve(this.dataPath, `${name}.zip`);
    const archive = await readFile(zipPath);
    await this.ensureTable();
    const stored = encryptSessionArchive(archive, this.encryptionSecret);
    await this.query(
      `INSERT INTO whatsapp_sessions(session_name, archive, size_bytes, encrypted, updated_at)
       VALUES($1,$2,$3,$4,NOW())
       ON CONFLICT(session_name) DO UPDATE
         SET archive=EXCLUDED.archive, size_bytes=EXCLUDED.size_bytes,
             encrypted=EXCLUDED.encrypted, updated_at=NOW()`,
      [name, stored, archive.length, Boolean(this.encryptionSecret)]
    );
    console.log(`[WhatsApp] Sessão salva no Postgres (${(archive.length / 1024 / 1024).toFixed(2)} MB${this.encryptionSecret ? ', criptografada' : ''}).`);
  }

  async extract({ session, path }) {
    const name = this.validateSession(session);
    await this.ensureTable();
    const result = await this.query(
      'SELECT archive FROM whatsapp_sessions WHERE session_name=$1',
      [name]
    );
    if (!result.rowCount) throw new Error(`Sessão ${name} não encontrada no Postgres.`);
    const archive = decryptSessionArchive(result.rows[0].archive, this.encryptionSecret);
    await mkdir(dirname(path), { recursive: true });
    await writeFile(path, archive);
  }

  async delete({ session }) {
    await this.ensureTable();
    await this.query(
      'DELETE FROM whatsapp_sessions WHERE session_name=$1',
      [this.validateSession(session)]
    );
  }

  async metadata(session) {
    await this.ensureTable();
    const result = await this.query(
      'SELECT size_bytes, encrypted, updated_at FROM whatsapp_sessions WHERE session_name=$1',
      [this.validateSession(session)]
    );
    if (!result.rowCount) return null;
    const row = result.rows[0];
    return {
      sizeBytes: Number(row.size_bytes),
      encrypted: row.encrypted,
      updatedAt: row.updated_at instanceof Date ? row.updated_at.toISOString() : row.updated_at
    };
  }
}
