import { createHash } from "node:crypto";
import { query } from "../db.js";

// Leitura do painel de afiliados do Mercado Livre logado (sessão do usuário).
//
// NÃO existe API pública oficial de relatório de afiliado do ML.
// Endpoint real do painel confirmado no DevTools (2026-12-22):
// GET /affiliate-program/api/dashboard/ganancias?metric_tab=general
//     &type=GENERAL&filter_time_range=<inicio>--<fim>  (datas -03:00)
// Na mesma base existem general, categories-products e orders-cancelled.
// Este serviço usa ganancias como principal (um pedido por mês, últimos
// 3 meses ≈ 90 dias), com o cookie de sessão do próprio usuário
// (variável MELI_AFFILIATE_COOKIE — nunca hardcoded, nunca logado).
// Candidatos antigos e MELI_AFFILIATE_REPORT_URL seguem como fallback.
//
// Risco assumido pelo usuário: uso não oficial da sessão; pode quebrar
// quando o ML mudar o painel e pode gerar atrito com os termos da conta.

const BASE = "https://www.mercadolivre.com.br/affiliate-program/api/v2/affiliates";
const CANDIDATES = [
  `${BASE}/sales`,
  `${BASE}/reports/sales`,
  `${BASE}/conversions`,
  `${BASE}/commissions`,
  `${BASE}/earnings`,
  `${BASE}/metrics`,
  `${BASE}/dashboard`,
  "https://www.mercadolivre.com.br/affiliate-program/api/v1/affiliates/sales",
  "https://www.mercadolivre.com.br/afiliados/api/sales"
];
const DASHBOARD_BASE = "https://www.mercadolivre.com.br/affiliate-program/api/dashboard";
const REFERER = "https://www.mercadolivre.com.br/afiliados/dashboard";
const TIMEOUT_MS = 20000;

let syncInProgress = false;
let schemaReady = false;

async function ensureSchema() {
  if (schemaReady) return;
  await query("ALTER TABLE affiliate_events ADD COLUMN IF NOT EXISTS orders_count INTEGER NOT NULL DEFAULT 1");
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_events_external
    ON affiliate_events(platform, external_order_id)
    WHERE external_order_id IS NOT NULL AND external_order_id NOT LIKE 'manual:%'`);
  await query(`CREATE TABLE IF NOT EXISTS affiliate_metric_breakdowns (
    id BIGSERIAL PRIMARY KEY,
    platform VARCHAR(30) NOT NULL,
    period_month VARCHAR(7) NOT NULL,
    dimension_key VARCHAR(64) NOT NULL,
    dimension_label TEXT NOT NULL,
    clicks BIGINT NOT NULL DEFAULT 0,
    quantity BIGINT NOT NULL DEFAULT 0,
    earnings NUMERIC(12,2) NOT NULL DEFAULT 0,
    conversion_rate NUMERIC(12,4) NOT NULL DEFAULT 0,
    touchpoints BIGINT NOT NULL DEFAULT 0,
    imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    raw_data JSONB,
    UNIQUE(platform, period_month, dimension_key)
  )`);
  schemaReady = true;
}

// Aceita "nome=valor; nome2=valor2" ou JSON de extensão ([{name,value},...]).
export function parseCookieHeader(raw) {
  const text = String(raw || "").trim();
  if (!text) return "";
  if (text.startsWith("[")) {
    try {
      const arr = JSON.parse(text);
      return arr.filter(c => c && c.name).map(c => `${c.name}=${c.value ?? ""}`).join("; ");
    } catch { return ""; }
  }
  return text.replace(/^cookie:\s*/i, "");
}

function csrfFrom(cookieHeader) {
  const m = cookieHeader.match(/(?:^|;\s*)_csrf=([^;]+)/);
  return m ? decodeURIComponent(m[1]) : "";
}

function num(value) {
  if (typeof value === "string") value = value.replace(/[R$\s.]/g, "").replace(",", ".");
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

const COMMISSION_KEYS = ["commission", "commission_amount", "commissionAmount", "estimated_commission", "estimatedCommission", "earnings", "earning", "amount_earned", "total_commission", "totalCommission", "comissao", "valor_comissao"];
const GROSS_KEYS = ["gross_amount", "grossAmount", "sale_amount", "saleAmount", "order_amount", "total_amount", "totalAmount", "price", "valor_venda", "amount"];
const ID_KEYS = ["order_id", "orderId", "sale_id", "saleId", "conversion_id", "conversionId", "id", "pack_id", "packId"];
const DATE_KEYS = ["date_created", "dateCreated", "sale_date", "saleDate", "created_at", "createdAt", "date", "occurred_at", "purchase_date", "purchaseDate"];
const STATUS_KEYS = ["status", "sale_status", "commission_status", "state"];

function pick(obj, keys) {
  for (const k of keys) if (obj[k] !== undefined && obj[k] !== null && obj[k] !== "") return obj[k];
  return undefined;
}

function mapStatus(raw) {
  const s = String(raw || "").toLowerCase();
  if (/(approved|paid|validated|completed|aprovad|pago|valid)/.test(s)) return "approved";
  if (/(cancel|reject|invalid|refund|chargeback|cancelad|rejeitad|estorn)/.test(s)) return "cancelled";
  return "pending";
}

// Coleta recursivamente objetos que parecem uma venda/conversão de afiliado.
function collectSales(node, out = [], depth = 0) {
  if (!node || depth > 8) return out;
  if (Array.isArray(node)) { for (const item of node) collectSales(item, out, depth + 1); return out; }
  if (typeof node === "object") {
    const commission = pick(node, COMMISSION_KEYS);
    const id = pick(node, ID_KEYS);
    if (commission !== undefined && id !== undefined && num(commission) !== 0) out.push(node);
    for (const value of Object.values(node)) collectSales(value, out, depth + 1);
  }
  return out;
}

export function normalizeSale(node) {
  const id = String(pick(node, ID_KEYS) ?? "").trim();
  if (!id) return null;
  const rawDate = pick(node, DATE_KEYS);
  let occurredAt = null;
  if (rawDate) {
    const d = typeof rawDate === "number" ? new Date(rawDate > 1e12 ? rawDate : rawDate * 1000) : new Date(rawDate);
    if (!Number.isNaN(d.getTime())) occurredAt = d.toISOString();
  }
  return {
    externalOrderId: `ml:${id}`,
    grossAmount: Number(num(pick(node, GROSS_KEYS)).toFixed(2)),
    commissionAmount: Number(num(pick(node, COMMISSION_KEYS)).toFixed(2)),
    ordersCount: Math.max(1, Math.round(num(node.orders_count ?? node.ordersCount ?? node.quantity ?? 1)) || 1),
    status: mapStatus(pick(node, STATUS_KEYS)),
    occurredAt,
    raw: node
  };
}


const AGG_COMMISSION_KEYS = ["ganho_estimado","ganhoEstimado","estimated_earnings","estimatedEarnings","total_earnings","totalEarnings","ganancias","earnings","commission","total_commission","totalCommission","comissao","amount"];
const AGG_GROSS_KEYS = ["vendas_estimadas","vendasEstimadas","estimated_sales","estimatedSales","vendas_brutas","gross_sales","grossSales","total_sales","totalSales"];
const AGG_ORDERS_KEYS = ["ordens_estimadas","estimated_orders","estimatedOrders","orders","orders_count","pedidos","total_orders"];

// Agregado do período: procura o valor mais raso (menor profundidade)
// entre as chaves conhecidas, pra não somar pai+filho do breakdown.
function shallowPick(node, keys, depth = 0, best = null) {
  if (!node || depth > 6 || typeof node !== "object") return best;
  if (!Array.isArray(node)) {
    const v = pick(node, keys);
    if (v !== undefined && typeof v !== "object" && num(v) !== 0 && (!best || depth < best.depth)) {
      best = { value: num(v), depth };
    }
  }
  for (const value of Object.values(node)) best = shallowPick(value, keys, depth + 1, best);
  return best;
}

export function extractAggregate(data) {
  const commission = shallowPick(data, AGG_COMMISSION_KEYS);
  if (!commission) return null;
  const gross = shallowPick(data, AGG_GROSS_KEYS);
  const orders = shallowPick(data, AGG_ORDERS_KEYS);
  return {
    commissionAmount: Number(commission.value.toFixed(2)),
    grossAmount: gross ? Number(gross.value.toFixed(2)) : 0,
    ordersCount: orders ? Math.max(0, Math.round(orders.value)) : 0
  };
}

// O endpoint ganancias fornece item_list agregado por etiqueta, não uma lista de pedidos individuais.
function normalizeMetricRow(row) {
  if (!row || typeof row !== "object") return null;
  const label = String(row.tag ?? "").trim() || "Sem etiqueta";
  const dimensionKey = createHash("sha256").update(label).digest("hex");
  const nonNegativeInt = value => Math.max(0, Math.round(num(value)));
  return {
    label,
    dimensionKey,
    clicks: nonNegativeInt(row.clicks),
    quantity: nonNegativeInt(row.quantity),
    earnings: Number(num(row.earnings).toFixed(2)),
    conversionRate: Number(num(row.cvr).toFixed(4)),
    touchpoints: nonNegativeInt(row.touchpoints),
    raw: {
      tag: label,
      clicks: nonNegativeInt(row.clicks),
      quantity: nonNegativeInt(row.quantity),
      earnings: Number(num(row.earnings).toFixed(2)),
      cvr: Number(num(row.cvr).toFixed(4)),
      touchpoints: nonNegativeInt(row.touchpoints)
    }
  };
}

async function persistTagMetrics(month, rows) {
  if (!Array.isArray(rows) || !rows.length) return 0;
  let saved = 0;
  for (const raw of rows) {
    const metric = normalizeMetricRow(raw);
    if (!metric) continue;
    await query(
      `INSERT INTO affiliate_metric_breakdowns
        (platform,period_month,dimension_key,dimension_label,clicks,quantity,earnings,conversion_rate,touchpoints,raw_data)
       VALUES('mercado_livre',$1,$2,$3,$4,$5,$6,$7,$8,$9)
       ON CONFLICT(platform,period_month,dimension_key)
       DO UPDATE SET dimension_label=EXCLUDED.dimension_label,clicks=EXCLUDED.clicks,
         quantity=EXCLUDED.quantity,earnings=EXCLUDED.earnings,
         conversion_rate=EXCLUDED.conversion_rate,touchpoints=EXCLUDED.touchpoints,
         raw_data=EXCLUDED.raw_data,imported_at=NOW()`,
      [month,metric.dimensionKey,metric.label,metric.clicks,metric.quantity,metric.earnings,
       metric.conversionRate,metric.touchpoints,JSON.stringify(metric.raw)]
    );
    saved++;
  }
  return saved;
}

// Janelas mensais (America/Sao_Paulo, -03:00): mês atual + 2 anteriores.
// Agregado por mês é idempotente e soma certo nos KPIs; janela móvel de
// 90 dias duplicaria a cada dia.
export function monthWindows(now = new Date()) {
  const sp = new Date(now.getTime() - 3 * 3600e3);
  const windows = [];
  for (let i = 2; i >= 0; i--) {
    const start = new Date(Date.UTC(sp.getUTCFullYear(), sp.getUTCMonth() - i, 1));
    const end = new Date(Date.UTC(sp.getUTCFullYear(), sp.getUTCMonth() - i + 1, 1));
    const fmt = d => `${d.toISOString().slice(0, 10)}T00:00:00.000-03:00`;
    windows.push({
      month: start.toISOString().slice(0, 7),
      range: `${fmt(start)}--${fmt(end)}`,
      occurredAt: `${start.toISOString().slice(0, 10)}T03:00:00.000Z`
    });
  }
  return windows;
}

function gananciasUrl(range) {
  return `${DASHBOARD_BASE}/ganancias?metric_tab=general&type=GENERAL&filter_time_range=${encodeURIComponent(range)}&_t=${Date.now()}`;
}

async function fetchCandidate(url, cookieHeader) {
  const csrf = csrfFrom(cookieHeader);
  const res = await fetch(url, {
    method: "GET",
    redirect: "manual",
    signal: AbortSignal.timeout(TIMEOUT_MS),
    headers: {
      Cookie: cookieHeader,
      Accept: "application/json, text/plain, */*",
      Referer: REFERER,
      "User-Agent": "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/126.0 Safari/537.36",
      ...(csrf ? { "x-csrf-token": csrf } : {})
    }
  });
  const text = await res.text();
  return { status: res.status, location: res.headers.get("location") || "", text };
}

function isAuthFailure({ status, location, text }) {
  if (status === 401 || status === 403) return true;
  if (status >= 300 && status < 400 && /login|auth|account-verification/i.test(location)) return true;
  if (/^\s*<!doctype html|^\s*<html/i.test(text) && /login|iniciar sesi|entre na sua conta/i.test(text)) return true;
  return false;
}

export async function syncMercadoLivreAffiliate({ cookie = process.env.MELI_AFFILIATE_COOKIE, reportUrl = process.env.MELI_AFFILIATE_REPORT_URL } = {}) {
  if (syncInProgress) return { status: "already_running", synced: 0 };
  const cookieHeader = parseCookieHeader(cookie);
  if (!cookieHeader) {
    throw new Error("Cookie ausente: configure MELI_AFFILIATE_COOKIE no ambiente (sessão logada do Mercado Livre) para sincronizar vendas do ML. Veja o README.");
  }
  syncInProgress = true;
  try {
    await ensureSchema();
    const events = [];
    const tried = [];
    let breakdownsSynced = 0;
    if (!reportUrl) {
      for (const win of monthWindows()) {
        let result;
        try { result = await fetchCandidate(gananciasUrl(win.range), cookieHeader); }
        catch (error) { tried.push(`ganancias ${win.month} → rede (${error.name})`); continue; }
        tried.push(`ganancias ${win.month} → HTTP ${result.status}`);
        if (isAuthFailure(result)) {
          throw new Error("Sessão expirada ou recusada pelo Mercado Livre: atualize o cookie (MELI_AFFILIATE_COOKIE) com uma sessão logada recente e tente de novo.");
        }
        if (result.status !== 200) continue;
        let data;
        try { data = JSON.parse(result.text); } catch { continue; }
        const found = collectSales(data);
        const itemList = Array.isArray(data?.item_list) ? data.item_list : [];
        breakdownsSynced += await persistTagMetrics(win.month, itemList);
        console.log("[ML sync] ganancias " + win.month + " HTTP 200; pedidos individuais reconhecidos: " + found.length + "; etiquetas importadas: " + itemList.length + "; conversões/quantidades reportadas: " + itemList.reduce((total,row)=>total+Math.max(0,Math.round(num(row?.quantity))),0));
        if (found.length) {
          for (const node of found) { const e = normalizeSale(node); if (e) events.push(e); }
        } else {
          const agg = extractAggregate(data);
          if (agg) events.push({
            externalOrderId: `ml:ganancias:${win.month}`,
            grossAmount: agg.grossAmount, commissionAmount: agg.commissionAmount,
            ordersCount: agg.ordersCount, status: "pending", occurredAt: win.occurredAt,
            raw: { aggregate_month: win.month }
          });
        }
      }
      if (events.length) {
        const result = await persistEvents(events, "/affiliate-program/api/dashboard/ganancias");
        return { ...result, breakdownsSynced };
      }
      if (breakdownsSynced) {
        return {
          status: "completed",
          platform: "mercado_livre",
          endpoint: "/affiliate-program/api/dashboard/ganancias",
          fetched: 0,
          synced: 0,
          breakdownsSynced,
          grossAmount: 0,
          commissionAmount: 0,
          syncedAt: new Date().toISOString()
        };
      }
    }
    const urls = reportUrl ? [reportUrl] : CANDIDATES;
    let sales = null;
    let usedUrl = null;
    for (const url of urls) {
      let result;
      try {
        result = await fetchCandidate(url, cookieHeader);
      } catch (error) {
        tried.push(`${new URL(url).pathname} → rede (${error.name})`);
        continue;
      }
      tried.push(`${new URL(url).pathname} → HTTP ${result.status}`);
      if (isAuthFailure(result)) {
        throw new Error("Sessão expirada ou recusada pelo Mercado Livre: atualize o cookie (MELI_AFFILIATE_COOKIE) com uma sessão logada recente e tente de novo.");
      }
      if (result.status !== 200) continue;
      let data;
      try { data = JSON.parse(result.text); } catch { continue; }
      const found = collectSales(data);
      console.log(`[ML sync] ${new URL(url).pathname} HTTP 200; vendas reconhecidas: ${found.length}; chaves do topo: ${Array.isArray(data) ? "(array)" : Object.keys(data || {}).join(",")}`);
      if (found.length) { sales = found; usedUrl = url; break; }
    }
    if (!sales) {
      throw new Error(`Nenhum endpoint candidato retornou vendas reconhecíveis (${tried.join("; ")}). Abra a Central de Afiliados logado, aba Network do DevTools, copie a URL da requisição de vendas/comissões e defina MELI_AFFILIATE_REPORT_URL.`);
    }
    const listEvents = sales.map(normalizeSale).filter(Boolean);
    return await persistEvents(listEvents, new URL(usedUrl).pathname, sales.length);
  } finally {
    syncInProgress = false;
  }
}

async function persistEvents(events, endpoint, fetched = events.length) {
  let synced = 0, grossTotal = 0, commissionTotal = 0;
  const seen = new Set();
  for (const event of events) {
    if (!event || seen.has(event.externalOrderId)) continue;
    seen.add(event.externalOrderId);
    await query(
      `INSERT INTO affiliate_events(platform,external_order_id,gross_amount,commission_amount,orders_count,status,occurred_at,raw_data)
       VALUES('mercado_livre',$1,$2,$3,$4,$5,$6,$7)
       ON CONFLICT(platform,external_order_id) WHERE external_order_id IS NOT NULL AND external_order_id NOT LIKE 'manual:%'
       DO UPDATE SET gross_amount=EXCLUDED.gross_amount,commission_amount=EXCLUDED.commission_amount,
         orders_count=EXCLUDED.orders_count,status=EXCLUDED.status,occurred_at=EXCLUDED.occurred_at,
         raw_data=EXCLUDED.raw_data,imported_at=NOW()`,
      [event.externalOrderId, event.grossAmount, event.commissionAmount, event.ordersCount,
       event.status, event.occurredAt, JSON.stringify({ source: "ml_affiliate_panel", ...event.raw })]
    );
    synced++; grossTotal += event.grossAmount; commissionTotal += event.commissionAmount;
  }
  return {
    status: "completed", platform: "mercado_livre", endpoint,
    fetched, synced,
    grossAmount: Number(grossTotal.toFixed(2)), commissionAmount: Number(commissionTotal.toFixed(2)),
    syncedAt: new Date().toISOString()
  };
}
