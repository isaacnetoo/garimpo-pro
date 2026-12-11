/**
 * Pontuação determinística (0–100). Não confia em previousPrice nem em
 * preço "de/por": averagePrice90d deve vir do histórico verificado.
 */
const clamp = (n, min, max) => Math.max(min, Math.min(max, n));
const numberOrNull = value => {
  if (value === null || value === undefined || value === "") return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
};

export function validateReputation(product, options = {}) {
  const minRating = Number(options.minRating ?? 4.5);
  const minReviews = Number(options.minReviews ?? 20);
  const rating = numberOrNull(product.rating);
  const reviews = numberOrNull(product.reviewCount);

  if (rating === null || reviews === null) {
    return { eligible: false, reason: "Avaliação ou quantidade de avaliações indisponível." };
  }
  if (rating < minRating) {
    return { eligible: false, reason: `Nota inferior a ${minRating}.` };
  }
  if (reviews < minReviews) {
    return { eligible: false, reason: `Menos de ${minReviews} avaliações.` };
  }
  return { eligible: true };
}

export function scoreDeal(product, options = {}) {
  const minScore = Number(options.minScore ?? 75);
  const reputation = validateReputation(product, options);
  if (!reputation.eligible) {
    return { eligible: false, score: 0, reason: reputation.reason, breakdown: null };
  }

  const current = numberOrNull(product.currentPrice);
  const average90 = numberOrNull(product.averagePrice90d);
  const competitor = numberOrNull(product.competitorPrice);
  const shipping = numberOrNull(product.shippingCost) ?? 0;
  const rating = numberOrNull(product.rating);
  const reviews = numberOrNull(product.reviewCount);
  const sales = Math.max(0, numberOrNull(product.salesCount) ?? 0);

  if (!(current > 0) || !(average90 > 0)) {
    return {
      eligible: false,
      score: 0,
      reason: "Histórico real de preços dos últimos 90 dias ainda indisponível.",
      breakdown: null,
      metrics: { effectivePrice: current && current > 0 ? current + shipping : null }
    };
  }
  if (shipping < 0) {
    return { eligible: false, score: 0, reason: "Custo de frete inválido.", breakdown: null };
  }

  const effectivePrice = current + shipping;
  const historicalDiscount = clamp(((average90 - effectivePrice) / average90) * 100, 0, 100);
  const priceScore = clamp((historicalDiscount / 25) * 35, 0, 35);

  let comparisonScore = 0;
  if (competitor > 0) {
    const diff = ((competitor - effectivePrice) / competitor) * 100;
    comparisonScore = clamp((diff / 15) * 25, 0, 25);
  }

  const ratingScore = clamp(((rating - 4.5) / 0.5) * 8 + 8, 0, 16);
  const reviewScore = clamp((Math.log10(Math.max(reviews, 1)) / 4) * 4, 0, 4);
  const qualityScore = ratingScore + reviewScore;

  const coupon = Math.max(0, numberOrNull(product.couponDiscount) ?? 0);
  const shippingBenefit = shipping === 0 ? 3 : 0;
  const promoScore = clamp((historicalDiscount / 20) * 5 + (coupon > 0 ? 2 : 0) + shippingBenefit, 0, 10);
  const demandScore = clamp((Math.log10(Math.max(sales, 1)) / 5) * 10, 0, 10);
  const total = Math.round(priceScore + comparisonScore + qualityScore + promoScore + demandScore);

  return {
    eligible: total >= minScore,
    score: total,
    reason: total >= minScore ? "Oferta aprovada automaticamente." : `Pontuação abaixo do mínimo de ${minScore}.`,
    breakdown: {
      historicalPrice: Number(priceScore.toFixed(2)),
      competitorComparison: Number(comparisonScore.toFixed(2)),
      productQuality: Number(qualityScore.toFixed(2)),
      promotionAndShipping: Number(promoScore.toFixed(2)),
      demand: Number(demandScore.toFixed(2))
    },
    metrics: {
      effectivePrice: Number(effectivePrice.toFixed(2)),
      historicalDiscountPercent: Number(historicalDiscount.toFixed(2)),
      averagePrice90d: Number(average90.toFixed(2))
    }
  };
}
