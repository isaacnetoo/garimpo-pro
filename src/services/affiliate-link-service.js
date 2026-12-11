/**
 * Provider contract. A connector must be implemented against current official
 * docs and account permissions before it can create a real affiliate URL.
 */
export async function createAffiliateLink(platform, productUrl, context = {}) {
  if (!productUrl || !/^https?:\/\//i.test(productUrl)) throw new Error("URL do produto inválida.");
  if (platform === "shopee") {
    if (!process.env.SHOPEE_APP_ID || !process.env.SHOPEE_APP_SECRET) return { status:"waiting_credentials", affiliateUrl:null, message:"Configure SHOPEE_APP_ID e SHOPEE_APP_SECRET no .env." };
    const { ShopeeCollector } = await import("../collectors/shopee/index.js");
    const affiliateUrl = await new ShopeeCollector().generateShortLink(productUrl, `garimpo_${context.offerId || "offer"}`);
    return { status:"created", affiliateUrl, message:"Link de afiliado gerado pela Shopee Open API." };
  }
  if (platform === "mercado_livre") {
    return { status:"connector_pending", affiliateUrl:null, message:"A geração automática depende de confirmar a API e as permissões disponíveis para esta conta de afiliado." };
  }
  return { status:"unsupported", affiliateUrl:null, message:"Plataforma sem conector de afiliados." };
}
