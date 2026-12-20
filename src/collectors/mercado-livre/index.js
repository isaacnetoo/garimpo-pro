import { BaseCollector } from "../base.js";
import { getValidMercadoLivreAccessToken } from "../../services/mercado-livre-oauth.js";

const API = "https://api.mercadolibre.com";
const SITE = "MLB";
const CATEGORY_TERMS = {
  perfumaria: ["perfume feminino", "perfume masculino", "kit perfume", "hidratante corporal", "cuidados pessoais"],
  tenis: ["tenis masculino", "tenis feminino", "tenis casual", "tenis corrida", "tenis esportivo"],
  camisetas: ["camiseta masculina", "camiseta feminina", "camiseta algodao", "camiseta basica"],
  geral: ["ofertas", "acessorios", "utilidades domesticas", "mochila", "eletronicos"]
};
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));

export class MercadoLivreCollector extends BaseCollector {
  constructor({ fetchImpl = fetch, accessToken = process.env.MELI_ACCESS_TOKEN || "", reviewEnrichmentLimit = 20, requestDelayMs = 120 } = {}) {
    super("mercado_livre");
    this.fetch = fetchImpl;
    this.accessToken = accessToken;
    this.reviewEnrichmentLimit = reviewEnrichmentLimit;
    this.requestDelayMs = requestDelayMs;
    this.lastRequestAt = 0;
  }

  async request(path) {
    const wait = Math.max(0, this.requestDelayMs - (Date.now() - this.lastRequestAt));
    if (wait) await sleep(wait);
    this.lastRequestAt = Date.now();
    const headers = { Accept: "application/json", "User-Agent": "GarimpoPro/1.0" };
    const accessToken = this.accessToken || await getValidMercadoLivreAccessToken();
    if (accessToken) headers.Authorization = `Bearer ${accessToken}`;
    const response = await this.fetch(`${API}${path}`, { headers, signal: AbortSignal.timeout(20000) });
    if (!response.ok) {
      const body = await response.text().catch(() => "");
      const suffix = response.status === 403
        ? " O Mercado Livre negou acesso a este recurso para esta aplicação/token; verifique a aprovação e as permissões no DevCenter."
        : response.status === 401 ? " O access token está ausente, inválido ou expirado."
        : response.status === 429 ? " Limite de requisições atingido; tente novamente mais tarde." : "";
      const error = new Error(`Mercado Livre API HTTP ${response.status}: ${body.slice(0, 180)}.${suffix}`);
      error.status = response.status;
      throw error;
    }
    return response.json();
  }

  async search({ category, limit = 20 }) {
    if (!CATEGORY_TERMS[category]) throw new Error(`Categoria não reconhecida: ${category}`);
    // Capture the persisted OAuth token so review enrichment also runs when the token came from PostgreSQL.
    this.accessToken = this.accessToken || await getValidMercadoLivreAccessToken() || "";
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
    const terms = CATEGORY_TERMS[category];
    const perTerm = Math.max(1, Math.ceil(safeLimit / terms.length));
    const byId = new Map();
    const queryErrors = [];

    // Consultas independentes por intenção de compra reduzem o viés de um único termo.
    for (const term of terms) {
      const params = new URLSearchParams({ q: term, limit: String(Math.min(perTerm + 3, 50)), sort: "relevance" });
      try {
        const result = await this.request(`/sites/${SITE}/search?${params}`);
        for (const item of Array.isArray(result.results) ? result.results : []) {
          const normalized = this.normalize(item, category);
          if (normalized && !byId.has(normalized.externalId)) byId.set(normalized.externalId, normalized);
        }
      } catch (error) {
        queryErrors.push({ term, message: error.message, status: error.status || null });
        // Um bloqueio geral do endpoint não será mascarado repetindo a mesma chamada.
        if ([401, 403].includes(error.status)) break;
      }
    }

    if (!byId.size && queryErrors.length) {
      const error = new Error(queryErrors[0].message);
      error.details = queryErrors;
      throw error;
    }

    const products = [...byId.values()].slice(0, safeLimit);
    // A API oficial de opiniões fornece rating_average e paging.total. Requer token.
    if (this.accessToken && this.reviewEnrichmentLimit > 0) {
      const targets = products.slice(0, Math.min(this.reviewEnrichmentLimit, products.length));
      for (const product of targets) {
        try {
          const reviews = await this.request(`/reviews/item/${encodeURIComponent(product.externalId)}?limit=1&offset=0`);
          product.rating = Number.isFinite(Number(reviews.rating_average)) ? Number(reviews.rating_average) : null;
          product.reviewCount = Number.isFinite(Number(reviews.paging?.total)) ? Number(reviews.paging.total) : null;
          product.metadata.reviewsSource = "official_item_reviews_api";
        } catch (error) {
          product.metadata.reviewLookupError = error.message;
        }
      }
    }

    return products;
  }

  normalize(item, category) {
    const price = Number(item.price);
    if (!item.id || !item.permalink || !Number.isFinite(price) || price <= 0) return null;
    const shipping = item.shipping?.free_shipping === true ? 0 : null;
    return {
      platform: "mercado_livre",
      externalId: String(item.id),
      title: String(item.title || "").trim(),
      category,
      productUrl: item.permalink,
      imageUrl: item.thumbnail ? item.thumbnail.replace(/^http:/, "https:") : null,
      currentPrice: price,
      // O preço original do anúncio não é tratado como histórico real de 90 dias.
      previousPrice: null,
      shippingCost: shipping,
      rating: null,
      reviewCount: null,
      salesCount: Number(item.sold_quantity) || 0,
      competitorPrice: null,
      sourceType: "platform",
      sourceRef: "mercado_livre_public_search",
      metadata: {
        currency: item.currency_id || "BRL",
        condition: item.condition || null,
        availableQuantity: Number(item.available_quantity) || 0,
        sellerId: item.seller?.id || null,
        freeShipping: item.shipping?.free_shipping === true,
        permalink: item.permalink,
        reviewsSource: null
      }
    };
  }
}
