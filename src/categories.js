export const categoryWeights = [
  { key: "perfumaria", label: "Perfumaria e cuidados pessoais", weight: 50 },
  { key: "tenis", label: "Tênis", weight: 25 },
  { key: "camisetas", label: "Camisetas", weight: 15 },
  { key: "geral", label: "Artigos em geral", weight: 10 }
];

export function getCategoryQuota(total) {
  const raw = categoryWeights.map(c => ({ ...c, exact: total * c.weight / 100 }));
  const result = raw.map(c => ({ ...c, count: Math.floor(c.exact), remainder: c.exact % 1 }));
  let remaining = total - result.reduce((sum, c) => sum + c.count, 0);
  result.sort((a, b) => b.remainder - a.remainder);
  for (let i = 0; i < remaining; i++) result[i].count++;
  return result.sort((a, b) => categoryWeights.findIndex(x => x.key === a.key) - categoryWeights.findIndex(x => x.key === b.key))
    .map(({ key, label, weight, count }) => ({ key, label, weight, count }));
}