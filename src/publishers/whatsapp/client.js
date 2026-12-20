import whatsapp from 'whatsapp-web.js';
import QRCode from 'qrcode';
import { mkdir, access } from 'node:fs/promises';
import { homedir } from 'node:os';
import { dirname, isAbsolute, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const { Client, LocalAuth } = whatsapp;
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

let client;
let state = { status: 'disconnected', qr: null, lastError: null, connectedAt: null };
let startPromise;

export function whatsappStatus() {
  return {
    status: state.status,
    qrDataUrl: state.qr,
    lastError: state.lastError,
    connectedAt: state.connectedAt
  };
}

export async function restoreSavedWhatsAppSession() {
  const candidates = [
    configuredAbsolutePath,
    resolve(process.cwd(), ".wwebjs_auth"),
    stableSessionPath
  ];
  for (const candidate of [...new Set(candidates)]) {
    if (await pathHasSession(candidate)) {
      WHATSAPP_SESSION_PATH = candidate;
      console.log(`[WhatsApp] Sessão salva encontrada; restaurando de ${candidate}`);
      return connectWhatsApp();
    }
  }
  console.log("[WhatsApp] Nenhuma sessão salva encontrada. O QR será solicitado apenas na primeira conexão.");
  return { ...whatsappStatus(), sessionFound: false };
}

export async function connectWhatsApp() {
  if (state.status === 'ready') return whatsappStatus();
  if (startPromise) return startPromise;

  startPromise = (async () => {
    state = { ...state, status: 'starting', qr: null, lastError: null };
    const sessionPath = await resolveSessionPath();
    await mkdir(sessionPath, { recursive: true });
    console.log(`[WhatsApp] Diretório persistente da sessão: ${sessionPath}`);

    client = new Client({
      authStrategy: new LocalAuth({
        clientId: 'garimpo-pro',
        dataPath: sessionPath
      }),
      puppeteer: {
        headless: true,
        args: ['--no-sandbox', '--disable-setuid-sandbox']
      },
      takeoverOnConflict: true,
      takeoverTimeoutMs: 0
    });

    client.on('qr', async qr => {
      try {
        state.qr = await QRCode.toDataURL(qr);
        state.status = 'qr';
        console.warn('[WhatsApp] Nenhuma sessão autenticada foi encontrada; QR Code necessário.');
      } catch (error) {
        state.status = 'error';
        state.lastError = error.message;
      }
    });
    client.on('authenticated', () => {
      state.status = 'authenticated';
      state.qr = null;
      console.log('[WhatsApp] Sessão autenticada.');
    });
    client.on('ready', () => {
      state.status = 'ready';
      state.qr = null;
      state.connectedAt = new Date().toISOString();
      state.lastError = null;
      console.log('[WhatsApp] Conectado e pronto.');
    });
    client.on('auth_failure', msg => {
      state.status = 'auth_failure';
      state.lastError = String(msg);
      console.error('[WhatsApp] Falha ao restaurar autenticação:', state.lastError);
    });
    client.on('disconnected', reason => {
      state.status = 'disconnected';
      state.lastError = String(reason || 'Sessão desconectada');
      console.warn('[WhatsApp] Sessão desconectada:', state.lastError);
    });

    try {
      await client.initialize();
      return whatsappStatus();
    } catch (error) {
      state.status = 'error';
      state.lastError = error.message;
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

export async function disconnectWhatsApp() {
  if (client) {
    const old = client;
    client = null;
    await old.destroy().catch(() => {});
  }
  state = { status: 'disconnected', qr: null, lastError: null, connectedAt: null };
  return whatsappStatus();
}
