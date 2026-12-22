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

    // Carrega o token persistido pelo OAuth para que a busca e o enriquecimento
    // de avaliações usem a mesma autorização, inclusive após reiniciar o Render.
    this.accessToken = this.accessToken || await getValidMercadoLivreAccessToken() || "";
    const safeLimit = Math.min(Math.max(Number(limit) || 20, 1), 50);
    const terms = CATEGORY_TERMS[category];
    const perTerm = Math.max(1, Math.ceil(safeLimit / terms.length));
    const byId = new Map();
    const queryErrors = [];

    // Mantém a busca clássica quando ela estiver liberada.
    for (const term of terms) {
      const params = new URLSearchParams({
        q: term,
        limit: String(Math.min(perTerm + 3, 50)),
        sort: "relevance"
      });
      try {
        const result = await this.request(`/sites/${SITE}/search?${params}`);
        for (const item of Array.isArray(result.results) ? result.results : []) {
          const normalized = this.normalize(item, category);
          if (normalized && !byId.has(normalized.externalId)) byId.set(normalized.externalId, normalized);
        }
      } catch (error) {
        queryErrors.push({ term, message: error.message, status: error.status || null });
        if ([401, 403].includes(error.status)) break;
      }
      if (byId.size >= safeLimit) break;
    }

    if (byId.size) {
      const products = [...byId.values()].slice(0, safeLimit);
      await this.enrichReviews(products);
      this.lastDiagnostics = {
        mode: "classic_search",
        category,
        legacySearchStatus: 200,
        catalogProductsChecked: 0,
        winnerListingsFound: products.length,
        productsReturned: products.length,
        warnings: []
      };
      return products;
    }

    const blockedError = queryErrors.find(x => x.status === 403);
    if (blockedError) {
      const products = await this.searchCatalog({ category, limit: safeLimit });
      this.lastDiagnostics = {
        mode: "catalog_fallback",
        category,
        legacySearchStatus: 403,
        catalogProductsChecked: this.catalogProductsChecked || 0,
        winnerListingsFound: products.length,
        productsReturned: products.length,
        warnings: products.length
          ? ["Busca clássica retornou 403; resultados obtidos pelo catálogo e por publicações vencedoras."]
          : ["Busca clássica retornou 403; nenhum produto do catálogo consultado apresentou buy_box_winner acessível."]
      };
      return products;
    }

    if (queryErrors.length) {
      const error = new Error(queryErrors[0].message);
      error.details = queryErrors;
      throw error;
    }

    this.lastDiagnostics = {
      mode: "classic_search",
      category,
      legacySearchStatus: 200,
      catalogProductsChecked: 0,
      winnerListingsFound: 0,
      productsReturned: 0,
      warnings: []
    };
    return [];
  }

  async searchCatalog({ category, limit }) {
    const terms = CATEGORY_TERMS[category];
    const productsById = new Map();
    const processedProductIds = new Set();
    const offersByItemId = new Map();
    const detailBudget = Math.min(Math.max(limit * 2, 12), 30);
    let detailsChecked = 0;
    this.catalogProductsChecked = 0;

    for (const term of terms) {
      const params = new URLSearchParams({
        status: "active",
        site_id: SITE,
        q: term,
        limit: "10"
      });
      let response;
      try {
        response = await this.request(`/products/search?${params}`);
      } catch (error) {
        // Não transforma falhas de catálogo em ofertas fictícias.
        this.lastCatalogError = error.message;
        continue;
      }

      const results = Array.isArray(response.results) ? response.results : [];
      for (const product of results) {
        if (product?.id) productsById.set(String(product.id), product);
      }

      for (const product of results) {
        if (!product?.id || processedProductIds.has(String(product.id))) continue;
        processedProductIds.add(String(product.id));
        if (detailsChecked >= detailBudget || offersByItemId.size >= limit) break;
        detailsChecked++;
        this.catalogProductsChecked = detailsChecked;

        let detail;
        try {
          detail = await this.request(`/products/${encodeURIComponent(product.id)}`);
        } catch (error) {
          this.lastCatalogError = error.message;
          continue;
        }

        const candidates = [detail];
        // Produtos pai não são compráveis. Percorremos filhos específicos quando existirem.
        for (const childId of (Array.isArray(detail.children_ids) ? detail.children_ids : []).slice(0, 4)) {
          if (detailsChecked >= detailBudget) break;
          detailsChecked++;
          this.catalogProductsChecked = detailsChecked;
          try {
            candidates.push(await this.request(`/products/${encodeURIComponent(childId)}`));
          } catch (error) {
            this.lastCatalogError = error.message;
          }
        }

        for (const candidate of candidates) {
          if (offersByItemId.size >= limit) break;
          let winner = candidate?.buy_box_winner;
          // Produtos pai com pickers (tamanho/cor) têm buy_box_winner null.
          // /products/{id}/items lista os anúncios do catálogo com preço/link.
          if (!winner?.item_id && candidate?.id) {
            try {
              const offers = await this.request(`/products/${encodeURIComponent(candidate.id)}/items?limit=20`);
              const rows = (Array.isArray(offers.results) ? offers.results : [])
                .filter(r => (r.item_id || r.id) && Number(r.price) > 0)
                .sort((a,b) => Number(a.price)-Number(b.price));
              const best = rows[Math.floor(rows.length/2)] || rows[0];
              if (best) winner = { item_id: best.item_id || best.id, price: best.price, seller_id: best.seller_id ?? best.seller?.id, shipping: best.shipping, available_quantity: best.available_quantity, sold_quantity: best.sold_quantity, permalink: best.permalink };
            } catch (error) { this.lastCatalogError = error.message; }
          }
          const itemId = winner?.item_id;
          if (!itemId || offersByItemId.has(String(itemId))) continue;

          let item = null;
          try {
            item = await this.request(`/items/${encodeURIComponent(itemId)}`);
          } catch (error) {
            // Os dados de preço, vendedor e envio da buy_box_winner ainda permitem
            // exibir a página de catálogo; sem permalink do anúncio, não há publicação.
            this.lastCatalogError = error.message;
          }

          let reviews = null;
          try {
            reviews = await this.request(`/reviews/item/${encodeURIComponent(itemId)}?limit=1&offset=0`);
          } catch (error) {
            this.lastCatalogError = error.message;
          }

          const normalized = this.normalizeCatalogWinner({
            category,
            catalog: candidate,
            winner,
            item,
            reviews
          });
          if (normalized) offersByItemId.set(String(itemId), normalized);
        }
      }

      if (detailsChecked >= detailBudget || offersByItemId.size >= limit) break;
    }

    this.catalogProductsChecked = detailsChecked;
    return [...offersByItemId.values()].slice(0, limit);
  }

  normalizeCatalogWinner({ category, catalog, winner, item, reviews }) {
    const itemId = String(winner?.item_id || item?.id || "");
    const price = Number(item?.price ?? winner?.price);
    const productUrl = item?.permalink || winner?.permalink || catalog?.permalink;
    if (!itemId || !productUrl || !/^https?:\/\//i.test(productUrl) || !Number.isFinite(price) || price <= 0) return null;

    const ratingValue = reviews?.rating_average;
    const reviewTotal = reviews?.paging?.total;
    const rating = ratingValue === null || ratingValue === undefined || ratingValue === ""
      ? null : Number(ratingValue);
    const reviewCount = reviewTotal === null || reviewTotal === undefined || reviewTotal === ""
      ? null : Number(reviewTotal);
    const freeShipping = item?.shipping?.free_shipping ?? winner?.shipping?.free_shipping ?? null;
    const thumbnail = item?.thumbnail || catalog?.pictures?.[0]?.url || null;

    return {
      platform: "mercado_livre",
      externalId: itemId,
      title: String(item?.title || catalog?.name || "").trim(),
      category,
      productUrl,
      affiliateUrl: null,
      imageUrl: thumbnail ? String(thumbnail).replace(/^http:/, "https:") : null,
      currentPrice: price,
      previousPrice: null,
      shippingCost: freeShipping === true ? 0 : null,
      rating: Number.isFinite(rating) ? rating : null,
      reviewCount: Number.isFinite(reviewCount) ? reviewCount : null,
      salesCount: Number(item?.sold_quantity ?? winner?.sold_quantity) || 0,
      competitorPrice: null,
      sourceType: "platform",
      sourceRef: "mercado_livre_catalog_buy_box_winner",
      metadata: {
        catalogProductId: catalog?.id || null,
        catalogProductUrl: catalog?.permalink || null,
        catalogDomainId: catalog?.domain_id || null,
        sellerId: item?.seller?.id ?? winner?.seller_id ?? null,
        availableQuantity: Number(item?.available_quantity ?? winner?.available_quantity) || 0,
        freeShipping,
        reviewLookupSucceeded: Boolean(reviews && Number.isFinite(Number(reviews.paging?.total))),
        reviewsSource: reviews ? "official_item_reviews_api" : null,
        affiliateLinkAvailable: false,
        priceHistorySource: null,
        listingDetailsAvailable: Boolean(item?.permalink)
      }
    };
  }

  async enrichReviews(products) {
    if (!this.accessToken || this.reviewEnrichmentLimit <= 0) return;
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
