import { query } from "../db.js";
import { scoreDeal, validateReputation } from "./deal-scorer.js";

const validPlatforms = new Set(["shopee", "mercado_livre", "rss", "telegram", "website", "whatsapp", "channel"]);
const validCategories = new Set(["perfumaria", "tenis", "camisetas", "geral"]);

export async function evaluateAndSave(product) {
  if (!product || !validPlatforms.has(product.platform)) throw new Error("Plataforma inválida.");
  if (!product.externalId || !String(product.externalId).trim()) throw new Error("Identificador externo obrigatório.");
  if (!product.title || !String(product.title).trim()) throw new Error("Título obrigatório.");
  if (!validCategories.has(product.category)) throw new Error("Categoria inválida.");
  const currentPrice = Number(product.currentPrice);
  if (!Number.isFinite(currentPrice) || currentPrice <= 0) throw new Error("Preço atual inválido.");
  let productUrl;
  try { productUrl = new URL(product.productUrl); } catch { throw new Error("URL do produto inválida."); }
  if (!["http:", "https:"].includes(productUrl.protocol)) throw new Error("URL do produto deve usar HTTP ou HTTPS.");

  const [qualification, history] = await Promise.all([
    query("SELECT value FROM app_settings WHERE key='qualification'"),
    query(
      `SELECT COUNT(*) FILTER (WHERE ph.observed_at >= NOW() - INTERVAL '90 days')::int samples,
              AVG(ph.price) FILTER (WHERE ph.observed_at >= NOW() - INTERVAL '90 days')::numeric(12,2) average_price,
              MIN(ph.observed_at) oldest_observation,
              MAX(ph.observed_at) newest_observation
         FROM price_history ph
         JOIN offers o ON o.id=ph.offer_id
        WHERE o.platform=$1 AND o.external_id=$2`,
      [product.platform, String(product.externalId)]
    )
  ]);

  const settings = qualification.rows[0]?.value || {};
  const stats = history.rows[0] || {};
  const has90DayHistory = Number(stats.samples) >= 2 &&
    stats.oldest_observation &&
    new Date(stats.oldest_observation).getTime() <= Date.now() - 90 * 24 * 60 * 60 * 1000;
  const averagePrice90d = has90DayHistory ? Number(stats.average_price) : null;
  const normalized = { ...product, currentPrice, averagePrice90d };
  const reputation = validateReputation(normalized, settings);
  const evaluation = scoreDeal(normalized, settings);
  let status = "rejected";
  if (reputation.eligible && evaluation.eligible) {
    status = "qualified";
  } else if (!reputation.eligible && /indisponível/i.test(reputation.reason || "")) {
    status = "pending_data";
  } else if (reputation.eligible && /histórico real de preços dos últimos 90 dias ainda indisponível/i.test(evaluation.reason || "")) {
    status = "monitoring";
  }
  const reason = !reputation.eligible ? reputation.reason : (!evaluation.eligible ? evaluation.reason : null);

  const result = await query(
    `INSERT INTO offers(platform,external_id,title,category,product_url,affiliate_url,image_url,current_price,previous_price,rating,review_count,score,status,rejection_reason,evaluation,source_type,source_ref,last_seen_at)
     VALUES($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16,$17,NOW())
     ON CONFLICT(platform,external_id) DO UPDATE SET
       title=EXCLUDED.title,category=EXCLUDED.category,product_url=EXCLUDED.product_url,
       affiliate_url=COALESCE(EXCLUDED.affiliate_url,offers.affiliate_url),
       image_url=EXCLUDED.image_url,current_price=EXCLUDED.current_price,
       previous_price=EXCLUDED.previous_price,rating=EXCLUDED.rating,
       review_count=EXCLUDED.review_count,score=EXCLUDED.score,status=EXCLUDED.status,
       rejection_reason=EXCLUDED.rejection_reason,evaluation=EXCLUDED.evaluation,
       source_type=EXCLUDED.source_type,source_ref=EXCLUDED.source_ref,
       last_seen_at=NOW(),updated_at=NOW()
     RETURNING id,status,score`,
    [product.platform,String(product.externalId),String(product.title).trim(),product.category,
      productUrl.toString(),product.affiliateUrl||null,product.imageUrl||null,currentPrice,
      product.previousPrice==null?null:Number(product.previousPrice),
      product.rating==null?null:Number(product.rating),product.reviewCount==null?null:Number(product.reviewCount),
      evaluation.score,status,reason,JSON.stringify({...evaluation,reputation,sourceMetadata:product.metadata||null,priceHistory:{
        samples:Number(stats.samples||0),verified90Days:Boolean(has90DayHistory),
        averagePrice90d:averagePrice90d
      }}),product.sourceType||"platform",product.sourceRef||null]
  );

  // Guarda no máximo uma amostra por produto por hora para evitar inflação artificial.
  await query(
    `INSERT INTO price_history(offer_id,price)
     SELECT $1,$2
      WHERE NOT EXISTS (
        SELECT 1 FROM price_history
         WHERE offer_id=$1 AND observed_at >= NOW() - INTERVAL '1 hour'
      )`,
    [result.rows[0].id,currentPrice]
  );

  return {
    ...result.rows[0],
    evaluation,
    reputation,
    priceHistory: {
      samples: Number(stats.samples || 0),
      verified90Days: Boolean(has90DayHistory),
      averagePrice90d
    }
  };
}
