import {AsyncLocalStorage} from 'node:async_hooks';
export const sessionScope=new AsyncLocalStorage<string>();
export const activeSessionSQL=`SELECT id,csrf_token FROM sessions WHERE id=? AND expires_at>UTC_TIMESTAMP()
  AND last_seen>TIMESTAMPADD(MINUTE,-COALESCE((SELECT auto_lock_minutes FROM app_settings WHERE id=1),5),UTC_TIMESTAMP())`;
import mysql, { type PoolConnection } from 'mysql2/promise';
import { serverEnv } from '../config/env';
import { createPublicKey } from 'node:crypto';

// Optional out-of-band pin for MySQL RSA authentication on a trusted local network.
// Never request a key from an unauthenticated server.
function trustedServerKey(encoded: string | undefined) {
  if (encoded === undefined) return undefined;
  try {
    // Some MySQL public_key.pem files include one trailing NUL.
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) throw Error();
    const pem = bytes.toString('utf8').replace(/\0$/, '').trim();
    if (!/^-----BEGIN PUBLIC KEY-----[a-zA-Z0-9+/=\s]+-----END PUBLIC KEY-----$/.test(pem)) throw Error();
    const key = createPublicKey(pem);
    if (key.asymmetricKeyType !== 'rsa' || (key.asymmetricKeyDetails?.modulusLength ?? 0) < 2048) throw Error();
    return key;
  } catch {
    throw Error('Invalid DB_SERVER_PUBLIC_KEY_B64');
  }
}

export const pool = mysql.createPool({
  host: serverEnv.dbHost,
  port: serverEnv.dbPort,
  database: serverEnv.dbName,
  user: serverEnv.dbUser,
  password: serverEnv.dbPassword,
  serverPublicKey: trustedServerKey(process.env.DB_SERVER_PUBLIC_KEY_B64),
  allowPublicKeyRetrieval: false,
  connectionLimit: 10,
  waitForConnections: true,
  queueLimit: 0,
  charset: 'utf8mb4',
  timezone: 'Z',
});

export async function withTransaction<T>(
  fn: (connection: PoolConnection) => Promise<T>
): Promise<T> {
  const connection = await pool.getConnection();
  try {
    await connection.beginTransaction();
    const sid=sessionScope.getStore();
    if(sid){
      await connection.query('SELECT id FROM owner_security WHERE id=1 FOR UPDATE');
      const [rows]=await connection.execute<import('mysql2').RowDataPacket[]>(activeSessionSQL+' FOR UPDATE',[sid]);
      if(!rows.length)throw new Error('Inactive session');
    }
    const result = await fn(connection);
    await connection.commit();
    return result;
  } catch (error) {
    await connection.rollback();
    throw error;
  } finally {
    connection.release();
  }
}

export async function ensureSchema(): Promise<void> {
  const statements = [
    `CREATE TABLE IF NOT EXISTS aman_transfers (
  operation CHAR(36) PRIMARY KEY,
  session_id CHAR(64) NOT NULL,
  manifest TEXT NOT NULL,
  state ENUM('pending','committed','cancelled') NOT NULL,
  expires_at DATETIME NOT NULL,
  INDEX expiry (state,expires_at)
) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS aman_transfer_parts (
  operation CHAR(36) NOT NULL, seq INT UNSIGNED NOT NULL,
  payload LONGTEXT NOT NULL, PRIMARY KEY(operation,seq),
  FOREIGN KEY(operation) REFERENCES aman_transfers(operation) ON DELETE CASCADE
) ENGINE=InnoDB`,

    `CREATE TABLE IF NOT EXISTS aman_limits (
  bucket CHAR(64) PRIMARY KEY, hits INT UNSIGNED NOT NULL, until_ms BIGINT NOT NULL,
  next_ms BIGINT NOT NULL, INDEX expiry(until_ms)
) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS aman_migrations (
  operation_id CHAR(36) PRIMARY KEY, source_hash CHAR(64) NOT NULL, token_hash CHAR(64) NOT NULL,
  expires_at DATETIME NOT NULL, INDEX expiry(expires_at)
) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS aman_staging (
  operation_id CHAR(36) NOT NULL, seq INT UNSIGNED NOT NULL, payload LONGTEXT NOT NULL,
  PRIMARY KEY(operation_id,seq), FOREIGN KEY(operation_id) REFERENCES aman_migrations(operation_id) ON DELETE CASCADE
) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS aman_imports (
  fingerprint CHAR(64) PRIMARY KEY, created_at DATETIME NOT NULL
) ENGINE=InnoDB`,
    `CREATE TABLE IF NOT EXISTS owner_security (
      id TINYINT UNSIGNED NOT NULL,
      pin_salt VARCHAR(255) NOT NULL,
      pin_verifier TEXT NOT NULL,
      wrapped_master_key LONGTEXT NOT NULL,
      created_at DATETIME NOT NULL,
      updated_at DATETIME NOT NULL,
      PRIMARY KEY (id),
      CONSTRAINT one_owner CHECK (id = 1)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS categories (
      id CHAR(36) NOT NULL,
      name TEXT NOT NULL,
      created_at DATETIME NOT NULL,
      PRIMARY KEY (id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS vault_items (
      id CHAR(36) NOT NULL,
      title VARCHAR(255) NOT NULL,
      username TEXT NULL,
      email TEXT NULL,
      encrypted_password LONGTEXT NULL,
      encrypted_notes LONGTEXT NULL,
      urls_json LONGTEXT NULL,
      category_id CHAR(36) NULL,
      is_favorite BOOLEAN NOT NULL DEFAULT FALSE,
      encrypted_payload LONGTEXT NULL,
      created_at DATETIME NOT NULL,
      updated_at DATETIME NOT NULL,
      PRIMARY KEY (id),
      INDEX idx_vault_category (category_id),
      INDEX idx_vault_favorite (is_favorite),
      CONSTRAINT fk_vault_category
        FOREIGN KEY (category_id) REFERENCES categories(id)
        ON DELETE SET NULL
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS audit_events (
      id CHAR(36) NOT NULL,
      action VARCHAR(64) NOT NULL,
      summary VARCHAR(512) NOT NULL,
      created_at DATETIME NOT NULL,
      PRIMARY KEY (id),
      INDEX idx_audit_created (created_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS app_settings (
      id TINYINT UNSIGNED NOT NULL,
      auto_lock_minutes INT UNSIGNED NOT NULL DEFAULT 5,
      clipboard_clear_seconds INT UNSIGNED NOT NULL DEFAULT 20,
      updated_at DATETIME NOT NULL,
      PRIMARY KEY (id),
      CONSTRAINT one_settings_row CHECK (id = 1)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS sessions (
      id VARCHAR(128) NOT NULL,
      csrf_token VARCHAR(128) NOT NULL,
      last_seen DATETIME NOT NULL,
      expires_at DATETIME NOT NULL,
      created_at DATETIME NOT NULL,
      PRIMARY KEY (id),
      INDEX idx_sessions_expires (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS biometric_credentials (
      id CHAR(36) NOT NULL,
      owner_id TINYINT UNSIGNED NOT NULL DEFAULT 1,
      credential_id VARCHAR(512) NOT NULL,
      public_key LONGTEXT NOT NULL,
      sign_count BIGINT UNSIGNED NOT NULL DEFAULT 0,
      transports TEXT NULL,
      prf_input VARCHAR(255) NOT NULL,
      hkdf_salt VARCHAR(255) NOT NULL,
      wrapped_master_key LONGTEXT NOT NULL,
      device_type VARCHAR(32) NULL,
      backed_up BOOLEAN NOT NULL DEFAULT FALSE,
      created_at DATETIME NOT NULL,
      updated_at DATETIME NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uniq_biometric_credential_id (credential_id),
      INDEX idx_biometric_owner (owner_id)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
    `CREATE TABLE IF NOT EXISTS webauthn_challenges (
      id CHAR(36) NOT NULL,
      challenge VARCHAR(255) NOT NULL,
      operation ENUM('enroll', 'replace', 'authenticate') NOT NULL,
      session_id VARCHAR(128) NULL,
      prf_input VARCHAR(255) NULL,
      staged_credential_json LONGTEXT NULL,
      expires_at DATETIME NOT NULL,
      created_at DATETIME NOT NULL,
      PRIMARY KEY (id),
      UNIQUE KEY uniq_webauthn_challenge (challenge),
      INDEX idx_webauthn_expires (expires_at)
    ) ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_unicode_ci`,
  ];

  for (const sql of statements) {
    await pool.execute(sql);
  }
  const [columns]=await pool.query<import('mysql2').RowDataPacket[]>(
    "SELECT TABLE_NAME AS tbl,COLUMN_NAME AS col,DATA_TYPE AS kind FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=DATABASE() AND TABLE_NAME IN ('sessions','categories')");
  if(!columns.some(c=>c.tbl==='sessions' && c.col==='last_seen'))
    await pool.query('ALTER TABLE sessions ADD last_seen DATETIME NULL');
  if(columns.some(c=>c.tbl==='categories' && c.col==='name' && c.kind==='varchar'))
    await pool.query('ALTER TABLE categories MODIFY name TEXT NOT NULL');
}

export function toSqlDateTime(date = new Date()): string {
  return date.toISOString().slice(0, 19).replace('T', ' ');
}
