import { query } from "../db.js";
export async function getSetting(key, fallback = null) {
  const r = await query("SELECT value FROM app_settings WHERE key=$1", [key]);
  return r.rows[0]?.value ?? fallback;
}
export async function setSetting(key, value) {
  const r = await query(`INSERT INTO app_settings(key,value,updated_at) VALUES($1,$2,NOW()) ON CONFLICT(key) DO UPDATE SET value=EXCLUDED.value,updated_at=NOW() RETURNING key,value`, [key, JSON.stringify(value)]);
  return r.rows[0];
}
export async function allSettings() {
  const r = await query("SELECT key,value,updated_at FROM app_settings ORDER BY key");
  return Object.fromEntries(r.rows.map(x=>[x.key,x.value]));
}
