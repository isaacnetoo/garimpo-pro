import { createHash } from "node:crypto";
import { BaseCollector } from "../base.js";

const ENDPOINT = process.env.SHOPEE_API_URL || "https://open-api.affiliate.shopee.com.br/graphql";
const TERMS = {
  perfumaria: ["perfume", "body splash", "hidratante corporal"],
  tenis: ["tenis masculino", "tenis feminino"],
  camisetas: ["camiseta masculina", "camiseta feminina"],
  geral: ["ofertas", "utilidades", "acessorios"]
};

export class ShopeeCollector extends BaseCollector {
  constructor({ appId = process.env.SHOPEE_APP_ID, secret = process.env.SHOPEE_APP_SECRET, fetchImpl = fetch } = {}) {
    super("shopee"); this.appId = String(appId || "").trim(); this.secret = String(secret || "").trim(); this.fetch = fetchImpl;
  }
  async request(query) {
    if (!this.appId || !this.secret) throw new Error("Credenciais ausentes: configure SHOPEE_APP_ID e SHOPEE_APP_SECRET no .env.");
    const payload = JSON.stringify({ query });
    const timestamp = Math.floor(Date.now() / 1000).toString();
    const signature = createHash("sha256").update(this.appId + timestamp + payload + this.secret).digest("hex");
    let response;
    try { response = await this.fetch(ENDPOINT, { method:"POST", headers:{ Authorization:`SHA256 Credential=${this.appId}, Timestamp=${timestamp}, Signature=${signature}`, "Content-Type":"application/json", Accept:"application/json" }, body:payload, signal:AbortSignal.timeout(25000) }); }
    catch (e) { throw new Error(e.name === "TimeoutError" || e.name === "AbortError" ? "Shopee API não respondeu em 25s (timeout). Verifique rede/endpoint e tente de novo." : `Falha de rede ao chamar a Shopee: ${e.message}`); }
    const raw = await response.text(); let json;
    try { json = JSON.parse(raw); } catch { throw new Error(`Resposta não JSON da Shopee (HTTP ${response.status}).`); }
    if (!response.ok) throw new Error(`Shopee HTTP ${response.status}: ${(raw || "").slice(0,300)}`);
    if (json.errors?.length) { const e=json.errors[0]; const code=e.extensions?.code; throw new Error(`Shopee API ${code ? `(${code}) ` : ""}${e.extensions?.message || e.message || "erro GraphQL"}`); }
    return json.data || {};
  }
  async testConnection() {
    const data = await this.request(`{ productOfferV2(keyword:"perfume", listType:1, sortType:2, page:1, limit:1) { nodes { itemId productName offerLink productLink priceMin ratingStar } pageInfo { page limit hasNextPage } } }`);
    const result=data.productOfferV2;
    if (!result || !Array.isArray(result.nodes)) throw new Error("Autenticação aceita, mas productOfferV2 não retornou nodes. Confira a permissão da operação.");
    return { connected:true, operation:"productOfferV2", productsReturned:result.nodes.length, sampleProduct:result.nodes[0]?.productName || null, checkedAt:new Date().toISOString() };
  }
  async generateShortLink(originUrl, subId="garimpo_pro") {
    if (!/^https:\/\/(www\.)?shopee\.com\.br\//i.test(originUrl)) throw new Error("URL Shopee Brasil inválida.");
    const url=JSON.stringify(originUrl), sub=JSON.stringify([String(subId).slice(0,50)]);
    const data=await this.request(`mutation { generateShortLink(input:{originUrl:${url},subIds:${sub}}) { shortLink } }`);
    const link=data.generateShortLink?.shortLink;
    if (!link) throw new Error("Shopee não retornou shortLink.");
    return link;
  }
  async search({ category, limit=20 }) {
    const terms=TERMS[category]; if (!terms) throw new Error(`Categoria Shopee inválida: ${category}`);
    const unique=new Map();
    const failures=[];
    for (const term of terms) {
      const keyword=JSON.stringify(term);
      const fields=`nodes { itemId productName productLink offerLink imageUrl priceMin priceMax priceDiscountRate sales ratingStar commissionRate sellerCommissionRate shopeeCommissionRate commission shopId shopName shopType } pageInfo { page limit hasNextPage }`;
      let data;
      try { data=await this.request(`{ productOfferV2(keyword:${keyword},listType:1,sortType:2,page:1,limit:${Math.min(Number(limit)||20,20)}) { ${fields} } }`); }
      catch (e) {
        // 10000 System Error costuma ser transitório/por consulta: tenta 1x menor e sem listType.
        try { data=await this.request(`{ productOfferV2(keyword:${keyword},sortType:2,page:1,limit:10) { ${fields} } }`); }
        catch (e2) { failures.push(`${term}: ${e2.message}`); continue; }
      }
      for (const p of data.productOfferV2?.nodes || []) {
        const price=Number(p.priceMin); if (!p.itemId || !p.productLink || !(price>0)) continue;
        unique.set(String(p.itemId), { platform:"shopee", externalId:String(p.itemId), title:p.productName || "Produto Shopee", category, productUrl:p.productLink, affiliateUrl:p.offerLink || null, imageUrl:p.imageUrl || null, currentPrice:price, averagePrice90d:null, previousPrice:null, competitorPrice:null, rating:p.ratingStar==null?null:Number(p.ratingStar), reviewCount:null, salesCount:Number(p.sales)||0, metadata:{ priceMax:p.priceMax, priceDiscountRate:p.priceDiscountRate, commissionRate:p.commissionRate, sellerCommissionRate:p.sellerCommissionRate, shopeeCommissionRate:p.shopeeCommissionRate, commission:p.commission, shopId:p.shopId, shopName:p.shopName, shopType:p.shopType, reviewCountUnavailable:true, priceHistoryUnavailable:true } });
        if (unique.size>=limit) break;
      }
      if (unique.size>=limit) break;
    }
    if (!unique.size && failures.length) throw new Error(`Shopee falhou em todos os termos (${failures.join("; ")})`);
    this.lastWarnings=failures;
    return [...unique.values()].slice(0,limit);
  }
}
export async function testShopeeConnection(){ return new ShopeeCollector().testConnection(); }
