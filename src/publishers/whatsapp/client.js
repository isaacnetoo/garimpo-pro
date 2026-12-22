import whatsapp from 'whatsapp-web.js';
import QRCode from 'qrcode';
import { createWriteStream, existsSync, readdirSync } from 'node:fs';
import { mkdir, access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { PostgresWhatsAppSessionStore } from './postgres-session-store.js';
import { getSetting, setSetting } from '../../services/settings-service.js';

const { Client, LocalAuth, RemoteAuth } = whatsapp;
export const WHATSAPP_CLIENT_ID = 'garimpo-pro';
export const WHATSAPP_REMOTE_SESSION_NAME = `RemoteAuth-${WHATSAPP_CLIENT_ID}`;
const PROJECT_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '../../../');
const configuredSessionPath = process.env.WHATSAPP_SESSION_PATH || '.wwebjs_auth';
const configuredAbsolutePath = isAbsolute(configuredSessionPath)
  ? configuredSessionPath
  : resolve(PROJECT_ROOT, configuredSessionPath);
// A stable home-directory location survives replacing/extracting a new project ZIP.
// Existing project-local locations are checked first to reuse a previously authenticated session.
const stableSessionPath = resolve(homedir(), '.garimpo-pro', 'whatsapp-session');
async function pathHasSession(path) {
  try {
    await access(resolve(path, 'session-garimpo-pro'));
    return true;
  } catch {
    return false;
  }
}
export let WHATSAPP_SESSION_PATH = configuredAbsolutePath;
async function resolveSessionPath() {
  const candidates = [
    configuredAbsolutePath,
    resolve(process.cwd(), '.wwebjs_auth'),
    stableSessionPath
  ];
  for (const candidate of [...new Set(candidates)]) {
    if (await pathHasSession(candidate)) {
      WHATSAPP_SESSION_PATH = candidate;
      return candidate;
    }
  }
  WHATSAPP_SESSION_PATH = stableSessionPath;
  return stableSessionPath;
}

// No Render, o Chrome precisa ficar dentro do projeto (.cache/puppeteer):
// o cache padrao (~/.cache/puppeteer) nao acompanha o artefato do deploy.
// O build (render.yaml) instala o Chrome nesse diretorio; aqui localizamos
// o executavel mesmo se PUPPETEER_CACHE_DIR nao estiver definido no runtime.
export function resolveChromeExecutablePath() {
  if (process.env.PUPPETEER_EXECUTABLE_PATH) {
    return process.env.PUPPETEER_EXECUTABLE_PATH;
  }
  const cacheDirs = [
    process.env.PUPPETEER_CACHE_DIR
      ? (isAbsolute(process.env.PUPPETEER_CACHE_DIR)
          ? process.env.PUPPETEER_CACHE_DIR
          : resolve(PROJECT_ROOT, process.env.PUPPETEER_CACHE_DIR))
      : null,
    resolve(PROJECT_ROOT, '.cache', 'puppeteer')
  ].filter(Boolean);
  const candidates = [
    ['chrome-linux64', 'chrome'],
    ['chrome-linux', 'chrome'],
    ['chrome-mac-arm64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
    ['chrome-mac-x64', 'Google Chrome for Testing.app', 'Contents', 'MacOS', 'Google Chrome for Testing'],
    ['chrome-win64', 'chrome.exe']
  ];
  for (const cacheDir of [...new Set(cacheDirs)]) {
    const chromeDir = resolve(cacheDir, 'chrome');
    let versions = [];
    try {
      versions = readdirSync(chromeDir).sort().reverse();
    } catch {
      continue;
    }
    for (const version of versions) {
      for (const parts of candidates) {
        const executable = resolve(chromeDir, version, ...parts);
        if (existsSync(executable)) return executable;
      }
    }
  }
  return undefined;
}

let client;
let state = {
  status: 'disconnected',
  qr: null,
  lastError: null,
  connectedAt: null,
  sessionStore: null, // 'postgres' | 'local' | null
  sessionPersisted: false,
  sessionSavedAt: null,
  reconnectAttempts: 0,
  nextReconnectAt: null
};
let startPromise;
let reconnectTimer = null;
let manualDisconnect = false;

export function whatsappStatus() {
  return {
    status: state.status,
    qrDataUrl: state.qr,
    lastError: state.lastError,
    connectedAt: state.connectedAt,
    sessionStore: state.sessionStore,
    sessionPersisted: state.sessionPersisted,
    sessionSavedAt: state.sessionSavedAt,
    reconnectAttempts: state.reconnectAttempts,
    nextReconnectAt: state.nextReconnectAt
  };
}

// Status persistido no Postgres: o painel mostra o último estado conhecido
// (conectado em X, sessão salva em Y) mesmo após restart, sem resetar.
async function persistWhatsAppStatus() {
  try {
    await setSetting('whatsapp_status', {
      status: state.status,
      connectedAt: state.connectedAt,
      sessionStore: state.sessionStore,
      sessionPersisted: state.sessionPersisted,
      sessionSavedAt: state.sessionSavedAt,
      lastError: state.lastError,
      updatedAt: new Date().toISOString()
    });
  } catch {
    // Banco fora do ar não pode derrubar o cliente WhatsApp.
  }
}

async function loadPersistedWhatsAppStatus() {
  try {
    const saved = await getSetting('whatsapp_status', null);
    if (saved && state.status === 'disconnected' && !state.connectedAt) {
      state.connectedAt = saved.connectedAt || null;
      state.sessionStore = saved.sessionStore || state.sessionStore;
      state.sessionPersisted = Boolean(saved.sessionPersisted);
      state.sessionSavedAt = saved.sessionSavedAt || null;
    }
  } catch {}
}

// Diretório de trabalho efêmero do Chrome. A sessão de verdade fica no
// Postgres (RemoteAuth); este caminho só precisa ser gravável durante o
// processo. WHATSAPP_SESSION_PATH=/var/data sem disco montado cai pro
// diretório do projeto automaticamente.
async function resolveWorkingPath() {
  const candidates = [
    process.env.WHATSAPP_SESSION_WORKDIR
      ? (isAbsolute(process.env.WHATSAPP_SESSION_WORKDIR)
          ? process.env.WHATSAPP_SESSION_WORKDIR
          : resolve(PROJECT_ROOT, process.env.WHATSAPP_SESSION_WORKDIR))
      : null,
    configuredAbsolutePath,
    resolve(PROJECT_ROOT, '.wwebjs_auth')
  ].filter(Boolean);
  for (const candidate of [...new Set(candidates)]) {
    try {
      await mkdir(candidate, { recursive: true });
      WHATSAPP_SESSION_PATH = candidate;
      return candidate;
    } catch {}
  }
  const fallback = resolve(PROJECT_ROOT, '.wwebjs_auth');
  await mkdir(fallback, { recursive: true });
  WHATSAPP_SESSION_PATH = fallback;
  return fallback;
}

function postgresStoreEnabled() {
  return (process.env.WHATSAPP_SESSION_STORE || 'postgres').toLowerCase() !== 'local'
    && Boolean(process.env.DATABASE_URL);
}

async function createPostgresStore(workingPath) {
  if (!postgresStoreEnabled()) return null;
  const store = new PostgresWhatsAppSessionStore({ dataPath: workingPath });
  try {
    await store.ensureTable();
    return store;
  } catch (error) {
    console.warn(`[WhatsApp] Postgres indisponível para a sessão (${error.code || error.message}); usando sessão local efêmera.`);
    return null;
  }
}

// Migração única: se ainda existe uma sessão LocalAuth antiga no disco e o
// Postgres está vazio, empacota os diretórios que o RemoteAuth restaura
// (Default/IndexedDB + Default/Local Storage) e grava no banco, para não
// precisar ler QR de novo só por causa da troca de estratégia.
async function seedPostgresStoreFromLocalSession(store, workingPath) {
  try {
    if (await store.sessionExists({ session: WHATSAPP_REMOTE_SESSION_NAME })) return true;
  } catch {
    return false;
  }
  const candidates = [
    configuredAbsolutePath,
    resolve(process.cwd(), '.wwebjs_auth'),
    stableSessionPath
  ];
  for (const candidate of [...new Set(candidates)]) {
    if (!(await pathHasSession(candidate))) continue;
    const profileDefault = resolve(candidate, `session-${WHATSAPP_CLIENT_ID}`, 'Default');
    try {
      const archiver = (await import('archiver')).default;
      const zipPath = resolve(workingPath, `${WHATSAPP_REMOTE_SESSION_NAME}.zip`);
      await mkdir(workingPath, { recursive: true });
      await new Promise((resolvePromise, reject) => {
        const output = createWriteStream(zipPath);
        const archive = archiver('zip');
        output.once('close', resolvePromise);
        output.once('error', reject);
        archive.once('error', reject);
        archive.pipe(output);
        for (const dir of ['IndexedDB', 'Local Storage']) {
          const source = resolve(profileDefault, dir);
          if (existsSync(source)) archive.directory(source, `Default/${dir}`);
        }
        archive.finalize();
      });
      await store.save({ session: WHATSAPP_REMOTE_SESSION_NAME });
      console.log('[WhatsApp] Sessão local antiga migrada para o Postgres.');
      return true;
    } catch (error) {
      console.warn(`[WhatsApp] Não foi possível migrar a sessão local antiga: ${error.message}`);
      return false;
    }
  }
  return false;
}

export async function restoreSavedWhatsAppSession() {
  await loadPersistedWhatsAppStatus();
  const workingPath = await resolveWorkingPath();
  const store = await createPostgresStore(workingPath);
  if (store) {
    const seeded = await seedPostgresStoreFromLocalSession(store, workingPath);
    let exists = seeded;
    if (!exists) {
      try {
        exists = await store.sessionExists({ session: WHATSAPP_REMOTE_SESSION_NAME });
      } catch {}
    }
    if (exists) {
      state.sessionStore = 'postgres';
      state.sessionPersisted = true;
      const meta = await store.metadata(WHATSAPP_REMOTE_SESSION_NAME).catch(() => null);
      if (meta) state.sessionSavedAt = meta.updatedAt;
      console.log('[WhatsApp] Sessão salva no Postgres; restaurando sem QR.');
      return connectWhatsApp();
    }
  }
  const candidates = [
    configuredAbsolutePath,
    resolve(process.cwd(), '.wwebjs_auth'),
    stableSessionPath
  ];
  for (const candidate of [...new Set(candidates)]) {
    if (await pathHasSession(candidate)) {
      WHATSAPP_SESSION_PATH = candidate;
      console.log(`[WhatsApp] Sessão local encontrada; restaurando de ${candidate}`);
      return connectWhatsApp();
    }
  }
  console.log('[WhatsApp] Nenhuma sessão salva encontrada. O QR será solicitado apenas na primeira conexão.');
  return { ...whatsappStatus(), sessionFound: false };
}

// Status detalhado para o painel: junta o estado em memória com o que está
// persistido (última conexão e backup da sessão no banco).
export async function whatsappStatusDetailed() {
  await loadPersistedWhatsAppStatus();
  if (postgresStoreEnabled()) {
    try {
      const store = new PostgresWhatsAppSessionStore({ dataPath: WHATSAPP_SESSION_PATH });
      const meta = await store.metadata(WHATSAPP_REMOTE_SESSION_NAME);
      if (meta) {
        state.sessionStore = 'postgres';
        state.sessionPersisted = true;
        state.sessionSavedAt = meta.updatedAt;
      }
    } catch {}
  }
  return whatsappStatus();
}

function scheduleReconnect(reason) {
  if (manualDisconnect || reconnectTimer) return;
  if (!state.sessionPersisted && state.sessionStore !== 'postgres') return;
  const maxAttempts = Math.max(1, Number(process.env.WHATSAPP_RECONNECT_MAX_ATTEMPTS || 10));
  if (state.reconnectAttempts >= maxAttempts) {
    console.warn('[WhatsApp] Limite de reconexões automáticas atingido; conecte manualmente pelo painel.');
    return;
  }
  state.reconnectAttempts += 1;
  const delayMs = Math.min(30_000 * 2 ** (state.reconnectAttempts - 1), 15 * 60_000);
  state.nextReconnectAt = new Date(Date.now() + delayMs).toISOString();
  console.warn(`[WhatsApp] Reconectando em ${Math.round(delayMs / 1000)}s (tentativa ${state.reconnectAttempts}/${maxAttempts}) após: ${reason}`);
  reconnectTimer = setTimeout(() => {
    reconnectTimer = null;
    state.nextReconnectAt = null;
    connectWhatsApp().catch(error => {
      console.error('[WhatsApp] Reconexão automática falhou:', error.message);
      scheduleReconnect(error.message);
    });
  }, delayMs);
  reconnectTimer.unref?.();
}

export async function connectWhatsApp() {
  if (state.status === 'ready') return whatsappStatus();
  if (startPromise) return startPromise;
  manualDisconnect = false;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
    state.nextReconnectAt = null;
  }

  startPromise = (async () => {
    state = { ...state, status: 'starting', qr: null, lastError: null };
    const workingPath = await resolveWorkingPath();
    const store = await createPostgresStore(workingPath);

    let authStrategy;
    if (store) {
      await seedPostgresStoreFromLocalSession(store, workingPath);
      const backupSyncIntervalMs = Math.max(
        60_000,
        Number(process.env.WHATSAPP_SESSION_BACKUP_MS || 5 * 60_000)
      );
      authStrategy = new RemoteAuth({
        clientId: WHATSAPP_CLIENT_ID,
        dataPath: workingPath,
        store,
        backupSyncIntervalMs
      });
      state.sessionStore = 'postgres';
      console.log('[WhatsApp] Sessão persistida no Postgres (RemoteAuth); QR só se a sessão for revogada/expirar.');
    } else {
      const sessionPath = await resolveSessionPath();
      await mkdir(sessionPath, { recursive: true });
      authStrategy = new LocalAuth({
        clientId: WHATSAPP_CLIENT_ID,
        dataPath: sessionPath
      });
      state.sessionStore = 'local';
      console.log(`[WhatsApp] Sessão local em ${sessionPath} (sem Postgres: não sobrevive a deploy/restart no Render free).`);
    }

    client = new Client({
      authStrategy,
      puppeteer: {
        headless: true,
        executablePath: resolveChromeExecutablePath(),
        args: [
          '--no-sandbox',
          '--disable-setuid-sandbox',
          '--disable-dev-shm-usage',
          '--disable-gpu',
          '--no-first-run'
        ]
      },
      takeoverOnConflict: true,
      takeoverTimeoutMs: 0
    });

    client.on('qr', async qr => {
      try {
        state.qr = await QRCode.toDataURL(qr);
        state.status = 'qr';
        state.sessionPersisted = false;
        console.warn('[WhatsApp] Nenhuma sessão autenticada foi encontrada; QR Code necessário.');
        persistWhatsAppStatus();
      } catch (error) {
        state.status = 'error';
        state.lastError = error.message;
      }
    });
    client.on('authenticated', () => {
      state.status = 'authenticated';
      state.qr = null;
      console.log('[WhatsApp] Sessão autenticada.');
      persistWhatsAppStatus();
    });
    client.on('ready', () => {
      state.status = 'ready';
      state.qr = null;
      state.connectedAt = new Date().toISOString();
      state.lastError = null;
      state.reconnectAttempts = 0;
      state.nextReconnectAt = null;
      console.log('[WhatsApp] Conectado e pronto.');
      persistWhatsAppStatus();
    });
    client.on('remote_session_saved', () => {
      state.sessionPersisted = true;
      state.sessionSavedAt = new Date().toISOString();
      console.log('[WhatsApp] Backup da sessão confirmado no Postgres.');
      persistWhatsAppStatus();
    });
    client.on('auth_failure', msg => {
      state.status = 'auth_failure';
      state.lastError = String(msg);
      console.error('[WhatsApp] Falha ao restaurar autenticação:', state.lastError);
      persistWhatsAppStatus();
    });
    client.on('disconnected', reason => {
      const wasReady = state.status === 'ready' || state.status === 'authenticated';
      state.status = 'disconnected';
      state.lastError = String(reason || 'Sessão desconectada');
      console.warn('[WhatsApp] Sessão desconectada:', state.lastError);
      persistWhatsAppStatus();
      const loggedOut = /logout/i.test(state.lastError);
      if (wasReady && !loggedOut) scheduleReconnect(state.lastError);
    });

    try {
      await client.initialize();
      return whatsappStatus();
    } catch (error) {
      state.status = 'error';
      state.lastError = error.message;
      persistWhatsAppStatus();
      throw error;
    }
  })().finally(() => {
    startPromise = null;
  });

  return startPromise;
}

export async function listWhatsAppGroups() {
  if (!client || state.status !== 'ready') {
    throw new Error('Conecte o WhatsApp antes de listar os grupos.');
  }
  const chats = await client.getChats();
  return chats
    .filter(chat => chat.isGroup && chat.id?._serialized?.endsWith('@g.us'))
    .map(chat => ({
      id: chat.id._serialized,
      name: String(chat.name || 'Grupo sem nome').trim(),
      participants: Array.isArray(chat.participants) ? chat.participants.length : null
    }))
    .sort((a, b) => a.name.localeCompare(b.name, 'pt-BR'));
}

export async function sendWhatsAppMessage(groupId, message) {
  if (!client || state.status !== 'ready') throw new Error('WhatsApp não está conectado.');
  if (!groupId || !String(groupId).endsWith('@g.us')) throw new Error('Identificador de grupo inválido.');
  const chat = await client.getChatById(groupId);
  if (!chat?.isGroup) throw new Error('O destino selecionado não é um grupo.');
  const sent = await chat.sendMessage(message, { linkPreview: true });
  return { id: sent.id?._serialized || null };
}

// Desconecta o cliente sem apagar a sessão salva no Postgres: reconectar
// depois não pede QR. Para revogar de verdade, remova o aparelho conectado
// no celular (aí o próximo connect pede QR e sobrescreve o backup).
export async function disconnectWhatsApp() {
  manualDisconnect = true;
  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
    reconnectTimer = null;
  }
  if (client) {
    const old = client;
    client = null;
    await old.destroy().catch(() => {});
  }
  state = {
    ...state,
    status: 'disconnected',
    qr: null,
    lastError: null,
    reconnectAttempts: 0,
    nextReconnectAt: null
  };
  persistWhatsAppStatus();
  return whatsappStatus();
}
