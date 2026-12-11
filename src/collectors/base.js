/**
 * Contrato esperado de cada coletor:
 * async search({ category, limit }) => Product[]
 *
 * Produto padronizado:
 * {
 *  platform, externalId, title, category, productUrl, imageUrl,
 *  currentPrice, averagePrice90d, competitorPrice, shippingCost,
 *  rating, reviewCount, salesCount, couponDiscount
 * }
 */
export class BaseCollector {
  constructor(platform) { this.platform = platform; }
  async search() {
    throw new Error(`${this.platform}: coletor ainda não configurado.`);
  }
}