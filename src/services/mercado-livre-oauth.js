import { randomBytes, createHash } from "node:crypto";
import { query } from "../db.js";

const AUTHORIZATION_URL = "https://auth.mercadolivre.com.br/authorization";
const TOKEN_URL = "https://api.mercadolibre.com/oauth/token";

function getClientId() {
  return String(process.env.MELI_CLIENT_ID || process.env.MELI_APP_ID || "").trim();
}
function getClientSecret() {
  return String(process.env.MELI_CLIENT_SECRET || process.env.MELI_APP_SECRET || "").trim();
}
export function getMercadoLivreRedirectUri() {
  const uri = String(process.env.MELI_REDIRECT_URI || "").trim();
  if (!uri) throw new Error("Configure MELI_REDIRECT_URI com a URL exata cadastrada no DevCenter.");
  const parsed = new URL(uri);
  if (parsed.protocol !== "https:" || parsed.search || parsed.hash) {
    throw new Error("MELI_REDIRECT_URI deve ser uma URL HTTPS fixa, sem query string ou fragmento.");
  }
  return uri;
}
function requireAppCredentials() {
  const clientId = getClientId();
  const clientSecret = getClientSecret();
  if (!clientId || !clientSecret) throw new Error("Configure MELI_CLIENT_ID e MELI_CLIENT_SECRET no ambiente do serviço.");
  return { clientId, clientSecret };
}

export async function createMercadoLivreAuthorizationUrl() {
  const { clientId } = requireAppCredentials();
  const redirectUri = getMercadoLivreRedirectUri();
  const state = randomBytes(32).toString("base64url");
  await query("DELETE FROM meli_oauth_states WHERE expires_at < NOW()");
  await query(
    "INSERT INTO meli_oauth_states(state, expires_at) VALUES($1, NOW() + INTERVAL '10 minutes')",
    [state]
  );
  const url = new URL(AUTHORIZATION_URL);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("client_id", clientId);
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("state", state);
  return url.toString();
}

async function exchangeToken(form) {
  const { clientId, clientSecret } = requireAppCredentials();
  const body = new URLSearchParams({
    ...form,
    client_id: clientId,
    client_secret: clientSecret
  });
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(20000)
  });
  const raw = await response.text();
  let payload;
  try { payload = raw ? JSON.parse(raw) : {}; }
  catch { throw new Error("O Mercado Livre retornou uma resposta inválida ao trocar o código OAuth."); }
  if (!response.ok) {
    const message = payload.message || payload.error_description || payload.error || "Falha na troca do código OAuth.";
    const error = new Error(`Mercado Livre OAuth HTTP ${response.status}: ${message}`);
    error.status = response.status;
    throw error;
  }
  if (!payload.access_token || !payload.refresh_token || !payload.user_id) {
    throw new Error("A resposta OAuth não trouxe access_token, refresh_token e user_id.");
  }
  return payload;
}

export async function completeMercadoLivreAuthorization({ code, state, error: oauthError, errorDescription }) {
  if (!state) throw new Error("O callback OAuth chegou sem state.");
  const consumed = await query(
    "DELETE FROM meli_oauth_states WHERE state=$1 AND expires_at > NOW() RETURNING state",
    [String(state)]
  );
  if (!consumed.rowCount) throw new Error("State OAuth inválido, expirado ou já utilizado. Inicie a autorização novamente.");
  if (oauthError) throw new Error(`Autorização recusada pelo Mercado Livre: ${String(errorDescription || oauthError).slice(0, 240)}`);
  if (!code) throw new Error("O Mercado Livre não retornou o código de autorização.");

  const redirectUri = getMercadoLivreRedirectUri();
  const tokens = await exchangeToken({
    grant_type: "authorization_code",
    code: String(code),
    redirect_uri: redirectUri
  });
  const expiresIn = Math.max(60, Number(tokens.expires_in) || 21600);
  const expiresAt = new Date(Date.now() + expiresIn * 1000);
  await query(
    `INSERT INTO meli_oauth_tokens(user_id, access_token, refresh_token, token_type, scope, expires_at, updated_at)
     VALUES($1,$2,$3,$4,$5,$6,NOW())
     ON CONFLICT(user_id) DO UPDATE SET
       access_token=EXCLUDED.access_token,
       refresh_token=EXCLUDED.refresh_token,
       token_type=EXCLUDED.token_type,
       scope=EXCLUDED.scope,
       expires_at=EXCLUDED.expires_at,
       updated_at=NOW()`,
    [String(tokens.user_id), tokens.access_token, tokens.refresh_token, tokens.token_type || "Bearer", tokens.scope || null, expiresAt]
  );
  return { userId: String(tokens.user_id), expiresAt: expiresAt.toISOString(), scope: tokens.scope || null };
}

export async function getValidMercadoLivreAccessToken() {
  let saved;
  try {
    saved = await query(
      "SELECT user_id, access_token, refresh_token, expires_at FROM meli_oauth_tokens ORDER BY updated_at DESC LIMIT 1"
    );
  } catch (error) {
    // Sem banco (ex.: localhost sem Postgres) a busca pública/testes não devem
    // quebrar: cai para o token de ambiente, se houver.
    console.error("[Mercado Livre] Não foi possível ler o token salvo:", error.message || error.code || error);
    return process.env.MELI_ACCESS_TOKEN || null;
  }
  if (!saved.rowCount) return process.env.MELI_ACCESS_TOKEN || null;
  const token = saved.rows[0];
  if (new Date(token.expires_at).getTime() > Date.now() + 120000) return token.access_token;

  const { clientId, clientSecret } = requireAppCredentials();
  const body = new URLSearchParams({
    grant_type: "refresh_token",
    client_id: clientId,
    client_secret: clientSecret,
    refresh_token: token.refresh_token
  });
  const response = await fetch(TOKEN_URL, {
    method: "POST",
    headers: { Accept: "application/json", "Content-Type": "application/x-www-form-urlencoded" },
    body,
    signal: AbortSignal.timeout(20000)
  });
  const raw = await response.text();
  let payload;
  try { payload = raw ? JSON.parse(raw) : {}; }
  catch { throw new Error("Resposta inválida ao renovar o token do Mercado Livre."); }
  if (!response.ok || !payload.access_token) {
    throw new Error(`Falha ao renovar token do Mercado Livre: ${payload.message || payload.error_description || payload.error || response.status}`);
  }
  const expiresAt = new Date(Date.now() + Math.max(60, Number(payload.expires_in) || 21600) * 1000);
  await query(
    "UPDATE meli_oauth_tokens SET access_token=$2, refresh_token=$3, token_type=$4, scope=$5, expires_at=$6, updated_at=NOW() WHERE user_id=$1",
    [String(payload.user_id || token.user_id), payload.access_token, payload.refresh_token || token.refresh_token, payload.token_type || "Bearer", payload.scope || null, expiresAt]
  );
  return payload.access_token;
}

export async function storeMercadoLivreNotification(req) {
  const body = req.body || {};
  const topic = String(body.topic || "").slice(0, 100);
  const resource = String(body.resource || "").slice(0, 2000);
  if (!topic || !resource) {
    const error = new Error("Notificação sem topic ou resource.");
    error.status = 400;
    throw error;
  }
  const expectedAppId = getClientId();
  if (expectedAppId && body.application_id != null && String(body.application_id) !== expectedAppId) {
    const error = new Error("A notificação não pertence ao App ID configurado.");
    error.status = 403;
    throw error;
  }
  const payloadString = JSON.stringify(body);
  const requestId = String(req.get("x-request-id") || createHash("sha256").update(payloadString).digest("hex")).slice(0, 200);
  const inserted = await query(
    `INSERT INTO meli_notifications(request_id, application_id, user_id, topic, resource, sent_at, payload)
     VALUES($1,$2,$3,$4,$5,$6,$7::jsonb)
     ON CONFLICT(request_id) DO NOTHING
     RETURNING request_id`,
    [
      requestId,
      body.application_id == null ? null : String(body.application_id),
      body.user_id == null ? null : String(body.user_id),
      topic,
      resource,
      body.sent ? new Date(body.sent) : null,
      payloadString
    ]
  );
  return { accepted: true, duplicate: inserted.rowCount === 0 };
}
