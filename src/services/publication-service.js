import { query } from "../db.js";

export function buildOfferMessage(offer) {
  if (!offer?.affiliate_url) throw new Error("Oferta sem link de afiliado válido.");
  const price = Number(offer.current_price).toFixed(2).replace(".", ",");
  return `🛍️ ${offer.title}\\n\\n💥 Por R$ ${price}\\n\\n🛒 Compre aqui: ${offer.affiliate_url}\\n\\n⚠️ Preço e estoque podem mudar.`;
}

// Enfileira uma oferta qualificada uma única vez por grupo selecionado.
export async function enqueueQualifiedOffer(offerId) {
  const found = await query("SELECT id,title,current_price,affiliate_url,status FROM offers WHERE id=$1", [offerId]);
  if (!found.rowCount) return { queued: 0, reason: "offer_not_found" };
  const offer = found.rows[0];
  if (offer.status !== "qualified") return { queued: 0, reason: "not_qualified" };
  if (!offer.affiliate_url) return { queued: 0, reason: "missing_affiliate_link" };
  const groups = await query("SELECT id FROM publication_groups WHERE platform='whatsapp' AND active=true ORDER BY id");
  if (groups.rowCount < 2 || groups.rowCount > 5) return { queued: 0, reason: "invalid_destination_count", destinations: groups.rowCount };
  const message = buildOfferMessage(offer);
  let queued = 0;
  for (const group of groups.rows) {
    const result = await query(`INSERT INTO publications(offer_id,group_id,message,status) VALUES($1,$2,$3,'queued') ON CONFLICT(offer_id,group_id) DO NOTHING`, [offer.id, group.id, message]);
    queued += result.rowCount;
  }
  return { queued, destinations: groups.rowCount, reason: queued ? "queued" : "already_queued" };
}
