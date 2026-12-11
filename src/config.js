import "dotenv/config";
export const config = {
  port: Number(process.env.PORT || 3000),
  databaseUrl: process.env.DATABASE_URL || "postgres://postgres:postgres@localhost:5432/garimpo_pro",
  scanCron: process.env.SCAN_CRON || "0 * * * *",
  minRating: Number(process.env.MIN_RATING || 4.5),
  minReviews: Number(process.env.MIN_REVIEWS || 20),
  minScore: Number(process.env.MIN_SCORE || 75),
  platforms: {
    shopee: { enabled: process.env.SHOPEE_ENABLED === "true" },
    mercadoLivre: { enabled: process.env.MELI_ENABLED !== "false" }
  },
  whatsapp: { enabled: process.env.WHATSAPP_ENABLED === "true", provider: process.env.WHATSAPP_PROVIDER || "", apiUrl: process.env.WHATSAPP_API_URL || "", token: process.env.WHATSAPP_TOKEN || "", groupIds: (process.env.WHATSAPP_GROUP_IDS || "").split(",").map(x=>x.trim()).filter(Boolean) }
};
