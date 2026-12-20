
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
  if (id === 'publishing') loadPublicationGroups();
  if (id === 'deals') loadDeals();
}

$$('[data-page]').forEach(x => x.onclick = () => go(x.dataset.page));
$$('[data-go]').forEach(x => x.onclick = () => go(x.dataset.go));

$('#menu').onclick = () => $('#sidebar').classList.toggle('open');

// Ações de interface que ainda dependem de integrações externas.
$('#overview-period')?.addEventListener('change', event => {
  banner(`Período selecionado: ${event.target.value}. Os indicadores demonstrativos desta tela não mudam até a integração de vendas ser liberada.`);
});

$('#sync-sales')?.addEventListener('click', () => {
  banner('Sincronização indisponível: as integrações de vendas e comissões da Shopee e do Mercado Livre ainda aguardam liberação de API.');
  go('integrations');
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

async function loadStatus() {
  try {
    const [health, dash] = await Promise.all([
      api('/health'),
      api('/api/dashboard')
    ]);

    banner(
      `API conectada · PostgreSQL conectado · Ofertas qualificadas: ${
        (dash.totals.find(x => x.status === 'qualified') || {}).total || 0
      } · Grupos ativos: ${dash.groups.active} · Fontes ativas: ${dash.sources.active}`,
      true
    );

  } catch (e) {
    banner(
      `Backend indisponível: ${e.message}. Inicie PostgreSQL e execute npm run dev.`
    );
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

// GRÁFICO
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

  [
    [
      [42,49,45,60,54,69,63,73,66,83,77,92,81,89,72,85,96,86,103,92,110,98,119,108,125,111,128,119,136,124],
      '#6246a2'
    ],
    [
      [23,29,25,34,31,38,36,42,38,47,43,51,47,54,42,49,57,51,62,55,66,57,70,64,74,67,76,71,81,74],
      '#80cbb0'
    ]
  ].forEach(([v, col]) => {
    x.beginPath();

    v.forEach((n, i) => {
      let px = i / (v.length - 1) * w;
      let py = 140 - n * .9;

      i ? x.lineTo(px, py) : x.moveTo(px, py);
    });

    x.strokeStyle = col;
    x.lineWidth = 2.4;
    x.lineJoin = 'round';
    x.stroke();
  });
}

draw();
window.onresize = draw;

loadStatus();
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
