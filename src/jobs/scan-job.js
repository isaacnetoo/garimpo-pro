import { config } from "../config.js";
import { ShopeeCollector } from "../collectors/shopee/index.js";
import { MercadoLivreCollector } from "../collectors/mercado-livre/index.js";
import { evaluateAndSave } from "../services/offer-service.js";
import { query } from "../db.js";
import { enqueueQualifiedOffer } from "../services/publication-service.js";

const collectors = {
  shopee: new ShopeeCollector(),
  mercado_livre: new MercadoLivreCollector()
};
const categoryOrder = ["perfumaria", "tenis", "camisetas", "geral"];
let scanInProgress = false;

function buildQuotas(weights, totalPerPlatform = 80) {
  const entries = categoryOrder.map(key => ({
    key,
    weight: Math.max(0, Number(weights?.[key] ?? 0))
  }));
  const weightTotal = entries.reduce((sum, item) => sum + item.weight, 0);
  if (!weightTotal) return entries.map(item => ({ ...item, limit: 0 }));

  const exact = entries.map(item => ({
    ...item,
    raw: totalPerPlatform * item.weight / weightTotal
  }));
  const quotas = exact.map(item => ({ ...item, limit: Math.floor(item.raw), remainder: item.raw % 1 }));
  let left = totalPerPlatform - quotas.reduce((sum, item) => sum + item.limit, 0);
  quotas.sort((a, b) => b.remainder - a.remainder);
  for (let i = 0; i < left; i++) quotas[i % quotas.length].limit++;
  return quotas.sort((a, b) => categoryOrder.indexOf(a.key) - categoryOrder.indexOf(b.key));
}

export async function runScan() {
  if (scanInProgress) {
    return { status: "already_running", found: 0, qualified: 0, rejected: 0 };
  }
  scanInProgress = true;
  const started = Date.now();
  let logId = null;
  let found = 0, qualified = 0, rejected = 0;
  const errors = [];
  const sourceDiagnostics = [];
  const enabledPlatforms = [
    ["shopee", config.platforms.shopee.enabled],
    ["mercado_livre", config.platforms.mercadoLivre.enabled]
  ].filter(([, enabled]) => enabled).map(([name]) => name);

  try {
    const log = await query("INSERT INTO scan_logs(status) VALUES('running') RETURNING id");
    logId = log.rows[0].id;
    const weightsResult = await query("SELECT value FROM app_settings WHERE key='category_weights'");
    const quotas = buildQuotas(weightsResult.rows[0]?.value, 80);

    for (const [platform, enabled] of [
      ["shopee", config.platforms.shopee.enabled],
      ["mercado_livre", config.platforms.mercadoLivre.enabled]
    ]) {
      if (!enabled) continue;
      for (const { key: category, limit } of quotas) {
        if (!limit) continue;
        try {
          const products = await collectors[platform].search({ category, limit });
          if (collectors[platform].lastDiagnostics) sourceDiagnostics.push(collectors[platform].lastDiagnostics);
          found += products.length;
          for (const product of products) {
            const result = await evaluateAndSave(product);
            result.status === "qualified" ? qualified++ : rejected++;
            if (result.status === "qualified") {
              try {
                const queued = await enqueueQualifiedOffer(result.id);
                if (queued.queued) console.log(`Oferta ${result.id}: ${queued.queued} publicação(ões) enfileirada(s).`);
              } catch (queueError) {
                errors.push({ platform, category, productId: result.id, stage: "publication_queue", message: queueError.message });
              }
            }
          }
        } catch (error) {
          errors.push({ platform, category, message: error.message });
        }
      }
    }

    if (!enabledPlatforms.length) errors.push({ stage: "configuration", message: "Nenhum coletor está habilitado. Defina MELI_ENABLED=true no .env para ativar a busca pública do Mercado Livre; Shopee depende das credenciais oficiais." });
    const status = errors.length
      ? (found ? "completed_with_errors" : "blocked_pending_integrations")
      : "completed";
    await query(
      "UPDATE scan_logs SET finished_at=NOW(),status=$2,products_found=$3,products_qualified=$4,products_rejected=$5,details=$6 WHERE id=$1",
      [logId, status, found, qualified, rejected, JSON.stringify({ errors, quotas, sourceDiagnostics })]
    );
    return { scanId: logId, status, found, qualified, rejected, errors, quotas, enabledPlatforms, sourceDiagnostics, durationMs: Date.now() - started };
  } catch (error) {
    if (logId !== null) {
      await query(
        "UPDATE scan_logs SET finished_at=NOW(),status='failed',details=$2 WHERE id=$1",
        [logId, JSON.stringify([{ message: error.message }])]
      ).catch(() => {});
    }
    throw error;
  } finally {
    scanInProgress = false;
  }
}
