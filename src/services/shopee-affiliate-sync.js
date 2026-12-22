import { ShopeeCollector } from "../collectors/shopee/index.js";
import { query } from "../db.js";

// Sincronização automática de vendas/comissão da Shopee via conversionReport
// (Affiliate Open API, mesmo endpoint GraphQL e assinatura SHA256 do coletor).
// Janela máxima da API: ~90 dias. Paginação por scrollId (cursor de vida curta).

const PAGE_LIMIT = 500;
const MAX_PAGES = 50;
const WINDOW_DAYS = 89;

// Campos ricos (pedidos/itens) com fallback para os campos mínimos conhecidos,
// caso o schema da conta não exponha algum subcampo.
const RICH_FIELDS = `nodes {
  conversionId checkoutId purchaseTime clickTime conversionStatus
  estimatedTotalCommission grossCommission cappedCommission totalBrandCommission
  orders {
    orderId orderStatus shopId shopName
    items { itemId itemName itemPrice qty actualAmount itemTotalCommission }
  }
} pageInfo { scrollId hasNextPage }`;

const MINIMAL_FIELDS = `nodes {
  checkoutId purchaseTime
  estimatedTotalCommission grossCommission cappedCommission totalBrandCommission
} pageInfo { scrollId hasNextPage }`;

let syncInProgress = false;
let schemaReady = false;

async function ensureSchema() {
  if (schemaReady) return;
  await query("ALTER TABLE affiliate_events ADD COLUMN IF NOT EXISTS orders_count INTEGER NOT NULL DEFAULT 1");
  await query(`CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_events_external
    ON affiliate_events(platform, external_order_id)
    WHERE external_order_id IS NOT NULL AND external_order_id NOT LIKE 'manual:%'`);
  schemaReady = true;
}

function num(value) {
  const n = Number(value);
  return Number.isFinite(n) ? n : 0;
}

function mapStatus(node) {
  const raw = String(
    node.conversionStatus ||
    node.orders?.find(o => o.orderStatus)?.orderStatus ||
    ""
  ).toUpperCase();
  if (["COMPLETED", "VALIDATED", "APPROVED", "PAID"].includes(raw)) return "approved";
  if (["CANCELLED", "CANCELED", "INVALID", "REJECTED"].includes(raw)) return "cancelled";
  return "pending";
}

export function normalizeConversion(node) {
  const orders = Array.isArray(node.orders) ? node.orders : [];
  let gross = 0;
  for (const order of orders) {
    for (const item of order.items || []) {
      const actual = num(item.actualAmount);
      gross += actual > 0 ? actual : num(item.itemPrice) * Math.max(1, num(item.qty) || 1);
    }
  }
  const externalId = String(
    node.conversionId || node.checkoutId || orders[0]?.orderId || ""
  ).trim();
  if (!externalId) return null;
  const purchaseTime = num(node.purchaseTime);
  return {
    externalOrderId: `shopee:${externalId}`,
    grossAmount: Number(gross.toFixed(2)),
    commissionAmount: Number(num(node.estimatedTotalCommission ?? node.grossCommission).toFixed(2)),
    ordersCount: orders.length || 1,
    status: mapStatus(node),
    occurredAt: purchaseTime > 0 ? new Date(purchaseTime * 1000).toISOString() : null,
    raw: node
  };
}

async function fetchPage(collector, { start, end, scrollId, rich }) {
  const fields = rich ? RICH_FIELDS : MINIMAL_FIELDS;
  const scroll = scrollId ? `, scrollId:${JSON.stringify(scrollId)}` : "";
  const data = await collector.request(
    `{ conversionReport(purchaseTimeStart:${start}, purchaseTimeEnd:${end}${scroll}, limit:${PAGE_LIMIT}) { ${fields} } }`
  );
  const report = data.conversionReport;
  if (!report || !Array.isArray(report.nodes)) {
    throw new Error("conversionReport não retornou nodes. Confira a permissão da operação na Affiliate Open API.");
  }
  return report;
}

export async function syncShopeeAffiliate({ days = WINDOW_DAYS, collector = new ShopeeCollector() } = {}) {
  if (syncInProgress) return { status: "already_running", synced: 0 };
  syncInProgress = true;
  try {
    // Falha cedo e legível sem credenciais, antes de tocar no banco.
    if (!collector.appId || !collector.secret) {
      throw new Error("Credenciais ausentes: configure SHOPEE_APP_ID e SHOPEE_APP_SECRET no ambiente para sincronizar vendas da Shopee.");
    }
    await ensureSchema();
    const end = Math.floor(Date.now() / 1000);
    const start = end - Math.min(Math.max(Number(days) || WINDOW_DAYS, 1), WINDOW_DAYS) * 86400;

    let rich = true;
    let scrollId = "";
    let pages = 0;
    let fetched = 0;
    let synced = 0;
    let grossTotal = 0;
    let commissionTotal = 0;

    while (pages < MAX_PAGES) {
      let report;
      try {
        report = await fetchPage(collector, { start, end, scrollId, rich });
      } catch (error) {
        if (rich && pages === 0) { rich = false; continue; } // schema sem subcampos: tenta mínimo
        throw error;
      }
      pages++;
      fetched += report.nodes.length;
      for (const node of report.nodes) {
        const event = normalizeConversion(node);
        if (!event) continue;
        await query(
          `INSERT INTO affiliate_events(platform,external_order_id,gross_amount,commission_amount,orders_count,status,occurred_at,raw_data)
           VALUES('shopee',$1,$2,$3,$4,$5,$6,$7)
           ON CONFLICT(platform,external_order_id) WHERE external_order_id IS NOT NULL AND external_order_id NOT LIKE 'manual:%'
           DO UPDATE SET gross_amount=EXCLUDED.gross_amount,commission_amount=EXCLUDED.commission_amount,
             orders_count=EXCLUDED.orders_count,status=EXCLUDED.status,occurred_at=EXCLUDED.occurred_at,
             raw_data=EXCLUDED.raw_data,imported_at=NOW()`,
          [event.externalOrderId, event.grossAmount, event.commissionAmount, event.ordersCount,
           event.status, event.occurredAt, JSON.stringify({ source: "shopee_conversion_report", ...event.raw })]
        );
        synced++;
        grossTotal += event.grossAmount;
        commissionTotal += event.commissionAmount;
      }
      if (!report.pageInfo?.hasNextPage || !report.pageInfo?.scrollId) break;
      scrollId = report.pageInfo.scrollId;
    }

    return {
      status: "completed",
      platform: "shopee",
      windowDays: Math.round((end - start) / 86400),
      pages,
      fetched,
      synced,
      grossAmount: Number(grossTotal.toFixed(2)),
      commissionAmount: Number(commissionTotal.toFixed(2)),
      richFields: rich,
      syncedAt: new Date().toISOString()
    };
  } finally {
    syncInProgress = false;
  }
}
