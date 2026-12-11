import { config } from "../../config.js";

export function formatOffer(offer, affiliateUrl) {
  const price = Number(offer.current_price).toFixed(2).replace(".", ",");
  return `🛍️ ${offer.title}\n\n💥 *Por R$ ${price}*\n\n🛒 Compre aqui 👉 ${affiliateUrl}\n\n⚠️ *Promoção sujeita à alteração de preço e estoque do site*`;
}

export async function publishToAllGroups(message) {
  if (!config.whatsapp.enabled) {
    return { published: false, reason: "Publicador desativado: integração autorizada ainda não configurada." };
  }
  if (!config.whatsapp.apiUrl || !config.whatsapp.token || !config.whatsapp.groupIds.length) {
    throw new Error("Configure um provedor autorizado e os destinos de WhatsApp.");
  }
  // Adaptador deliberadamente neutro: integrar somente com provedor e método
  // oficialmente compatíveis com grupos existentes.
  throw new Error("Adaptador de WhatsApp aguardando definição do provedor e validação do suporte a grupos.");
}