import test from "node:test";
import assert from "node:assert/strict";
import { MercadoLivreCollector } from "../src/collectors/mercado-livre/index.js";

const item = {
  id: "MLB123", title: "Tênis casual", price: 199.9, original_price: 299.9,
  permalink: "https://produto.mercadolivre.com.br/MLB-123", thumbnail: "http://img.test/a.jpg",
  sold_quantity: 42, available_quantity: 8, condition: "new",
  shipping: { free_shipping: true }, seller: { id: 77 }
};

test("normaliza resultado do Mercado Livre sem inventar reputação", () => {
  const collector = new MercadoLivreCollector({ fetchImpl: async () => {}, requestDelayMs: 0 });
  const product = collector.normalize(item, "tenis");
  assert.equal(product.platform, "mercado_livre");
  assert.equal(product.externalId, "MLB123");
  assert.equal(product.currentPrice, 199.9);
  assert.equal(product.previousPrice, null);
  assert.equal(product.rating, null);
  assert.equal(product.reviewCount, null);
  assert.equal(product.shippingCost, 0);
  assert.equal(product.imageUrl, "https://img.test/a.jpg");
});

test("busca no endpoint oficial e limita quantidade", async () => {
  let requested = "";
  const collector = new MercadoLivreCollector({ fetchImpl: async (url) => {
    requested = String(url);
    return { ok: true, json: async () => ({ results: [item] }) };
  }, requestDelayMs: 0 });
  const products = await collector.search({ category: "tenis", limit: 100 });
  assert.equal(products.length, 1);
  assert.match(requested, /api\.mercadolibre\.com\/sites\/MLB\/search/);
  assert.match(requested, /limit=/);
});

test("rejeita categoria desconhecida", async () => {
  const collector = new MercadoLivreCollector();
  await assert.rejects(() => collector.search({ category: "inexistente" }), /Categoria não reconhecida/);
});

test("propaga erros HTTP da API", async () => {
  const collector = new MercadoLivreCollector({ fetchImpl: async () => ({ ok: false, status: 429, text: async () => "rate limit" }), requestDelayMs: 0 });
  await assert.rejects(() => collector.search({ category: "tenis" }), /HTTP 429/);
});


test("enriquece reputação pela API oficial de opiniões quando há token", async () => {
  const calls = [];
  const collector = new MercadoLivreCollector({
    accessToken: "test-token", requestDelayMs: 0, reviewEnrichmentLimit: 1,
    fetchImpl: async url => {
      calls.push(String(url));
      if (String(url).includes("/reviews/item/")) return { ok: true, json: async () => ({ rating_average: 4.8, paging: { total: 125 } }) };
      return { ok: true, json: async () => ({ results: [item] }) };
    }
  });
  const products = await collector.search({ category: "tenis", limit: 1 });
  assert.equal(products[0].rating, 4.8);
  assert.equal(products[0].reviewCount, 125);
  assert.ok(calls.some(url => url.includes("/reviews/item/MLB123")));
});
