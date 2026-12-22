import express from "express";
import { createHmac, timingSafeEqual } from "node:crypto";
import { fileURLToPath } from "node:url";
import cors from "cors";
import cron from "node-cron";
import { config } from "./config.js";
import { query, pool } from "./db.js";
import { runScan } from "./jobs/scan-job.js";
import { scoreDeal } from "./services/deal-scorer.js";
import { allSettings, getSetting, setSetting } from "./services/settings-service.js";
import { createAffiliateLink } from "./services/affiliate-link-service.js";
import { syncShopeeAffiliate } from "./services/shopee-affiliate-sync.js";
import { syncMercadoLivreAffiliate } from "./services/ml-affiliate-sync.js";
import { RssCollector } from "./collectors/feeds/rss.js";
import { enqueueQualifiedOffer } from "./services/publication-service.js";
import { createMercadoLivreAuthorizationUrl, completeMercadoLivreAuthorization, storeMercadoLivreNotification, getValidMercadoLivreAccessToken } from "./services/mercado-livre-oauth.js";

const app=express();
const whatsappClient = await import("./publishers/whatsapp/client.js");
const { processWhatsAppQueue } = await import("./publishers/whatsapp/queue-worker.js");
const allowedOrigins=process.env.CORS_ORIGIN?.split(",").map(x=>x.trim()).filter(Boolean);
if (process.env.NODE_ENV === "production" && (!process.env.ADMIN_USER || !process.env.ADMIN_PASSWORD || process.env.ADMIN_PASSWORD.length < 16)) {
  throw new Error("Em produção, configure ADMIN_USER e ADMIN_PASSWORD com pelo menos 16 caracteres.");
}
app.disable("x-powered-by");
app.use((req,res,next)=>{res.setHeader("X-Content-Type-Options","nosniff");res.setHeader("Referrer-Policy","same-origin");res.setHeader("X-Frame-Options","DENY");res.setHeader("Permissions-Policy","camera=(), microphone=(), geolocation=()");next();});
app.use(cors({origin:allowedOrigins?.length?allowedOrigins:false}));
app.use(express.json({limit:"1mb"}));
// Basic Auth protects both the dashboard and API in production; /health remains available for uptime checks.
// A signed session cookie keeps the admin logged in for a year, renewed on every valid access.
const SESSION_COOKIE="garimpo_session";
const SESSION_MAX_AGE=365*24*60*60;
function sessionToken(){
  const secret=process.env.ADMIN_PASSWORD||"";
  const payload=Buffer.from(process.env.ADMIN_USER||"").toString("base64url");
  const signature=createHmac("sha256",secret).update(`garimpo-session:${payload}`).digest("base64url");
  return `${payload}.${signature}`;
}
function hasValidSession(req){
  const cookies=Object.fromEntries(String(req.headers.cookie||"").split(";").map(part=>{const i=part.indexOf("=");return i<0?["",""]:[part.slice(0,i).trim(),part.slice(i+1).trim()];}));
  const provided=Buffer.from(cookies[SESSION_COOKIE]||"");
  const expected=Buffer.from(sessionToken());
  return provided.length===expected.length && timingSafeEqual(provided,expected);
}
function setSessionCookie(res){
  const secure=process.env.NODE_ENV==="production"?"; Secure":"";
  res.setHeader("Set-Cookie",`${SESSION_COOKIE}=${sessionToken()}; Path=/; HttpOnly${secure}; SameSite=Lax; Max-Age=${SESSION_MAX_AGE}`);
}
app.use((req,res,next)=>{
  if (process.env.NODE_ENV !== "production" || ["/health", "/oauth/mercadolivre/callback", "/webhooks/mercadolivre"].includes(req.path)) return next();
  if (hasValidSession(req)) { setSessionCookie(res); return next(); }
  const header=req.headers.authorization||"";
  if (!header.startsWith("Basic ")) { res.setHeader("WWW-Authenticate",'Basic realm="Garimpo Pro"'); return res.status(401).send("Autenticação necessária."); }
  let credentials=""; try { credentials=Buffer.from(header.slice(6),"base64").toString("utf8"); } catch {}
  const separator=credentials.indexOf(":");
  const user=separator>=0?credentials.slice(0,separator):"";
  const password=separator>=0?credentials.slice(separator+1):"";
  if (user !== process.env.ADMIN_USER || password !== process.env.ADMIN_PASSWORD) { res.setHeader("WWW-Authenticate",'Basic realm="Garimpo Pro"'); return res.status(401).send("Credenciais inválidas."); }
  setSessionCookie(res);
  next();
});
app.use(express.static(fileURLToPath(new URL("../web", import.meta.url))));
const asyncRoute=fn=>(req,res,next)=>Promise.resolve(fn(req,res,next)).catch(next);
app.get("/health",asyncRoute(async(_req,res)=>{try{await query("SELECT 1");}catch(e){return res.status(503).json({ok:false,service:"garimpo-pro",database:"disconnected",error:e.code||e.message||"database_unavailable"});}res.json({ok:true,service:"garimpo-pro",database:"connected",integrations:{shopee:config.platforms.shopee.enabled?"enabled":"waiting_credentials",mercado_livre:config.platforms.mercadoLivre.enabled?"enabled":"disabled",whatsapp:config.whatsapp.enabled?"configured":"pending_provider"}})}));

// Persistent integration status: test/sync/scan results are stored in
// app_settings so the panel never resets to "não testado" on reload.
async function recordIntegrationStatus(platform, patch){
  try{
    const current=await getSetting("integration_status",{});
    const next={...current,[platform]:{...(current?.[platform]||{}),...patch,checkedAt:new Date().toISOString()}};
    await setSetting("integration_status",next);
    return next[platform];
  }catch{ return null; }
}
app.get("/api/integrations/status",asyncRoute(async(_req,res)=>{
  const stored=await getSetting("integration_status",{}).catch(()=>({}));
  let meliToken=null,lastScan=null,lastShopeeEvent=null;
  try{ meliToken=(await query("SELECT user_id,expires_at,updated_at FROM meli_oauth_tokens ORDER BY updated_at DESC LIMIT 1")).rows[0]||null; }catch{}
  try{ lastScan=(await query("SELECT started_at,finished_at,status,products_found FROM scan_logs ORDER BY started_at DESC LIMIT 1")).rows[0]||null; }catch{}
  try{ lastShopeeEvent=(await query("SELECT MAX(imported_at) AS imported_at FROM affiliate_events WHERE platform='shopee' AND external_order_id LIKE 'shopee:%'")).rows[0]||null; }catch{}
  const shopeeCreds=Boolean(process.env.SHOPEE_APP_ID&&process.env.SHOPEE_APP_SECRET);
  const shopeeStored=stored?.shopee||null;
  const meliStored=stored?.mercado_livre||null;
  res.json({
    shopee:{
      connected:Boolean(shopeeStored?.ok)||Boolean(lastShopeeEvent?.imported_at)||shopeeCreds,
      credentialsConfigured:shopeeCreds,
      enabled:config.platforms.shopee.enabled,
      lastCheckedAt:shopeeStored?.checkedAt||lastShopeeEvent?.imported_at||null,
      lastResult:shopeeStored?.message||(lastShopeeEvent?.imported_at?"Sincronização de vendas concluída":shopeeCreds?"Credenciais configuradas no servidor":null),
      ok:shopeeStored?Boolean(shopeeStored.ok):Boolean(lastShopeeEvent?.imported_at||shopeeCreds)
    },
    mercado_livre:{
      connected:Boolean(meliToken)||Boolean(meliStored?.ok)||Boolean(process.env.MELI_AFFILIATE_COOKIE),
      tokenStored:Boolean(meliToken),
      affiliatePanelCookieConfigured:Boolean(process.env.MELI_AFFILIATE_COOKIE),
      tokenExpiresAt:meliToken?.expires_at||null,
      enabled:config.platforms.mercadoLivre.enabled,
      lastCheckedAt:meliStored?.checkedAt||meliToken?.updated_at||null,
      lastResult:meliStored?.message||(process.env.MELI_AFFILIATE_COOKIE?"Cookie do painel configurado; sincronização inicial em execução":meliToken?"OAuth autorizado (token armazenado)":null),
      ok:meliStored?Boolean(meliStored.ok):Boolean(meliToken||process.env.MELI_AFFILIATE_COOKIE),
      publicSearchAllowed:meliStored?.publicSearchAllowed??null
    },
    lastScan
  });
}));

// Real overview aggregates (Shopee + Mercado Livre combined, nothing illustrative).
let affiliateOrdersColumnReady=false;
async function ensureAffiliateOrdersColumn(){
  if(affiliateOrdersColumnReady)return;
  await query("ALTER TABLE affiliate_events ADD COLUMN IF NOT EXISTS orders_count INTEGER NOT NULL DEFAULT 1");
  await query("CREATE UNIQUE INDEX IF NOT EXISTS idx_affiliate_events_manual_month ON affiliate_events(platform, external_order_id) WHERE external_order_id LIKE 'manual:%'");
  affiliateOrdersColumnReady=true;
}
const DASHBOARD_PERIODS={
  hoje:{label:"Hoje",start:"date_trunc('day',NOW() AT TIME ZONE 'America/Sao_Paulo')",end:"date_trunc('day',NOW() AT TIME ZONE 'America/Sao_Paulo') + INTERVAL '1 day'",prevStart:"date_trunc('day',NOW() AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '1 day'"},
  "7d":{label:"Últimos 7 dias",start:"date_trunc('day',NOW() AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '6 days'",end:"date_trunc('day',NOW() AT TIME ZONE 'America/Sao_Paulo') + INTERVAL '1 day'",prevStart:"date_trunc('day',NOW() AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '13 days'"},
  "30d":{label:"Últimos 30 dias",start:"date_trunc('day',NOW() AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '29 days'",end:"date_trunc('day',NOW() AT TIME ZONE 'America/Sao_Paulo') + INTERVAL '1 day'",prevStart:"date_trunc('day',NOW() AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '59 days'"},
  mes:{label:"Este mês",start:"date_trunc('month',NOW() AT TIME ZONE 'America/Sao_Paulo')",end:"date_trunc('month',NOW() AT TIME ZONE 'America/Sao_Paulo') + INTERVAL '1 month'",prevStart:"date_trunc('month',NOW() AT TIME ZONE 'America/Sao_Paulo') - INTERVAL '1 month'"}
};
function dashboardRange(period){
  const r=DASHBOARD_PERIODS[period];
  return `WITH range AS (SELECT ((${r.start}) AT TIME ZONE 'America/Sao_Paulo') AS start_at, ((${r.end}) AT TIME ZONE 'America/Sao_Paulo') AS end_at, ((${r.prevStart}) AT TIME ZONE 'America/Sao_Paulo') AS prev_start_at)`;
}
app.get("/api/dashboard",asyncRoute(async(req,res)=>{
  const period=DASHBOARD_PERIODS[req.query.period]?String(req.query.period):"30d";
  await ensureAffiliateOrdersColumn();
  const R=dashboardRange(period);
  const [offersByPlatform,publicationsByStatus,affiliateByPlatform,previous,series,scans,groups,sources,totals,pubTotals,commission]=await Promise.all([
    query(`${R} SELECT platform,COUNT(*)::int found,COUNT(*) FILTER(WHERE status='qualified')::int qualified,COUNT(*) FILTER(WHERE status='rejected')::int rejected FROM offers,range WHERE first_seen_at>=range.start_at AND first_seen_at<range.end_at GROUP BY platform`),
    query(`${R} SELECT status,COUNT(*)::int total FROM publications,range WHERE COALESCE(published_at,created_at)>=range.start_at AND COALESCE(published_at,created_at)<range.end_at GROUP BY status`),
    query(`${R} SELECT platform,COALESCE(SUM(gross_amount),0)::numeric(12,2) gross_amount,COALESCE(SUM(commission_amount),0)::numeric(12,2) commission_amount,COALESCE(SUM(commission_amount) FILTER(WHERE status='approved'),0)::numeric(12,2) approved_commission,COALESCE(SUM(commission_amount) FILTER(WHERE status IN ('pending','processing')),0)::numeric(12,2) pending_commission,COALESCE(SUM(orders_count),0)::int orders FROM affiliate_events,range WHERE COALESCE(occurred_at,imported_at)>=range.start_at AND COALESCE(occurred_at,imported_at)<range.end_at GROUP BY platform`),
    query(`${R} SELECT (SELECT COALESCE(SUM(gross_amount),0) FROM affiliate_events WHERE COALESCE(occurred_at,imported_at)>=range.prev_start_at AND COALESCE(occurred_at,imported_at)<range.start_at)::numeric(12,2) gross_amount,(SELECT COALESCE(SUM(commission_amount),0) FROM affiliate_events WHERE COALESCE(occurred_at,imported_at)>=range.prev_start_at AND COALESCE(occurred_at,imported_at)<range.start_at)::numeric(12,2) commission_amount,(SELECT COALESCE(SUM(orders_count),0) FROM affiliate_events WHERE COALESCE(occurred_at,imported_at)>=range.prev_start_at AND COALESCE(occurred_at,imported_at)<range.start_at)::int orders,(SELECT COUNT(*) FROM publications WHERE status='published' AND COALESCE(published_at,created_at)>=range.prev_start_at AND COALESCE(published_at,created_at)<range.start_at)::int published FROM range`),
    query(`${R}, days AS (SELECT generate_series((range.start_at AT TIME ZONE 'America/Sao_Paulo')::date,((range.end_at - INTERVAL '1 day') AT TIME ZONE 'America/Sao_Paulo')::date,INTERVAL '1 day')::date AS day FROM range) SELECT days.day::text AS day,(SELECT COUNT(*) FROM offers WHERE status='qualified' AND (first_seen_at AT TIME ZONE 'America/Sao_Paulo')::date=days.day)::int qualified,(SELECT COUNT(*) FROM publications WHERE status='published' AND (COALESCE(published_at,created_at) AT TIME ZONE 'America/Sao_Paulo')::date=days.day)::int published FROM days ORDER BY days.day`),
    query("SELECT id,started_at,finished_at,status,products_found,products_qualified,products_rejected FROM scan_logs ORDER BY started_at DESC LIMIT 10"),
    query("SELECT COUNT(*)::int total,COUNT(*) FILTER(WHERE active)::int active FROM publication_groups"),
    query("SELECT COUNT(*)::int total,COUNT(*) FILTER(WHERE active)::int active FROM sources"),
    query("SELECT status,COUNT(*)::int total FROM offers GROUP BY status"),
    query("SELECT status,COUNT(*)::int total FROM publications GROUP BY status"),
    query("SELECT COALESCE(SUM(commission_amount) FILTER(WHERE status='approved'),0)::numeric(12,2) approved,COALESCE(SUM(commission_amount) FILTER(WHERE status IN ('pending','processing')),0)::numeric(12,2) pending FROM affiliate_events")
  ]);
  const platforms=["shopee","mercado_livre"];
  const byPlatform=Object.fromEntries(platforms.map(platform=>{
    const o=offersByPlatform.rows.find(r=>r.platform===platform)||{};
    const a=affiliateByPlatform.rows.find(r=>r.platform===platform)||{};
    return [platform,{offers:{found:o.found||0,qualified:o.qualified||0,rejected:o.rejected||0},grossAmount:Number(a.gross_amount||0),commissionAmount:Number(a.commission_amount||0),approvedCommission:Number(a.approved_commission||0),pendingCommission:Number(a.pending_commission||0),orders:a.orders||0}];
  }));
  const sum=key=>platforms.reduce((t,p)=>t+byPlatform[p][key],0);
  const published=(publicationsByStatus.rows.find(r=>r.status==="published")||{}).total||0;
  const prev=previous.rows[0]||{};
  const change=(current,previousValue)=>Number(previousValue)>0?Number((((current-Number(previousValue))/Number(previousValue))*100).toFixed(1)):null;
  const current={grossAmount:sum("grossAmount"),commissionAmount:sum("commissionAmount"),orders:sum("orders"),published};
  res.json({
    period,periodLabel:DASHBOARD_PERIODS[period].label,
    offers:{found:platforms.reduce((t,p)=>t+byPlatform[p].offers.found,0),qualified:platforms.reduce((t,p)=>t+byPlatform[p].offers.qualified,0),rejected:platforms.reduce((t,p)=>t+byPlatform[p].offers.rejected,0),byPlatform:Object.fromEntries(platforms.map(p=>[p,byPlatform[p].offers]))},
    affiliate:{...current,approvedCommission:sum("approvedCommission"),pendingCommission:sum("pendingCommission"),byPlatform:Object.fromEntries(platforms.map(p=>[p,{grossAmount:byPlatform[p].grossAmount,commissionAmount:byPlatform[p].commissionAmount,approvedCommission:byPlatform[p].approvedCommission,pendingCommission:byPlatform[p].pendingCommission,orders:byPlatform[p].orders}]))},
    publications:{byStatus:publicationsByStatus.rows,published,total:publicationsByStatus.rows.reduce((t,r)=>t+r.total,0)},
    previous:{grossAmount:Number(prev.gross_amount||0),commissionAmount:Number(prev.commission_amount||0),orders:prev.orders||0,published:prev.published||0},
    changes:{grossAmount:change(current.grossAmount,prev.gross_amount),commissionAmount:change(current.commissionAmount,prev.commission_amount),orders:change(current.orders,prev.orders),published:change(current.published,prev.published)},
    series:series.rows,
    lastScan:scans.rows[0]||null,
    // Backwards-compatible fields used elsewhere in the panel.
    totals:totals.rows,scans:scans.rows,groups:groups.rows[0],sources:sources.rows[0],publicationsAll:pubTotals.rows,commissions:commission.rows[0]
  });
}));
app.post("/api/affiliate/manual",asyncRoute(async(req,res)=>{
  const platform=String(req.body?.platform||"");
  const month=String(req.body?.month||"");
  const grossAmount=Number(req.body?.gross_amount ?? req.body?.grossAmount);
  const commissionAmount=Number(req.body?.commission_amount ?? req.body?.commissionAmount);
  const ordersCount=Number(req.body?.orders_count ?? req.body?.ordersCount);
  if(!["shopee","mercado_livre"].includes(platform))return res.status(400).json({error:"Informe platform: shopee ou mercado_livre."});
  if(!/^\d{4}-(0[1-9]|1[0-2])$/.test(month))return res.status(400).json({error:"Informe month no formato AAAA-MM."});
  if(!Number.isFinite(grossAmount)||grossAmount<0||!Number.isFinite(commissionAmount)||commissionAmount<0)return res.status(400).json({error:"gross_amount e commission_amount devem ser números não negativos."});
  if(!Number.isInteger(ordersCount)||ordersCount<0)return res.status(400).json({error:"orders_count deve ser um inteiro não negativo."});
  await ensureAffiliateOrdersColumn();
  const r=await query(
    `INSERT INTO affiliate_events(platform,external_order_id,gross_amount,commission_amount,orders_count,status,occurred_at,raw_data)
     VALUES($1,$2,$3,$4,$5,'approved',(($6::date)::timestamp AT TIME ZONE 'America/Sao_Paulo'),jsonb_build_object('source','manual_monthly','month',$7))
     ON CONFLICT(platform,external_order_id) WHERE external_order_id LIKE 'manual:%'
     DO UPDATE SET gross_amount=EXCLUDED.gross_amount,commission_amount=EXCLUDED.commission_amount,orders_count=EXCLUDED.orders_count,status='approved',occurred_at=EXCLUDED.occurred_at,raw_data=EXCLUDED.raw_data,imported_at=NOW()
     RETURNING id,platform,external_order_id,gross_amount,commission_amount,orders_count,status,occurred_at`,
    [platform,`manual:${month}`,grossAmount,commissionAmount,ordersCount,`${month}-01`,month]
  );
  res.status(201).json({...r.rows[0],month});
}));

app.get("/api/offers",asyncRoute(async(req,res)=>{const status=String(req.query.status||"qualified");const limit=Math.min(Math.max(Number(req.query.limit||50),1),200);const r=await query("SELECT id,platform,external_id,title,category,product_url,affiliate_url,image_url,current_price,previous_price,rating,review_count,score,status,rejection_reason,last_seen_at FROM offers WHERE ($1='all' OR status=$1) ORDER BY score DESC,last_seen_at DESC LIMIT $2",[status,limit]);res.json(r.rows)}));
app.post("/api/offers/intake",asyncRoute(async(req,res)=>{const p=req.body;if(!p.platform||!p.externalId||!p.title||!p.productUrl||!p.category||!Number.isFinite(Number(p.currentPrice)))return res.status(400).json({error:"Informe platform, externalId, title, productUrl, category e currentPrice."});const {evaluateAndSave}=await import("./services/offer-service.js");res.status(201).json(await evaluateAndSave(p));}));
app.post("/api/offers/:id/affiliate-link",asyncRoute(async(req,res)=>{const r=await query("SELECT platform,product_url FROM offers WHERE id=$1",[req.params.id]);if(!r.rowCount)return res.status(404).json({error:"Oferta não encontrada."});const result=await createAffiliateLink(r.rows[0].platform,r.rows[0].product_url,{offerId:req.params.id});if(result.affiliateUrl)await query("UPDATE offers SET affiliate_url=$2,updated_at=NOW() WHERE id=$1",[req.params.id,result.affiliateUrl]);res.json(result)}));
app.get("/api/settings",asyncRoute(async(_req,res)=>res.json(await allSettings())));
app.put("/api/settings/:key",asyncRoute(async(req,res)=>{const allowed=["category_weights","qualification","publishing","profit_split"];if(!allowed.includes(req.params.key))return res.status(400).json({error:"Configuração não permitida."});const v=req.body?.value;if(!v||typeof v!=="object"||Array.isArray(v))return res.status(400).json({error:"value deve ser um objeto."});if(req.params.key==="category_weights"){const keys=["perfumaria","tenis","camisetas","geral"];const total=keys.reduce((s,k)=>s+Number(v[k]??0),0);if(keys.some(k=>!Number.isFinite(Number(v[k]))||Number(v[k])<0)||total!==100)return res.status(400).json({error:"Os pesos devem ser números não negativos e somar 100%."});}
if(req.params.key==="qualification"){if(!Number.isFinite(Number(v.minRating))||Number(v.minRating)<0||Number(v.minRating)>5||!Number.isInteger(Number(v.minReviews))||Number(v.minReviews)<0||!Number.isFinite(Number(v.minScore))||Number(v.minScore)<0||Number(v.minScore)>100)return res.status(400).json({error:"Critérios inválidos: nota entre 0 e 5, avaliações inteiras não negativas e score entre 0 e 100."});}
if(req.params.key==="profit_split"){if(!Number.isFinite(Number(v.owner1))||!Number.isFinite(Number(v.owner2))||Number(v.owner1)<0||Number(v.owner2)<0||Number(v.owner1)+Number(v.owner2)!==100)return res.status(400).json({error:"A divisão de ganhos deve somar 100%."});}
if(req.params.key==="publishing"&&typeof v.autoPublish!=="boolean")return res.status(400).json({error:"autoPublish deve ser booleano."});
res.json(await setSetting(req.params.key,v));}));
app.get("/api/whatsapp/status",(_req,res)=>res.json(whatsappClient.whatsappStatus()));
app.post("/api/whatsapp/connect",asyncRoute(async(_req,res)=>{const status=await whatsappClient.connectWhatsApp();res.json(status)}));
app.get("/api/whatsapp/groups",asyncRoute(async(_req,res)=>res.json(await whatsappClient.listWhatsAppGroups())));
app.post("/api/whatsapp/groups/sync",asyncRoute(async(_req,res)=>{
  const groups=await whatsappClient.listWhatsAppGroups();
  let upserted=0;
  for(const group of groups){
    const result=await query(
      `INSERT INTO publication_groups
        (name,platform,external_group_id,active,verification_status)
       VALUES($1,'whatsapp',$2,false,'discovered')
       ON CONFLICT(platform,external_group_id)
       DO UPDATE SET name=EXCLUDED.name
       RETURNING id`,
      [group.name,group.id]
    );
    upserted+=result.rowCount;
  }
  const saved=await query(
    `SELECT id,name,platform,external_group_id,active,verification_status,created_at
     FROM publication_groups WHERE platform='whatsapp' ORDER BY name ASC`
  );
  res.json({discovered:groups.length,upserted,groups:saved.rows});
}));
app.post("/api/whatsapp/test-message",asyncRoute(async(_req,res)=>{
  if(whatsappClient.whatsappStatus().status!=="ready"){
    return res.status(409).json({error:"Conecte o WhatsApp antes de enviar a mensagem de teste."});
  }
  const selected=await query(
    "SELECT id,name,external_group_id FROM publication_groups WHERE platform='whatsapp' AND active=true ORDER BY name ASC LIMIT 1"
  );
  if(!selected.rowCount){
    return res.status(409).json({error:"Nenhum grupo selecionado. Salve de 2 a 5 destinos antes do teste."});
  }
  const group=selected.rows[0];
  const message="🧪 TESTE DO GARIMPO PRO\n\nEsta é uma mensagem de teste da integração com WhatsApp. Nenhuma oferta foi publicada.\n\nSe você está vendo esta mensagem, o envio para grupos está funcionando.";
  const result=await whatsappClient.sendWhatsAppMessage(group.external_group_id,message);
  res.json({sent:true,groupName:group.name,messageId:result.id,message:"Mensagem de teste enviada com sucesso."});
}));
app.post("/api/whatsapp/disconnect",asyncRoute(async(_req,res)=>res.json(await whatsappClient.disconnectWhatsApp())));
app.post("/api/whatsapp/auto-send",asyncRoute(async(req,res)=>{
  if(typeof req.body.enabled!=="boolean")return res.status(400).json({error:"Informe enabled boolean."});
  if(req.body.enabled&&process.env.WHATSAPP_AUTO_SEND!=='true')return res.status(409).json({error:"Envio automático bloqueado. Configure WHATSAPP_AUTO_SEND=true no .env, reinicie o servidor e confirme a conexão e os grupos."});
  const selected=await query("SELECT COUNT(*)::int total FROM publication_groups WHERE platform='whatsapp' AND active=true");
  if(req.body.enabled&&(selected.rows[0].total<2||selected.rows[0].total>5||whatsappClient.whatsappStatus().status!=='ready'))return res.status(409).json({error:"Conecte o WhatsApp e selecione de 2 a 5 grupos antes de habilitar o envio."});
  const saved=await setSetting("whatsapp_publishing",{enabled:req.body.enabled});
  res.json(saved.value);
}));
app.get("/api/groups",asyncRoute(async(_req,res)=>res.json((await query("SELECT * FROM publication_groups ORDER BY created_at DESC")).rows)));
app.put("/api/groups/selection",asyncRoute(async(req,res)=>{
  const selected=req.body?.groupIds;
  if(!Array.isArray(selected))return res.status(400).json({error:"Envie groupIds como uma lista."});
  const ids=[...new Set(selected.map(value=>String(value)))];
  if(ids.length!==selected.length)return res.status(400).json({error:"A seleção contém grupos duplicados."});
  if(ids.length<2||ids.length>5)return res.status(400).json({error:"Selecione no mínimo 2 e no máximo 5 grupos."});
  if(ids.some(id=>!id.endsWith('@g.us')))return res.status(400).json({error:"Identificador de grupo WhatsApp inválido."});
  const client=await pool.connect();
  try{
    await client.query("BEGIN");
    const found=await client.query(
      "SELECT external_group_id FROM publication_groups WHERE platform='whatsapp' AND external_group_id=ANY($1::text[])",
      [ids]
    );
    if(found.rowCount!==ids.length){
      await client.query("ROLLBACK");
      return res.status(400).json({error:"Um ou mais grupos não foram encontrados. Atualize a lista de grupos."});
    }
    await client.query(
      `UPDATE publication_groups
       SET active=(external_group_id=ANY($1::text[])),
           verification_status=CASE WHEN external_group_id=ANY($1::text[]) THEN 'selected' ELSE verification_status END
       WHERE platform='whatsapp'`,
      [ids]
    );
    const saved=await client.query(
      "SELECT id,name,platform,external_group_id,active,verification_status,created_at FROM publication_groups WHERE platform='whatsapp' ORDER BY name ASC"
    );
    await client.query("COMMIT");
    res.json({saved:true,selected:ids.length,groups:saved.rows});
  }catch(error){
    await client.query("ROLLBACK");
    throw error;
  }finally{client.release();}
}));
app.post("/api/groups",asyncRoute(async(req,res)=>{const {name,platform="whatsapp",externalGroupId}=req.body;if(!name||!externalGroupId)return res.status(400).json({error:"Informe nome e identificador/link autorizado do grupo."});const r=await query("INSERT INTO publication_groups(name,platform,external_group_id) VALUES($1,$2,$3) ON CONFLICT(platform,external_group_id) DO UPDATE SET name=EXCLUDED.name RETURNING *",[name,platform,externalGroupId]);res.status(201).json(r.rows[0]);}));
app.patch("/api/groups/:id",asyncRoute(async(req,res)=>{const r=await query("UPDATE publication_groups SET active=COALESCE($2,active),verification_status=COALESCE($3,verification_status) WHERE id=$1 RETURNING *",[req.params.id,req.body.active??null,req.body.verificationStatus??null]);if(!r.rowCount)return res.status(404).json({error:"Grupo não encontrado."});res.json(r.rows[0]);}));
app.get("/api/sources",asyncRoute(async(_req,res)=>res.json((await query("SELECT * FROM sources ORDER BY created_at DESC")).rows)));
app.post("/api/sources",asyncRoute(async(req,res)=>{const {name,sourceType,sourceUrl}=req.body;if(!name||!sourceType||!sourceUrl)return res.status(400).json({error:"Informe name, sourceType e sourceUrl."});if(!["telegram","rss","website","whatsapp","channel"].includes(sourceType))return res.status(400).json({error:"Tipo de fonte inválido."});const r=await query("INSERT INTO sources(name,source_type,source_url) VALUES($1,$2,$3) RETURNING *",[name,sourceType,sourceUrl]);res.status(201).json(r.rows[0]);}));
app.post("/api/sources/:id/check",asyncRoute(async(req,res)=>{const r=await query("SELECT * FROM sources WHERE id=$1",[req.params.id]);if(!r.rowCount)return res.status(404).json({error:"Fonte não encontrada."});if(r.rows[0].source_type!=="rss")return res.status(409).json({error:"Esta versão só consegue testar feeds RSS. Telegram/WhatsApp exigem credenciais e autorização próprias."});try{const items=await new RssCollector().read(r.rows[0].source_url);await query("UPDATE sources SET last_checked_at=NOW(),last_error=NULL WHERE id=$1",[req.params.id]);res.json({checked:true,itemsFound:items.length,items:items.slice(0,10)});}catch(e){await query("UPDATE sources SET last_checked_at=NOW(),last_error=$2 WHERE id=$1",[req.params.id,e.message]);res.status(502).json({error:e.message});}}));
app.get("/api/affiliate/accounts",asyncRoute(async(_req,res)=>res.json((await query("SELECT id,owner_label,platform,account_label,status,created_at FROM affiliate_accounts ORDER BY owner_label,platform")).rows)));
app.post("/api/affiliate/accounts",asyncRoute(async(req,res)=>{const {ownerLabel,platform,accountLabel}=req.body;if(!ownerLabel||!platform||!['shopee','mercado_livre'].includes(platform))return res.status(400).json({error:"Informe ownerLabel e uma plataforma válida."});const r=await query("INSERT INTO affiliate_accounts(owner_label,platform,account_label) VALUES($1,$2,$3) ON CONFLICT(owner_label,platform) DO UPDATE SET account_label=EXCLUDED.account_label RETURNING id,owner_label,platform,account_label,status",[ownerLabel,platform,accountLabel||null]);res.status(201).json(r.rows[0]);}));
app.get("/api/affiliate/summary",asyncRoute(async(_req,res)=>{await ensureAffiliateOrdersColumn();const r=await query("SELECT COALESCE(SUM(gross_amount),0)::numeric(12,2) gross,COALESCE(SUM(commission_amount) FILTER(WHERE status='approved'),0)::numeric(12,2) approved_commission,COALESCE(SUM(commission_amount) FILTER(WHERE status IN ('pending','processing')),0)::numeric(12,2) pending_commission,COALESCE(SUM(orders_count),0)::int orders FROM affiliate_events");const approved=Number(r.rows[0].approved_commission);res.json({...r.rows[0],split:{owner1:(approved/2).toFixed(2),owner2:(approved/2).toFixed(2),rule:'50/50 sobre comissão aprovada'}})}));
app.get("/api/affiliate/events",asyncRoute(async(req,res)=>{await ensureAffiliateOrdersColumn();const limit=Math.min(Math.max(Number(req.query.limit||50),1),500);const r=await query("SELECT e.id,e.platform,e.external_order_id,e.gross_amount,e.commission_amount,e.orders_count,e.status,e.occurred_at,e.imported_at,a.owner_label FROM affiliate_events e LEFT JOIN affiliate_accounts a ON a.id=e.affiliate_account_id ORDER BY COALESCE(e.occurred_at,e.imported_at) DESC,e.id DESC LIMIT $1",[limit]);res.json(r.rows)}));
app.get("/api/affiliate/breakdowns",asyncRoute(async(req,res)=>{
  const platform=String(req.query.platform||"mercado_livre");
  const period=String(req.query.period||"");
  const limit=Math.min(Math.max(Number(req.query.limit||100),1),500);
  if(!["mercado_livre","shopee"].includes(platform))return res.status(400).json({error:"Plataforma inválida."});
  await query(`CREATE TABLE IF NOT EXISTS affiliate_metric_breakdowns (
    id BIGSERIAL PRIMARY KEY, platform VARCHAR(30) NOT NULL, period_month VARCHAR(7) NOT NULL,
    dimension_key VARCHAR(64) NOT NULL, dimension_label TEXT NOT NULL,
    clicks BIGINT NOT NULL DEFAULT 0, quantity BIGINT NOT NULL DEFAULT 0,
    earnings NUMERIC(12,2) NOT NULL DEFAULT 0, conversion_rate NUMERIC(12,4) NOT NULL DEFAULT 0,
    touchpoints BIGINT NOT NULL DEFAULT 0, imported_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
    raw_data JSONB, UNIQUE(platform,period_month,dimension_key)
  )`);
  const result=await query(`SELECT id,platform,period_month,dimension_label,clicks,quantity,
    earnings,conversion_rate,touchpoints,imported_at
    FROM affiliate_metric_breakdowns
    WHERE platform=$1 AND ($2='' OR period_month=$2)
    ORDER BY period_month DESC,earnings DESC,clicks DESC LIMIT $3`,[platform,period,limit]);
  res.json(result.rows);
}));
app.get("/api/publications",asyncRoute(async(_req,res)=>res.json((await query("SELECT p.*,o.title,g.name group_name FROM publications p JOIN offers o ON o.id=p.offer_id JOIN publication_groups g ON g.id=p.group_id ORDER BY p.created_at DESC LIMIT 200")).rows)));
app.post("/api/publications/queue",asyncRoute(async(req,res)=>{
  const offerId=Number(req.body.offerId);
  if(!Number.isInteger(offerId)||offerId<=0)return res.status(400).json({error:"Informe um offerId válido."});
  const result=await enqueueQualifiedOffer(offerId);
  if(result.reason==="offer_not_found")return res.status(404).json({error:"Oferta não encontrada."});
  if(result.reason==="not_qualified")return res.status(409).json({error:"Somente ofertas qualificadas podem ser enfileiradas."});
  if(result.reason==="missing_affiliate_link")return res.status(409).json({error:"Oferta sem link de afiliado válido."});
  if(result.reason==="invalid_destination_count")return res.status(409).json({error:"Selecione de 2 a 5 grupos ativos.",destinations:result.destinations});
  res.status(201).json({...result,note:"Enfileirada uma única vez por grupo selecionado."});
}));

// Mercado Livre OAuth: start is protected by the admin Basic Auth; callback is public and state-validated.
app.get("/api/mercadolivre/diagnostics",asyncRoute(async(_req,res)=>{
  const appId=String(process.env.MELI_CLIENT_ID || process.env.MELI_APP_ID || "").trim();
  const token=await getValidMercadoLivreAccessToken();
  if(!token)return res.status(409).json({ok:false,message:"Não há token Mercado Livre armazenado. Autorize a conta pelo fluxo OAuth."});
  const headers={Authorization:`Bearer ${token}`,Accept:"application/json"};
  async function inspect(path){
    try{
      const response=await fetch(`https://api.mercadolibre.com${path}`,{headers,signal:AbortSignal.timeout(15000)});
      const raw=await response.text();
      let body={};try{body=raw?JSON.parse(raw):{}}catch{body={raw:raw.slice(0,300)}}
      return {status:response.status,ok:response.ok,body};
    }catch(error){return {status:0,ok:false,body:{message:error.message}}}
  }
  const me=await inspect("/users/me");
  const app=appId?await inspect(`/applications/${encodeURIComponent(appId)}`):{status:0,ok:false,body:{message:"MELI_CLIENT_ID não configurado"}};
  let userApps={status:0,ok:false,body:{message:"Não foi possível consultar sem user ID."}};
  const userId=me.body?.id;
  if(me.ok && userId) userApps=await inspect(`/users/${encodeURIComponent(userId)}/applications`);
  const search=await inspect("/sites/MLB/search?q=perfume&limit=1");
  const catalogSearch=await inspect("/products/search?status=active&site_id=MLB&q=perfume&limit=3");
  const catalogProductId=catalogSearch.body?.results?.[0]?.id || null;
  const catalogDetail=catalogProductId ? await inspect(`/products/${encodeURIComponent(catalogProductId)}`) : {status:0,ok:false,body:{message:"Nenhum produto de catálogo retornado."}};
  const winnerItemId=catalogDetail.body?.buy_box_winner?.item_id || null;
  const winnerItem=winnerItemId ? await inspect(`/items/${encodeURIComponent(winnerItemId)}`) : {status:0,ok:false,body:{message:"Produto sem buy_box_winner disponível."}};
  const reviews=winnerItemId ? await inspect(`/reviews/item/${encodeURIComponent(winnerItemId)}?limit=1&offset=0`) : {status:0,ok:false,body:{message:"Sem item para consultar avaliações."}};
  const appList=Array.isArray(userApps.body)?userApps.body:[];
  const ownAuthorization=appList.find(item=>String(item.app_id)===appId) || null;
  const appScopes=Array.isArray(app.body?.scopes)?app.body.scopes:[];
  const authorizationScopes=Array.isArray(ownAuthorization?.scopes)?ownAuthorization.scopes:[];
  const hasMercadoPagoScopes=[...appScopes,...authorizationScopes].some(scope=>String(scope).startsWith("urn:mp:"));
  await recordIntegrationStatus("mercado_livre",{ok:me.ok,publicSearchAllowed:search.ok,message:`OAuth ${me.ok?"válido":"inválido"} · catálogo ${catalogSearch.ok?"HTTP 200":"indisponível"} · busca tradicional ${search.ok?"HTTP 200":"bloqueada"}`});
  res.json({
    checkedAt:new Date().toISOString(),
    summary:{
      tokenValid:me.ok,
      userId:me.ok?me.body.id:null,
      appId,
      applicationReadable:app.ok,
      applicationActive:typeof app.body?.active==="boolean"?app.body.active:null,
      authorizationFound:Boolean(ownAuthorization),
      authorizationScopes,
      applicationScopes:appScopes,
      hasMercadoPagoScopes,
      publicSearchAllowed:search.ok,
      catalogSearchAllowed:catalogSearch.ok,
      catalogProductsReturned:Array.isArray(catalogSearch.body?.results)?catalogSearch.body.results.length:0,
      catalogDetailAllowed:catalogDetail.ok,
      catalogHasBuyBoxWinner:Boolean(winnerItemId),
      winnerItemAllowed:winnerItem.ok,
      reviewsAllowed:reviews.ok,
      intendedUse:app.body?.usage_profile?.intended_use || null,
      certificationStatus:app.body?.certification_status || null
    },
    checks:{
      currentUser:{status:me.status,ok:me.ok,body:me.ok?{id:me.body.id,nickname:me.body.nickname,site_id:me.body.site_id,user_type:me.body.user_type}:me.body},
      application:{status:app.status,ok:app.ok,body:app.body},
      userApplicationAuthorization:{status:userApps.status,ok:userApps.ok,matched:ownAuthorization},
      productSearch:{status:search.status,ok:search.ok,body:search.ok?{paging:search.body.paging,resultsCount:Array.isArray(search.body.results)?search.body.results.length:0,sampleTitle:search.body.results?.[0]?.title||null}:search.body},
      catalogSearch:{status:catalogSearch.status,ok:catalogSearch.ok,body:catalogSearch.ok?{paging:catalogSearch.body.paging,resultsCount:Array.isArray(catalogSearch.body.results)?catalogSearch.body.results.length:0,firstProduct:catalogSearch.body.results?.[0]?{id:catalogSearch.body.results[0].id,name:catalogSearch.body.results[0].name,status:catalogSearch.body.results[0].status,domain_id:catalogSearch.body.results[0].domain_id}:null}:catalogSearch.body},
      catalogDetail:{status:catalogDetail.status,ok:catalogDetail.ok,body:catalogDetail.ok?{id:catalogDetail.body.id,name:catalogDetail.body.name,status:catalogDetail.body.status,hasBuyBoxWinner:Boolean(winnerItemId),buyBoxWinner:winnerItemId?{item_id:winnerItemId,price:catalogDetail.body.buy_box_winner?.price||null,currency_id:catalogDetail.body.buy_box_winner?.currency_id||null}:null}:catalogDetail.body},
      winnerItem:{status:winnerItem.status,ok:winnerItem.ok,body:winnerItem.ok?{id:winnerItem.body.id,title:winnerItem.body.title,price:winnerItem.body.price,permalink:winnerItem.body.permalink,seller:winnerItem.body.seller?.id}:winnerItem.body},
      reviews:{status:reviews.status,ok:reviews.ok,body:reviews.ok?{rating_average:reviews.body.rating_average,review_count:reviews.body.paging?.total}:reviews.body}
    },
    guidance:{
      hasMercadoPagoScopes:hasMercadoPagoScopes?"A aplicação/token ainda apresenta scopes do Mercado Pago (urn:mp:...). A documentação exige separar as aplicações por unidade de negócio.":"Nenhum scope urn:mp foi encontrado nos dados retornados, ou a API não expôs essa informação.",
      search:search.ok?"A busca pública respondeu.":"O token está autenticado, mas a busca pública ainda recebe uma negativa. Use status, corpo e dados de aplicação para revisar permissões, IP allowlist, status e vínculo do token."
    }
  });
}));

app.get("/api/mercadolivre/oauth/start",asyncRoute(async(_req,res)=>{
  const authorizationUrl=await createMercadoLivreAuthorizationUrl();
  res.redirect(302,authorizationUrl);
}));
app.get("/oauth/mercadolivre/callback",asyncRoute(async(req,res)=>{
  try {
    const result=await completeMercadoLivreAuthorization({
      code:req.query.code,
      state:req.query.state,
      error:req.query.error,
      errorDescription:req.query.error_description
    });
    res.status(200).type("html").send(`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>Mercado Livre conectado</title><body style="font:16px system-ui;max-width:620px;margin:12vh auto;padding:24px;color:#20223a"><h1>Mercado Livre conectado</h1><p>Autorização concluída e tokens armazenados com segurança no banco do Garimpo Pro.</p><p>Conta autorizada: ${String(result.userId).replace(/[^0-9]/g,"")}</p><p>Você pode fechar esta aba e voltar ao painel.</p></body></html>`);
  } catch(error) {
    res.status(error.status || 400).type("html").send(`<!doctype html><html lang="pt-BR"><meta charset="utf-8"><title>Falha na autorização</title><body style="font:16px system-ui;max-width:620px;margin:12vh auto;padding:24px;color:#20223a"><h1>Não foi possível conectar</h1><p>${String(error.message || "Falha OAuth").replace(/[&<>"]/g,c=>({"&":"&amp;","<":"&lt;",">":"&gt;","\"":"&quot;"}[c]))}</p><p>Volte ao painel e inicie a autorização novamente.</p></body></html>`);
  }
}));
app.get("/webhooks/mercadolivre",(_req,res)=>res.status(200).type("text").send("Garimpo Pro Mercado Livre webhook ativo."));
app.post("/webhooks/mercadolivre",asyncRoute(async(req,res)=>{
  try {
    const result=await storeMercadoLivreNotification(req);
    res.status(200).json(result);
  } catch(error) {
    res.status(error.status || 500).json({accepted:false,error:error.status ? error.message : "Falha ao registrar notificação."});
  }
}));

app.post("/api/shopee/test",asyncRoute(async(_req,res)=>{try{const {testShopeeConnection}=await import("./collectors/shopee/index.js");const result=await testShopeeConnection();await recordIntegrationStatus("shopee",{ok:true,message:`Autenticação aceita · operação ${result.operation||"productOfferV2"} · produtos retornados: ${result.productsReturned??0}`});res.json(result);}catch(error){await recordIntegrationStatus("shopee",{ok:false,message:error.message});res.status(502).json({connected:false,message:error.message,checkedAt:new Date().toISOString()});}}));
// Automatic Shopee sales/commission sync (conversionReport, last ~90 days).
// Mercado Livre: no public affiliate-report API; sync reads the logged-in
// affiliate panel with the user's session cookie (MELI_AFFILIATE_COOKIE).
app.post("/api/affiliate/sync/shopee",asyncRoute(async(_req,res)=>{
  try{
    const result=await syncShopeeAffiliate();
    if(result.status==="already_running")return res.status(409).json({error:"Já existe uma sincronização da Shopee em andamento."});
    await recordIntegrationStatus("shopee",{ok:true,message:`Sincronização de vendas concluída · ${result.synced??result.fetched??0} conversões`});
    res.json(result);
  }catch(error){
    const dbDown=["ECONNREFUSED","ENOTFOUND","ETIMEDOUT","57P03"].includes(error.code)||error instanceof AggregateError;
    res.status(dbDown?503:502).json({error:dbDown?"Banco de dados indisponível. Verifique se o Postgres está rodando e DATABASE_URL está correta.":`Falha ao sincronizar vendas da Shopee: ${error.message}`});
  }
}));
app.post("/api/affiliate/sync/mercadolivre",asyncRoute(async(_req,res)=>{
  try{
    const result=await syncMercadoLivreAffiliate();
    if(result.status==="already_running")return res.status(409).json({error:"Já existe uma sincronização do Mercado Livre em andamento."});
    await recordIntegrationStatus("mercado_livre",{ok:true,affiliatePanelCookieConfigured:true,affiliatePanelSyncedAt:result.syncedAt,message:`Painel de afiliados sincronizado · ${result.synced??0} registro(s) importado(s)`});
    res.json(result);
  }catch(error){
    await recordIntegrationStatus("mercado_livre",{ok:false,affiliatePanelCookieConfigured:Boolean(process.env.MELI_AFFILIATE_COOKIE),message:`Falha na sincronização do painel: ${error.message}`});
    const dbDown=["ECONNREFUSED","ENOTFOUND","ETIMEDOUT","57P03"].includes(error.code)||error instanceof AggregateError;
    res.status(dbDown?503:502).json({error:dbDown?"Banco de dados indisponível. Verifique se o Postgres está rodando e DATABASE_URL está correta.":`Falha ao sincronizar vendas do Mercado Livre: ${error.message}`});
  }
}));
app.post("/api/scan",asyncRoute(async(_req,res)=>{const result=await runScan();if(result.status==="already_running")return res.status(409).json({error:"Já existe uma varredura em andamento."});res.json(result);}));
app.post("/api/evaluate",asyncRoute(async(req,res)=>{const q=await getSetting("qualification",{});res.json(scoreDeal(req.body,q));}));
app.use((err,_req,res,_next)=>{console.error(err);const dbDown=["ECONNREFUSED","ENOTFOUND","ETIMEDOUT","57P03"].includes(err.code)||err instanceof AggregateError;res.status(dbDown?503:500).json({error:dbDown?"Banco de dados indisponível. Verifique se o Postgres está rodando e DATABASE_URL está correta.":process.env.NODE_ENV==="production"?"Erro interno do servidor":err.message||"Erro interno do servidor"});});
const server=app.listen(config.port,()=>console.log(`Garimpo Pro em http://localhost:${config.port}`));
whatsappClient.restoreSavedWhatsAppSession()
  .then(status => console.log(`[WhatsApp] Estado após restauração automática: ${status.status}`))
  .catch(error => console.error("[WhatsApp] Não foi possível restaurar a sessão salva:", error.message));

// Importa o painel de afiliados do ML uma vez ao iniciar (idempotente por mês/pedido).
if(process.env.MELI_AFFILIATE_COOKIE){
  syncMercadoLivreAffiliate()
    .then(async result=>{
      await recordIntegrationStatus("mercado_livre",{
        ok:true,
        affiliatePanelCookieConfigured:true,
        affiliatePanelSyncedAt:result.syncedAt,
        message:`Painel de afiliados sincronizado na inicialização · ${result.synced??0} registro(s) importado(s)`
      });
      console.log("Sync ML inicial:",{status:result.status,synced:result.synced,commissionAmount:result.commissionAmount,grossAmount:result.grossAmount});
    })
    .catch(async error=>{
      await recordIntegrationStatus("mercado_livre",{
        ok:false,
        affiliatePanelCookieConfigured:true,
        message:`Falha na sincronização inicial do painel: ${error.message}`
      });
      console.error("Sync ML inicial falhou:",error.message);
    });
}
cron.schedule("*/1 * * * *",async()=>{try{await processWhatsAppQueue()}catch(e){console.error("Fila WhatsApp:",e.message)}});
if(cron.validate(config.scanCron))cron.schedule(config.scanCron,async()=>{try{console.log("Varredura:",await runScan())}catch(e){console.error("Varredura falhou:",e.message)}try{console.log("Sync Shopee:",await syncShopeeAffiliate())}catch(e){console.error("Sync Shopee falhou:",e.message)}if(process.env.MELI_AFFILIATE_COOKIE){try{const result=await syncMercadoLivreAffiliate();await recordIntegrationStatus("mercado_livre",{ok:true,affiliatePanelCookieConfigured:true,affiliatePanelSyncedAt:result.syncedAt,message:`Painel de afiliados sincronizado · ${result.synced??0} registro(s) importado(s)`});console.log("Sync ML:",result)}catch(e){await recordIntegrationStatus("mercado_livre",{ok:false,affiliatePanelCookieConfigured:true,message:`Falha na sincronização do painel: ${e.message}`});console.error("Sync ML falhou:",e.message)}}});
async function shutdown(){server.close();await pool.end();process.exit(0)}process.on("SIGINT",shutdown);process.on("SIGTERM",shutdown);
