import test from "node:test";
import assert from "node:assert/strict";
import { scoreDeal, validateReputation } from "../src/services/deal-scorer.js";

const base = {
  platform: "mercado_livre",
  externalId: "123",
  title: "Produto teste",
  category: "perfumaria",
  productUrl: "https://example.com/item",
  currentPrice: 70,
  averagePrice90d: 100,
  competitorPrice: 95,
  shippingCost: 0,
  rating: 4.8,
  reviewCount: 300,
  salesCount: 500
};

test("reprova produto com nota inferior a 4,5", () => {
  assert.equal(validateReputation({ ...base, rating: 4.4 }).eligible, false);
});

test("reprova produto com menos de 20 avaliações", () => {
  assert.equal(validateReputation({ ...base, reviewCount: 19 }).eligible, false);
});

test("não presume promoção sem histórico de preço", () => {
  const result = scoreDeal({ ...base, averagePrice90d: null });
  assert.equal(result.eligible, false);
});

test("calcula pontuação para produto elegível", () => {
  const result = scoreDeal(base);
  assert.ok(result.score >= 0 && result.score <= 100);
  assert.equal(result.eligible, result.score >= 75);
});

test("usa critérios configuráveis de reputação e pontuação", () => {
  assert.equal(validateReputation({ ...base, rating: 4.4 }, { minRating: 4.3 }).eligible, true);
  assert.equal(validateReputation({ ...base, reviewCount: 10 }, { minReviews: 10 }).eligible, true);
  assert.equal(scoreDeal(base, { minScore: 100 }).eligible, false);
});

test("não aceita frete negativo", () => {
  const result = scoreDeal({ ...base, shippingCost: -5 });
  assert.equal(result.eligible, false);
  assert.match(result.reason, /frete inválido/i);
});

test("não pontua sem histórico real", () => {
  const result = scoreDeal({ ...base, averagePrice90d: undefined });
  assert.equal(result.eligible, false);
  assert.equal(result.score, 0);
});
