
const titles = {
  overview: "Visão geral",
  sales: "Vendas e comissões",
  deals: "Garimpo de ofertas",
  sources: "Fontes espelhadas",
  publishing: "Publicações",
  integrations: "Integrações",
  settings: "Configurações"
};

const $ = s => document.querySelector(s);
const $$ = s => [...document.querySelectorAll(s)];

function go(id) {
  $$('.page').forEach(x => x.classList.add('hidden'));
  $('#' + id)?.classList.remove('hidden');

  $$('nav button').forEach(x =>
    x.classList.toggle('active', x.dataset.page === id)
  );

  $('#crumb').textContent = titles[id] || id;
  $('#sidebar').classList.remove('open');
  if (id === 'sales') loadSales();
  if (id === 'publishing') loadPublicationGroups();
  if (id === 'deals') loadDeals();
  if (id === 'integrations') loadIntegrations();
}

$$('[data-page]').forEach(x => x.onclick = () => go(x.dataset.page));
$$('[data-go]').forEach(x => x.onclick = () => go(x.dataset.go));

$('#menu').onclick = () => $('#sidebar').classList.toggle('open');

// Ações de interface que ainda dependem de integrações externas.
$('#overview-period')?.addEventListener('change', () => loadOverview());

$('#sync-sales')?.addEventListener('click', async event => {
  const button = event.currentTarget;
  button.disabled = true;
  try {
    const [shopee, ml] = await Promise.allSettled([
      api('/api/affiliate/sync/shopee', { method: 'POST' }),
      api('/api/affiliate/sync/mercadolivre', { method: 'POST' })
    ]);
    const parts = [];
    parts.push(shopee.status === 'fulfilled'
      ? `Shopee sincronizada: ${shopee.value.synced} conversão(ões) dos últimos ${shopee.value.windowDays} dias.`
      : `Shopee falhou: ${shopee.reason.message}`);
    parts.push(ml.status === 'fulfilled'
      ? `Mercado Livre sincronizado: ${ml.value.synced} venda(s) do painel.`
      : `Mercado Livre falhou: ${ml.reason.message}`);
    banner(parts.join(' '));
    await Promise.allSettled([loadOverview(), loadSales()]);
  } catch (error) {
    banner(`Falha ao sincronizar: ${error.message}`);
  } finally {
    button.disabled = false;
  }
});

$('#add-source')?.addEventListener('click', () => {
  banner('Cadastro de novas fontes ainda não está disponível nesta versão. Os conectores de RSS/Atom e canais externos precisam ser implementados antes de salvar uma fonte.');
});

$('#scan-frequency')?.addEventListener('change', event => {
  banner(`Frequência selecionada na interface: ${event.target.value}. O agendador do servidor continua usando a configuração implantada; esta opção ainda não altera o cron.`);
});

$('#date').textContent = new Intl.DateTimeFormat('pt-BR', {
  dateStyle: 'medium'
}).format(new Date());

const api = async (path, opts = {}) => {
  const r = await fetch(path, {
    ...opts,
    headers: {
      'Content-Type': 'application/json',
      ...(opts.headers || {})
    }
  });

  const data = await r.json().catch(() => ({}));

  if (!r.ok) {
    throw new Error(data.error || `HTTP ${r.status}`);
  }

  return data;
};

function banner(message, ok = false) {
  let el = $('#api-state');

  if (!el) {
    el = document.createElement('div');
    el.id = 'api-state';
    el.style.cssText =
      'margin:14px 0;padding:12px 16px;border-radius:10px;font-size:13px;background:#f1eef8;color:#412884';

    $('main').prepend(el);
  }

  el.textContent = message;
  el.style.background = ok ? '#eaf7f0' : '#fff4e5';
  el.style.color = ok ? '#176b45' : '#8a5700';
}

const fmtMoney = value => Number.isFinite(Number(value))
  ? Number(value).toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' })
  : '—';
const fmtInt = value => Number.isFinite(Number(value)) ? Number(value).toLocaleString('pt-BR') : '—';
const setText = (selector, text) => { const el = $(selector); if (el) el.textContent = text; };
const changeText = change => change == null ? '' : ` · ${change >= 0 ? '↑' : '↓'} ${Math.abs(change).toLocaleString('pt-BR')}% vs. período anterior`;
let overviewSeries = [];

async function loadOverview() {
  const period = $('#overview-period')?.value || '30d';
  try {
    const [health, dash, settings] = await Promise.all([
      api('/health'),
      api(`/api/dashboard?period=${encodeURIComponent(period)}`),
      api('/api/settings').catch(() => ({}))
    ]);
    const a = dash.affiliate || {};
    const by = a.byPlatform || {};
    const shopee = by.shopee || {};
    const ml = by.mercado_livre || {};
    const hasAffiliate = (a.grossAmount || 0) > 0 || (a.commissionAmount || 0) > 0 || (a.orders || 0) > 0;

    setText('#kpi-gross', (a.grossAmount || 0) > 0 ? fmtMoney(a.grossAmount) : '—');
    setText('#kpi-gross-detail', `Shopee ${(shopee.grossAmount || 0) > 0 ? fmtMoney(shopee.grossAmount) : '—'} · ML ${(ml.grossAmount || 0) > 0 ? fmtMoney(ml.grossAmount) : '—'}${changeText(dash.changes?.grossAmount)}`);
    setText('#kpi-commission', hasAffiliate ? fmtMoney(a.commissionAmount) : '—');
    setText('#kpi-commission-detail', `Shopee ${fmtMoney(shopee.commissionAmount || 0)} · ML ${fmtMoney(ml.commissionAmount || 0)}${changeText(dash.changes?.commissionAmount)}`);
    setText('#kpi-orders', hasAffiliate ? fmtInt(a.orders) : '—');
    setText('#kpi-orders-detail', `Shopee ${fmtInt(shopee.orders || 0)} · ML ${fmtInt(ml.orders || 0)}${changeText(dash.changes?.orders)}`);
    setText('#kpi-published', fmtInt(dash.publications?.published ?? 0));
    setText('#kpi-published-detail', `${fmtInt(dash.groups?.active ?? 0)} grupo(s) ativo(s)${changeText(dash.changes?.published)}`);

    overviewSeries = Array.isArray(dash.series) ? dash.series : [];
    setText('#chart-total', fmtInt(dash.offers?.qualified ?? 0));
    setText('#chart-total-label', `ofertas qualificadas · ${dash.periodLabel || ''}`);
    const axis = $('#chart-axis');
    if (axis && overviewSeries.length) {
      const picks = [0, Math.floor((overviewSeries.length - 1) / 3), Math.floor(2 * (overviewSeries.length - 1) / 3), overviewSeries.length - 1];
      axis.innerHTML = [...new Set(picks)].map(i => {
        const [y, m, d] = String(overviewSeries[i].day).split('-');
        return `<span>${d}/${m}</span>`;
      }).join('');
    }
    draw();

    const integrations = health.integrations || {};
    const statusLabel = value => ({ enabled: 'Ativa', configured: 'Configurada', waiting_credentials: 'Aguardando credenciais', disabled: 'Desativada', pending_provider: 'Pendente' })[value] || '—';
    setText('#overview-shopee-status', statusLabel(integrations.shopee));
    setText('#overview-shopee-detail', `${fmtInt(dash.offers?.byPlatform?.shopee?.found ?? 0)} ofertas encontradas no período`);
    setText('#overview-ml-status', statusLabel(integrations.mercado_livre));
    setText('#overview-ml-detail', `${fmtInt(dash.offers?.byPlatform?.mercado_livre?.found ?? 0)} ofertas encontradas no período`);

    const scan = dash.lastScan;
    setText('#activity-scan', scan ? fmtInt(scan.products_found) : '—');
    setText('#activity-scan-detail', scan
      ? `Última varredura ${new Date(scan.started_at).toLocaleString('pt-BR')} · ${fmtInt(scan.products_qualified)} qualificadas · ${fmtInt(scan.products_rejected)} rejeitadas`
      : 'Nenhuma varredura registrada');
    setText('#activity-sources', fmtInt(dash.sources?.active ?? 0));
    setText('#activity-sources-detail', `${fmtInt(dash.sources?.total ?? 0)} fonte(s) cadastrada(s)`);
    setText('#activity-groups', fmtInt(dash.groups?.active ?? 0));
    setText('#activity-groups-detail', `${fmtInt(dash.publications?.published ?? 0)} publicação(ões) enviada(s) no período`);

    const q = settings.qualification || {};
    setText('#quality-rating', q.minRating == null ? '—' : `${Number(q.minRating).toLocaleString('pt-BR')} ★`);
    setText('#quality-reviews', q.minReviews == null ? '—' : fmtInt(q.minReviews));
    setText('#quality-score', q.minScore == null ? '—' : `${fmtInt(q.minScore)} / 100`);
    setText('#quality-offers', `${fmtInt(dash.offers?.qualified ?? 0)} qualificadas · ${fmtInt(dash.offers?.rejected ?? 0)} rejeitadas`);

    setText('#sidefoot-status', '● Sistema conectado');
    setText('#sidefoot-detail', `Shopee: ${statusLabel(integrations.shopee)} · ML: ${statusLabel(integrations.mercado_livre)} · WhatsApp: ${statusLabel(integrations.whatsapp)}`);
    banner(`API conectada · PostgreSQL conectado · ${dash.periodLabel}: ${fmtInt(dash.offers?.qualified ?? 0)} ofertas qualificadas · Grupos ativos: ${dash.groups.active} · Fontes ativas: ${dash.sources.active}`, true);
  } catch (e) {
    banner(`Backend indisponível: ${e.message}. Inicie PostgreSQL e execute npm run dev.`);
  }
}
const loadStatus = loadOverview;

// Vendas, comissões e métricas agregadas do painel de afiliados.
async function loadSales() {
  const list = $('#sales-events-list');
  const breakdownList = $('#sales-breakdowns-list');
  try {
    const period = $('#overview-period')?.value || '30d';
    const [dash, eventsResult, breakdownResult] = await Promise.all([
      api(`/api/dashboard?period=${encodeURIComponent(period)}`),
      api('/api/affiliate/events?limit=50'),
      api('/api/affiliate/breakdowns?platform=mercado_livre&limit=100').catch(error => ({ error: error.message }))
    ]);
    const a = dash.affiliate || {};
    const by = a.byPlatform || {};
    const shopee = by.shopee || {};
    const ml = by.mercado_livre || {};
    const rows = Array.isArray(eventsResult) ? eventsResult : [];
    const breakdowns = Array.isArray(breakdownResult) ? breakdownResult : [];
    const individualRows = rows.filter(e => !String(e.external_order_id || '').startsWith('ml:ganancias:'));
    const hasEvents = rows.length > 0;
    const hasPeriod = (a.grossAmount || 0) > 0 || (a.commissionAmount || 0) > 0 || (a.orders || 0) > 0;

    const notice = $('#sales-empty-notice');
    if (notice) notice.style.display = hasEvents || breakdowns.length ? 'none' : '';

    setText('#sales-gross', (a.grossAmount || 0) > 0 ? fmtMoney(a.grossAmount) : '—');
    setText('#sales-gross-detail', `Shopee ${(shopee.grossAmount || 0) > 0 ? fmtMoney(shopee.grossAmount) : '—'} · ML ${(ml.grossAmount || 0) > 0 ? fmtMoney(ml.grossAmount) : '—'} · ${dash.periodLabel || ''}`);
    setText('#sales-commission', hasPeriod ? fmtMoney(a.commissionAmount) : '—');
    setText('#sales-commission-detail', `Shopee ${fmtMoney(shopee.commissionAmount || 0)} · ML ${fmtMoney(ml.commissionAmount || 0)} · aprovada ${fmtMoney(a.approvedCommission || 0)} · pendente ${fmtMoney(a.pendingCommission || 0)}`);
    setText('#sales-orders', Number(a.orders || 0) > 0 ? fmtInt(a.orders) : '—');
    setText('#sales-orders-detail', Number(a.orders || 0) > 0
      ? `Shopee ${fmtInt(shopee.orders || 0)} · ML ${fmtInt(ml.orders || 0)} · ${dash.periodLabel || ''}`
      : 'O painel do ML não forneceu a quantidade de pedidos individualizados neste resumo.');
    setText('#sales-ticket', (a.grossAmount || 0) > 0 && a.orders > 0 ? fmtMoney(a.grossAmount / a.orders) : '—');
    setText('#sales-ticket-detail', 'Receita ÷ pedidos no período');
    setText('#sales-events-detail', individualRows.length
      ? `${fmtInt(individualRows.length)} evento(s) individualizados · os resumos mensais do ML ficam separados abaixo`
      : 'O Mercado Livre retornou comissão agregada por mês, não uma lista de pedidos individuais.');

    if (list) {
      if (!hasEvents) {
        list.innerHTML = '<div class="empty"><b>Nenhum pedido individual recebido</b><br>O painel atual do Mercado Livre retorna valores mensais agregados. Veja o detalhamento por etiqueta logo abaixo.</div>';
      } else {
        const platformLabel = p => p === 'shopee' ? 'Shopee' : p === 'mercado_livre' ? 'Mercado Livre' : escapeHtml(p || '—');
        const statusLabel = st => ({ approved: 'Aprovada', pending: 'Pendente', processing: 'Processando', cancelled: 'Cancelada' })[st] || escapeHtml(st || '—');
        list.innerHTML = rows.map(e => {
          const when = e.occurred_at || e.imported_at;
          const id = String(e.external_order_id || '');
          const manual = id.startsWith('manual:');
          const mlMonthly = id.startsWith('ml:ganancias:');
          const ref = manual
            ? `Lançamento manual ${escapeHtml(id.slice(7))}`
            : mlMonthly
              ? `Resumo geral · ${escapeHtml(id.slice('ml:ganancias:'.length))}`
              : escapeHtml(id || `#${e.id}`);
          const meta = mlMonthly
            ? 'Comissão agregada do período · sem identificador de pedido individual neste endpoint'
            : `${when ? new Date(when).toLocaleString('pt-BR') : '—'} · ${fmtInt(e.orders_count ?? 1)} pedido(s)`;
          return `<div class="offer-row">
            <div class="offer-main">
              <span class="offer-title">${platformLabel(e.platform)} · ${ref}</span>
              <span class="offer-meta">${meta}</span>
            </div>
            <div class="offer-side">
              <strong>Comissão ${fmtMoney(e.commission_amount)}</strong>
              <span class="offer-status ${e.status === 'approved' ? 'qualified' : e.status === 'cancelled' ? 'rejected' : 'monitoring'}">${statusLabel(e.status)}</span>
            </div>
          </div>`;
        }).join('');
      }
    }

    if (breakdownList) {
      if (breakdownResult?.error) {
        breakdownList.innerHTML = `<div class="empty">Não foi possível carregar as métricas por etiqueta: ${escapeHtml(breakdownResult.error)}</div>`;
      } else if (!breakdowns.length) {
        breakdownList.innerHTML = '<div class="empty">Nenhuma métrica por etiqueta retornada pelo painel até agora. Use Sincronizar para consultar novamente.</div>';
      } else {
        breakdownList.innerHTML = breakdowns.map(item => {
          const rate = Number(item.conversion_rate || 0);
          const ratePct = rate <= 1 ? rate * 100 : rate;
          return `<div class="offer-row">
            <div class="offer-main">
              <span class="offer-title">${escapeHtml(item.dimension_label || 'Sem etiqueta')} · ${escapeHtml(item.period_month || '')}</span>
              <span class="offer-meta">${fmtInt(item.clicks)} cliques · ${fmtInt(item.touchpoints)} touchpoints · conversão ${ratePct.toLocaleString('pt-BR',{maximumFractionDigits:2})}%</span>
            </div>
            <div class="offer-side">
              <strong>${fmtInt(item.quantity)} quantidade(s) reportada(s)</strong>
              <span class="offer-status monitoring">Ganhos ${fmtMoney(item.earnings)}</span>
            </div>
          </div>`;
        }).join('');
      }
    }
  } catch (e) {
    if (list) list.innerHTML = `<div class="empty">Não foi possível carregar as vendas: ${escapeHtml(e.message)}</div>`;
    if (breakdownList && !list) breakdownList.innerHTML = `<div class="empty">${escapeHtml(e.message)}</div>`;
  }
}


async function loadSettings() {
  try {
    const s = await api('/api/settings');
    const weights = s.category_weights || {};
    const nums = $$('.setting input[type=number]');

    ['perfumaria', 'tenis', 'camisetas', 'geral'].forEach((k, i) => {
      if (nums[i]) {
        nums[i].value = weights[k] ?? [50, 25, 15, 10][i];
      }
    });

    const q = s.qualification || {};

    if (nums[4]) nums[4].value = q.minRating ?? 4.5;
    if (nums[5]) nums[5].value = q.minReviews ?? 20;
    if (nums[6]) nums[6].value = q.minScore ?? 75;

    const publishing = s.publishing || {};
    const autoPublish = $('#auto-publish-setting');
    if (autoPublish) autoPublish.checked = publishing.autoPublish ?? true;

    updateTotal();

  } catch (e) {
    console.warn('Configurações ainda não carregadas:', e.message);
  }
}

function updateTotal() {
  const a = $$('.setting input[type=number]')
    .slice(0, 4)
    .reduce((s, x) => s + Number(x.value), 0);

  $('#total').textContent = a + '%';

  return a;
}

$$('.setting input[type=number]')
  .slice(0, 4)
  .forEach(x => x.addEventListener('input', updateTotal));

$('#save').onclick = async () => {
  const n = $$('.setting input[type=number]');

  const weights = {
    perfumaria: Number(n[0].value),
    tenis: Number(n[1].value),
    camisetas: Number(n[2].value),
    geral: Number(n[3].value)
  };

  if (updateTotal() !== 100) {
    alert('A soma dos pesos precisa totalizar 100%.');
    return;
  }

  try {
    await api('/api/settings/category_weights', {
      method: 'PUT',
      body: JSON.stringify({ value: weights })
    });

    await api('/api/settings/qualification', {
      method: 'PUT',
      body: JSON.stringify({
        value: {
          minRating: Number(n[4].value),
          minReviews: Number(n[5].value),
          minScore: Number(n[6].value)
        }
      })
    });

    await api('/api/settings/publishing', {
      method: 'PUT',
      body: JSON.stringify({ value: { autoPublish: Boolean($('#auto-publish-setting')?.checked) } })
    });

    banner('Configurações salvas no PostgreSQL. A publicação também depende das credenciais e dos bloqueios de segurança do servidor.', true);
    alert('Configurações salvas.');

  } catch (e) {
    alert(`Não foi possível salvar: ${e.message}`);
  }
};

// GRÁFICO — série diária real de ofertas qualificadas e publicações enviadas.
const c = $('#chart');

function draw() {
  if (!c) return;
  let w = c.clientWidth;
  let d = window.devicePixelRatio || 1;
  c.width = w * d;
  c.height = 150 * d;
  let x = c.getContext('2d');
  x.scale(d, d);
  for (let i = 0; i < 4; i++) {
    x.beginPath();
    x.moveTo(0, 10 + i * 40);
    x.lineTo(w, 10 + i * 40);
    x.strokeStyle = '#efedf3';
    x.stroke();
  }
  const series = overviewSeries;
  if (!series.length) return;
  const max = Math.max(1, ...series.flatMap(day => [Number(day.qualified || 0), Number(day.published || 0)]));
  [
    [series.map(day => Number(day.qualified || 0)), '#6246a2'],
    [series.map(day => Number(day.published || 0)), '#80cbb0']
  ].forEach(([v, col]) => {
    x.beginPath();
    v.forEach((n, i) => {
      let px = v.length === 1 ? w / 2 : i / (v.length - 1) * w;
      let py = 140 - (n / max) * 125;
      i ? x.lineTo(px, py) : x.moveTo(px, py);
    });
    x.strokeStyle = col;
    x.lineWidth = 2.4;
    x.lineJoin = 'round';
    x.stroke();
  });
}

window.onresize = draw;

loadStatus();
loadIntegrations();
loadSettings();

setInterval(loadStatus, 30000);

// ======================================
// INTEGRAÇÃO COM WHATSAPP
// ======================================

let whatsappGroupsSynced = false;
let whatsappSyncInProgress = false;

function setWhatsAppStatus(status, message = '') {
  const pill = $('#whatsapp-status');
  const text = $('#whatsapp-message');

  const labels = {
    disconnected: 'Desconectado',
    starting: 'Iniciando...',
    qr: 'Aguardando leitura do QR Code',
    authenticated: 'Autenticado',
    ready: 'Conectado',
    auth_failure: 'Falha na autenticação',
    error: 'Erro na conexão'
  };

  if (pill) {
    pill.textContent = labels[status] || status || 'Desconhecido';
  }

  const messages = {
    disconnected: 'Clique em "Conectar WhatsApp" para gerar o QR Code.',
    starting: 'Iniciando o WhatsApp Web...',
    qr: 'Leia o QR Code usando a opção Aparelhos conectados no celular.',
    authenticated: 'Autenticado. Aguardando o WhatsApp ficar pronto...',
    ready: 'WhatsApp conectado com sucesso!',
    auth_failure: 'Falha na autenticação. Tente conectar novamente.',
    error: 'Não foi possível iniciar a conexão.'
  };

  if (text) {
    text.textContent = message || messages[status] || '';
  }
}

async function loadWhatsAppStatus() {
  try {
    const data = await api('/api/whatsapp/status');

    setWhatsAppStatus(
      data.status,
      data.lastError ? `Erro: ${data.lastError}` : ''
    );

    const box = $('#whatsapp-qr-container');
    const img = $('#whatsapp-qr-code');

    if (data.status === 'qr' && data.qrDataUrl) {
      img.src = data.qrDataUrl;
      box.hidden = false;
    } else {
      box.hidden = true;

      if (data.status === 'ready') {
        img.removeAttribute('src');
      }
    }

    if (data.status === 'ready' && !whatsappGroupsSynced && !whatsappSyncInProgress) {
      whatsappSyncInProgress = true;
      whatsappGroupsSynced = true; // evita repetir a sincronização a cada polling em caso de erro
      try {
        const sync = await api('/api/whatsapp/groups/sync', { method: 'POST' });
        await loadPublicationGroups();
        const message = $('#whatsapp-message');
        if (message) {
          message.textContent = `${sync.discovered} grupo(s) encontrado(s). Configure os destinos na tela Publicações.`;
        }
      } catch (syncError) {
        console.error('Falha ao sincronizar grupos do WhatsApp:', syncError);
        const message = $('#whatsapp-message');
        if (message) message.textContent = `WhatsApp conectado, mas a busca dos grupos falhou: ${syncError.message}`;
      } finally {
        whatsappSyncInProgress = false;
      }
    } else if (data.status !== 'ready') {
      whatsappGroupsSynced = false;
    }

    return data;

  } catch (e) {
    setWhatsAppStatus(
      'error',
      `Não foi possível consultar o WhatsApp: ${e.message}`
    );

    return null;
  }
}

async function connectWhatsApp() {
  const button = $('#whatsapp-connect');

  if (button) {
    button.disabled = true;
    button.textContent = 'Conectando...';
  }

  setWhatsAppStatus(
    'starting',
    'Solicitando geração do QR Code...'
  );

  try {
    await api('/api/whatsapp/connect', {
      method: 'POST'
    });

    await loadWhatsAppStatus();

  } catch (e) {
    setWhatsAppStatus(
      'error',
      `Falha ao conectar: ${e.message}`
    );

  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = 'Conectar WhatsApp';
    }
  }
}

// Botão para iniciar conexão
$('#whatsapp-connect')?.addEventListener('click', connectWhatsApp);


function fmtCheckedAt(value){
  if(!value) return "";
  const d=new Date(value);
  return Number.isNaN(d.getTime())?"":` · último teste ${d.toLocaleString("pt-BR")}`;
}
async function loadIntegrations(){
  try{
    const data=await api("/api/integrations/status");
    const shopee=data.shopee||{}, meli=data.mercado_livre||{};
    const sp=$("#shopee-status-pill"), sr=$("#shopee-result");
    if(sp){ sp.textContent=shopee.connected?"Conectada":(shopee.credentialsConfigured?"Credenciais configuradas":"Não conectada"); sp.className="status-pill"; }
    if(sr && shopee.lastResult) sr.textContent=`${shopee.lastResult}${fmtCheckedAt(shopee.lastCheckedAt)}`;
    const mp=$("#meli-status-pill"), mr=$("#meli-result");
    if(mp){
      if(meli.affiliatePanelCookieConfigured && meli.ok) mp.textContent="Sessão do painel validada";
      else if(meli.affiliatePanelCookieConfigured && meli.ok===false) mp.textContent="Falha ao validar sessão";
      else if(meli.affiliatePanelCookieConfigured) mp.textContent="Sessão configurada";
      else mp.textContent=meli.tokenStored?"OAuth válido · painel não configurado":"Não conectado";
      mp.className="status-pill";
    }
    if(mr){
      mr.textContent=(meli.lastResult || (meli.affiliatePanelCookieConfigured?"Sessão do painel cadastrada; aguardando sincronização.":"Configure a sessão da Central de Afiliados para importar vendas e comissões."))+`${fmtCheckedAt(meli.lastCheckedAt)}`;
    }
  }catch{ /* mantém o estado atual da tela */ }
}

async function testShopeeConnection() {
  const button = $("#test-shopee");
  const result = $("#shopee-result");
  const pill = $("#shopee-status-pill");
  if (button) { button.disabled = true; button.textContent = "Testando..."; }
  if (result) result.textContent = "Consultando a Shopee Open API...";
  try {
    const data = await api("/api/shopee/test", { method: "POST" });
    if (pill) { pill.textContent = "Conectada"; pill.className = "status-pill"; }
    if (result) result.textContent = `Autenticação aceita · operação ${data.operation || "productOfferV2"} · produtos retornados: ${data.productsReturned ?? 0} · ${data.sampleProduct || "sem produto de exemplo"}`;
    banner("Shopee Open API respondeu corretamente. A qualificação continua sujeita às regras de nota, avaliações e histórico de preços.", true);
  } catch (error) {
    if (pill) { pill.textContent = "Falha no teste"; pill.className = "status-pill"; }
    if (result) result.textContent = error.message;
  } finally {
    if (button) { button.disabled = false; button.textContent = "Testar conexão Shopee"; }
  }
}
$("#test-shopee")?.addEventListener("click", testShopeeConnection);

$("#connect-meli")?.addEventListener("click", () => {
  window.location.assign("/api/mercadolivre/oauth/start");
});

async function testMercadoLivreConnection() {
  const button = $("#test-meli");
  const result = $("#meli-result");
  const pill = $("#meli-status-pill");
  if (button) { button.disabled = true; button.textContent = "Diagnosticando..."; }
  if (result) result.textContent = "Verificando token, aplicação, catálogo e busca de anúncios...";
  try {
    const data = await api("/api/mercadolivre/diagnostics");
    const x = data.summary || {};
    const parts = [
      `OAuth ${x.tokenValid ? "válido" : "inválido"}`,
      `catálogo ${x.catalogSearchAllowed ? "HTTP 200" : "indisponível"}`,
      `busca tradicional ${x.publicSearchAllowed ? "HTTP 200" : "bloqueada"}`,
      `produtos de catálogo: ${x.catalogProductsReturned ?? 0}`,
      `anúncios vencedores: ${x.catalogHasBuyBoxWinner ? "encontrados" : "não encontrados nesta amostra"}`
    ];
    if (pill) {
      pill.textContent = x.tokenValid ? (x.publicSearchAllowed ? "Conectado" : "OAuth válido · busca restrita") : "Não conectado";
      pill.className = x.tokenValid ? "status-pill" : "status-pill";
    }
    if (result) result.textContent = parts.join(" · ");
  } catch (error) {
    if (result) result.textContent = error.message;
  } finally {
    if (button) { button.disabled = false; button.textContent = "Diagnosticar API"; }
  }
}
$("#test-meli")?.addEventListener("click", testMercadoLivreConnection);

async function syncMercadoLivrePanel() {
  const button = $("#sync-meli-panel");
  const result = $("#meli-result");
  const pill = $("#meli-status-pill");
  if (button) { button.disabled = true; button.textContent = "Sincronizando..."; }
  if (result) result.textContent = "Consultando a Central de Afiliados e importando os valores disponíveis...";
  try {
    const data = await api("/api/affiliate/sync/mercadolivre", { method: "POST" });
    if (pill) { pill.textContent = "Sessão do painel validada"; pill.className = "status-pill"; }
    if (result) result.textContent = "Sincronização concluída · " + (data.synced ?? 0) + " registro(s) importado(s) · vendas " + fmtMoney(data.grossAmount ?? 0) + " · comissão " + fmtMoney(data.commissionAmount ?? 0) + fmtCheckedAt(data.syncedAt);
    await Promise.allSettled([loadIntegrations(), loadSales(), loadOverview()]);
  } catch (error) {
    if (pill) { pill.textContent = "Falha na sincronização"; pill.className = "status-pill"; }
    if (result) result.textContent = error.message;
  } finally {
    if (button) { button.disabled = false; button.textContent = "Sincronizar vendas e comissões"; }
  }
}
$("#sync-meli-panel")?.addEventListener("click", syncMercadoLivrePanel);



// Botão para atualizar manualmente
$('#whatsapp-refresh')?.addEventListener(
  'click',
  loadWhatsAppStatus
);

// Consulta inicial
loadWhatsAppStatus();

// Atualiza o QR e o status automaticamente
setInterval(loadWhatsAppStatus, 2000);


// ======================================
// DESTINOS DE PUBLICAÇÃO WHATSAPP
// ======================================

function escapeHtml(value) {
  return String(value ?? '').replace(/[&<>"']/g, char => ({
    '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;'
  })[char]);
}

async function loadPublicationGroups() {
  const container = $('#publication-groups-list');
  if (!container) return;

  container.innerHTML = '<p class="sub">Carregando grupos cadastrados...</p>';

  try {
    const groups = await api('/api/groups');
    const whatsappGroups = groups.filter(group => group.platform === 'whatsapp');

    if (!whatsappGroups.length) {
      container.innerHTML = '<div class="empty"><h3>Nenhum grupo encontrado</h3><p>Conecte o WhatsApp em Integrações ou clique em Atualizar grupos.</p></div>';
      updatePublicationSelectionCount();
      return;
    }

    container.innerHTML = whatsappGroups.map(group => `
      <label class="publication-group-option">
        <input type="checkbox" class="publication-group-checkbox"
          value="${escapeHtml(group.external_group_id)}" ${group.active ? 'checked' : ''}>
        <span class="publication-group-details">
          <strong>${escapeHtml(group.name)}</strong>
          <small>${group.active ? 'Destino selecionado' : 'Disponível para seleção'}</small>
        </span>
      </label>
    `).join('');

    $$('.publication-group-checkbox').forEach(input => {
      input.addEventListener('change', () => {
        const checked = $$('.publication-group-checkbox:checked');
        if (checked.length > 5) {
          input.checked = false;
          alert('Você pode selecionar no máximo 5 grupos.');
        }
        updatePublicationSelectionCount();
      });
    });

    updatePublicationSelectionCount();
  } catch (error) {
    container.innerHTML = `<p class="sub">Erro ao carregar grupos: ${escapeHtml(error.message)}</p>`;
  }
}

function updatePublicationSelectionCount() {
  const selected = $$('.publication-group-checkbox:checked').length;
  const counter = $('#publication-selection-count');
  const saveButton = $('#save-publication-groups');

  if (counter) counter.textContent = `${selected} de 5 grupos selecionados (mínimo 2)`;
  if (saveButton) saveButton.disabled = selected < 2 || selected > 5;
}

async function refreshPublicationGroups() {
  const button = $('#refresh-publication-groups');
  if (button) {
    button.disabled = true;
    button.textContent = 'Buscando grupos...';
  }

  try {
    const status = await api('/api/whatsapp/status');
    if (status.status !== 'ready') {
      throw new Error('O WhatsApp ainda não está conectado. Conecte-o em Integrações primeiro.');
    }
    const result = await api('/api/whatsapp/groups/sync', { method: 'POST' });
    whatsappGroupsSynced = true;
    await loadPublicationGroups();
    alert(`${result.discovered} grupo(s) encontrado(s).`);
  } catch (error) {
    alert(`Não foi possível atualizar os grupos: ${error.message}`);
  } finally {
    if (button) {
      button.disabled = false;
      button.textContent = '↻ Atualizar grupos';
    }
  }
}

async function savePublicationGroups() {
  const selected = $$('.publication-group-checkbox:checked').map(input => input.value);
  if (selected.length < 2 || selected.length > 5) {
    alert('Selecione de 2 a 5 grupos.');
    return;
  }

  const button = $('#save-publication-groups');
  if (button) {
    button.disabled = true;
    button.textContent = 'Salvando...';
  }

  try {
    await api('/api/groups/selection', {
      method: 'PUT',
      body: JSON.stringify({ groupIds: selected })
    });
    await loadPublicationGroups();
    await loadStatus();
    alert('Destinos de publicação salvos com sucesso.');
  } catch (error) {
    alert(`Não foi possível salvar os destinos: ${error.message}`);
  } finally {
    if (button) {
      button.textContent = 'Salvar destinos';
      updatePublicationSelectionCount();
    }
  }
}

$('#refresh-publication-groups')?.addEventListener('click', refreshPublicationGroups);
$('#save-publication-groups')?.addEventListener('click', savePublicationGroups);

async function sendWhatsAppTestMessage() {
  const button = $('#send-whatsapp-test');
  const result = $('#whatsapp-test-result');
  if (!button || !result) return;
  const confirmed = window.confirm('Enviar uma única mensagem identificada como TESTE para um dos grupos selecionados?');
  if (!confirmed) return;

  button.disabled = true;
  button.textContent = 'Enviando...';
  result.textContent = 'Verificando conexão e enviando a mensagem...';
  try {
    const response = await api('/api/whatsapp/test-message', { method: 'POST' });
    result.textContent = `Mensagem enviada para: ${response.groupName}. Confira o grupo no WhatsApp.`;
    result.style.color = '#176b45';
  } catch (error) {
    result.textContent = `Não foi possível enviar: ${error.message}`;
    result.style.color = '#a33';
  } finally {
    button.disabled = false;
    button.textContent = 'Enviar mensagem de teste';
  }
}

$('#send-whatsapp-test')?.addEventListener('click', sendWhatsAppTestMessage);
loadPublicationGroups();


// ======================================
// EXECUÇÃO MANUAL DA VARREDURA
// ======================================
function moneyBRL(value) {
  const amount = Number(value);
  return Number.isFinite(amount)
    ? amount.toLocaleString("pt-BR", { style: "currency", currency: "BRL" })
    : "Preço indisponível";
}

async function loadDeals() {
  const list = $("#offers-list");
  if (!list) return;
  list.innerHTML = '<div class="empty"><h3>Carregando produtos...</h3></div>';
  try {
    const [offers, publications] = await Promise.all([
      api("/api/offers?status=all&limit=100"),
      api("/api/publications")
    ]);
    const safeOffers = Array.isArray(offers) ? offers : [];
    const qualified = safeOffers.filter(x => x.status === "qualified").length;
    const rejected = safeOffers.filter(x => x.status === "rejected").length;
    const pendingData = safeOffers.filter(x => x.status === "pending_data").length;
    const monitoring = safeOffers.filter(x => x.status === "monitoring").length;
    const published = Array.isArray(publications)
      ? publications.filter(x => x.status === "published").length
      : 0;
    if ($("#offers-analyzed")) $("#offers-analyzed").textContent = String(safeOffers.length);
    if ($("#offers-approved")) $("#offers-approved").textContent = String(qualified);
    if ($("#offers-rejected")) $("#offers-rejected").textContent = String(rejected);
    if ($("#offers-published")) $("#offers-published").textContent = String(published);
    const analyzedNote = $("#offers-analyzed")?.parentElement?.querySelector("em");
    if (analyzedNote) analyzedNote.textContent = String(monitoring) + " em monitoramento · " + String(pendingData) + " aguardando dados";

    if (!safeOffers.length) {
      list.innerHTML = '<div class="empty"><h3>Nenhum produto coletado ainda</h3><p>Execute uma varredura. Quando as fontes retornarem produtos, eles aparecerão aqui com preço e diagnóstico.</p></div>';
      return;
    }

    list.innerHTML = safeOffers.map(offer => {
      const statusLabels = { qualified: "Aprovada", rejected: "Rejeitada", monitoring: "Em monitoramento", pending_data: "Aguardando dados" };
      const status = statusLabels[offer.status] || offer.status;
      const statusClass = offer.status === "qualified" ? "qualified" : offer.status === "rejected" ? "rejected" : "monitoring";
      const productUrl = /^https:\/\//i.test(String(offer.product_url || "")) ? offer.product_url : "";
      const title = escapeHtml(offer.title || "Produto sem título");
      const link = productUrl
        ? `<a class="offer-title" href="${escapeHtml(productUrl)}" target="_blank" rel="noopener noreferrer">${title}</a>`
        : `<strong class="offer-title">${title}</strong>`;
      const rating = offer.rating == null ? "Nota indisponível" : `Nota ${Number(offer.rating).toFixed(1)} ★`;
      const reviews = offer.review_count == null ? "avaliações indisponíveis" : `${Number(offer.review_count).toLocaleString("pt-BR")} avaliações`;
      const reason = escapeHtml(offer.rejection_reason || (offer.status === "qualified" ? "Passou pelos critérios de qualificação." : "Não atingiu todos os critérios."));
      const affiliate = offer.affiliate_url
        ? '<span class="offer-affiliate ready">Link afiliado disponível</span>'
        : '<span class="offer-affiliate">Link afiliado pendente</span>';
      return `
        <article class="offer-row">
          <div class="offer-main">
            ${link}
            <span class="offer-meta">${escapeHtml(offer.platform || "fonte")} · ${escapeHtml(offer.category || "geral")} · ${rating} · ${reviews}</span>
            <span class="offer-reason">${reason}</span>
          </div>
          <div class="offer-side">
            <strong>${moneyBRL(offer.current_price)}</strong>
            <span class="offer-score">Score ${Number(offer.score || 0)}/100</span>
            <span class="offer-status ${statusClass}">${status}</span>
            ${affiliate}
          </div>
        </article>
      `;
    }).join("");
  } catch (error) {
    list.innerHTML = `<div class="empty"><h3>Não foi possível carregar as ofertas</h3><p>${escapeHtml(error.message)}</p></div>`;
  }
}

$("#refresh-offers")?.addEventListener("click", loadDeals);

async function runManualScan() {
  const button = $('#run-scan-button');
  const result = $('#scan-result');
  if (!button) return;

  button.disabled = true;
  button.textContent = '⏳ Executando varredura...';
  if (result) result.textContent = 'A varredura foi iniciada. Isso pode levar alguns minutos.';

  try {
    const data = await api('/api/scan', { method: 'POST' });
    const statusLabels = {
      completed: 'concluída',
      completed_with_errors: 'concluída com algumas falhas',
      blocked_pending_integrations: 'bloqueada: integrações pendentes'
    };
    const status = statusLabels[data.status] || data.status || 'finalizada';
    const summary = `Varredura ${status}. Encontradas: ${data.found ?? 0}; qualificadas: ${data.qualified ?? 0}; rejeitadas: ${data.rejected ?? 0}.`;
    const errorDetails = Array.isArray(data.errors) && data.errors.length
      ? `\n\nFalhas das fontes:\n${data.errors.map(item => `• ${item.platform || item.stage || 'Fonte'}${item.category ? ` / ${item.category}` : ''}: ${item.message}`).join('\n')}`
      : '';
    const sourceDetails = Array.isArray(data.sourceDiagnostics) && data.sourceDiagnostics.length
      ? `\n\nModo de coleta:\n${data.sourceDiagnostics.map(item => `• ${item.category}: ${item.mode === 'catalog_fallback' ? 'catálogo (alternativa ao 403)' : item.mode}; produtos verificados: ${item.catalogProductsChecked ?? 0}; anúncios encontrados: ${item.productsReturned ?? 0}${item.warnings?.length ? ` — ${item.warnings.join('; ')}` : ''}`).join('\n')}`
      : '';
    const nextStep = data.status === 'blocked_pending_integrations' && !(data.found ?? 0)
      ? '\n\nVerifique se MELI_ENABLED=true está definido no arquivo .env e reinicie o servidor. A Shopee permanece desativada até a liberação da Open API.'
      : '';
    if (result) {
      result.textContent = summary + errorDetails + sourceDetails + nextStep;
      result.style.whiteSpace = 'pre-line';
      result.style.color = data.status === 'completed' ? '#176b45' : '#8a5700';
    }
    await loadStatus();
    if (typeof loadDeals === 'function') await loadDeals();
  } catch (error) {
    if (result) {
      result.textContent = `Não foi possível executar a varredura: ${error.message}`;
      result.style.color = '#a33';
    } else {
      alert(`Não foi possível executar a varredura: ${error.message}`);
    }
  } finally {
    button.disabled = false;
    button.textContent = '▶ Executar varredura';
  }
}
$('#run-scan-button')?.addEventListener('click', runManualScan);


// Lançamento manual mensal (Shopee / Mercado Livre)
(() => {
  const monthInput = $('#manual-month');
  if (monthInput && !monthInput.value) {
    const now = new Date();
    monthInput.value = `${now.getFullYear()}-${String(now.getMonth() + 1).padStart(2, '0')}`;
  }
  $('#manual-save')?.addEventListener('click', async () => {
    const button = $('#manual-save');
    const result = $('#manual-result');
    const payload = {
      platform: $('#manual-platform')?.value,
      month: monthInput?.value,
      gross_amount: Number($('#manual-gross')?.value),
      commission_amount: Number($('#manual-commission')?.value),
      orders_count: Number($('#manual-orders')?.value)
    };
    if (!payload.month || !Number.isFinite(payload.gross_amount) || !Number.isFinite(payload.commission_amount) || !Number.isInteger(payload.orders_count)) {
      if (result) result.textContent = 'Preencha mês, vendas, comissão e pedidos.';
      return;
    }
    button.disabled = true;
    try {
      await api('/api/affiliate/manual', { method: 'POST', body: JSON.stringify(payload) });
      if (result) result.textContent = `Lançamento salvo: ${payload.platform === 'shopee' ? 'Shopee' : 'Mercado Livre'} · ${payload.month}. A Visão geral já soma os dois marketplaces.`;
      await Promise.allSettled([loadOverview(), loadSales()]);
    } catch (error) {
      if (result) result.textContent = `Não foi possível salvar: ${error.message}`;
    } finally {
      button.disabled = false;
    }
  });
})();
