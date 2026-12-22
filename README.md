[![Deploy to Render](https://render.com/images/deploy-to-render-button.svg)](https://render.com/deploy?repo=https://github.com/isaacnetoo/garimpo-pro)

# Garimpo Pro — primeira versão executável

Base do sistema de garimpo, avaliação, espelhamento e distribuição de ofertas. O painel antigo foi preservado e agora é servido pelo backend Express.

## O que já funciona nesta versão

- API Node.js/Express servindo o painel em `http://localhost:3000`.
- PostgreSQL com schema para ofertas, histórico de preços, fontes, grupos, publicações, contas de afiliado e eventos de comissão.
- API de saúde, dashboard, consulta/cadastro de ofertas, configurações persistentes, cadastro/ativação de grupos e cadastro/teste de feeds RSS.
- Regras configuráveis: pesos 50/25/15/10, nota mínima 4,5, pelo menos 20 avaliações e score mínimo 75.
- Avaliação e deduplicação por plataforma + ID externo.
- Registro de histórico de preço com limite de uma amostra por produto por hora.
- Validação de desconto baseada exclusivamente no histórico armazenado no PostgreSQL: exige observações distribuídas por pelo menos 90 dias; o campo de preço anterior do anúncio não é aceito como prova.
- Critérios de nota, avaliações e score lidos das configurações persistidas; pesos de categoria também controlam a distribuição da coleta.
- Bloqueio de varreduras simultâneas no mesmo processo e validação dos parâmetros de configuração.
- Fila de publicações idempotente: uma oferta qualificada é enfileirada para todos os grupos ativos, sem duplicar a mesma oferta no mesmo grupo.
- Cadastro de duas ou mais contas de afiliados, importação futura de eventos por conta e endpoint de consolidação com divisão 50/50 sobre comissões aprovadas.
- Agendamento de varredura de hora em hora (configurável).

## O que ainda depende de acesso externo ou implementação específica

- **Shopee:** conector de busca e criação de link real aguarda a Open API, credenciais e validação do contrato oficial. Não há geração real de link sem isso.
- **Mercado Livre:** conector de busca, OAuth e dados de afiliados ainda precisam ser implementados após confirmar endpoints e permissões disponíveis para a conta.
- **WhatsApp:** a fila está pronta, mas o envio não é ativado sem um provedor autorizado que suporte os grupos existentes. Não usar sessão pessoal, QR não oficial ou automação que viole os termos.
- **Telegram:** cadastro de fonte está previsto; ingestão automática precisa de bot autorizado/adicionado ao canal e implementação do adaptador.
- **Sites:** nesta versão há leitura de feeds RSS. Não há scraping genérico de páginas.
- **Vendas/comissões:** o schema e os endpoints de consolidação estão preparados no banco, mas a importação de pedidos depende das APIs/relatórios que as contas realmente disponibilizarem.

O painel anterior contém áreas demonstrativas. Os dados de gráficos e indicadores que não vêm da API não devem ser tratados como resultados reais.

**Importante sobre o histórico:** ofertas novas serão armazenadas e acompanhadas, mas não poderão ser aprovadas por desconto histórico até existir uma série de preços cobrindo pelo menos 90 dias. Isso é intencional para evitar validar descontos com base apenas no preço 'de/por' informado pelo anúncio.

## Requisitos

- Node.js 20+
- Docker Desktop (ou PostgreSQL 15+ instalado)

## Instalação local (Windows PowerShell)

```powershell
# 1. Extraia o ZIP e entre na pasta garimpo-pro
Copy-Item .env.example .env

# 2. Suba o PostgreSQL
 docker compose up -d

# 3. Instale dependências
 npm install

# 4. Crie/atualize as tabelas
 npm run db:init

# 5. Inicie o painel + API
 npm run dev
```

Abra `http://localhost:3000`.

## Endpoints principais

- `GET /health`
- `GET /api/dashboard`
- `GET /api/offers?status=qualified|rejected|pending|all`
- `POST /api/offers/intake` — ingestão de produto já obtido por fonte autorizada
- `POST /api/offers/:id/affiliate-link` — solicita link ao adaptador; responde pendência se a API ainda não estiver pronta
- `GET/PUT /api/settings` e `/api/settings/:key`
- `GET/POST /api/groups`, `PATCH /api/groups/:id`
- `GET/POST /api/sources`, `POST /api/sources/:id/check` (RSS nesta versão)
- `GET /api/affiliate/accounts`, `POST /api/affiliate/accounts`, `GET /api/affiliate/events`, `GET /api/affiliate/summary`
- `GET /api/publications`, `POST /api/publications/queue`
- `POST /api/scan`

### Exemplo: cadastrar um feed RSS

```bash
curl -X POST http://localhost:3000/api/sources \
  -H 'Content-Type: application/json' \
  -d '{"name":"Ofertas autorizadas","sourceType":"rss","sourceUrl":"https://exemplo.com/feed.xml"}'
```

### Exemplo: cadastrar grupo (destino)

```bash
curl -X POST http://localhost:3000/api/groups \
  -H 'Content-Type: application/json' \
  -d '{"name":"Grupo principal","platform":"whatsapp","externalGroupId":"ID_FORNECIDO_PELO_PROVEDOR"}'
```

O cadastro não significa que o grupo já pode receber mensagens: o provedor precisa confirmar que o destino é suportado e autorizado.

## Segurança

- Nunca compartilhe App Secret, access token ou refresh token no chat.
- Não versione `.env` (já ignorado pelo Git).
- Use HTTPS, senha forte de banco, firewall e criptografia de credenciais antes de publicar em VPS.
- Restrinja CORS e proteja a API com autenticação antes de expor à internet. Esta versão é para desenvolvimento local, não para VPS aberta.

## Testes

```bash
npm test
```

## Atualização desta edição — coletor público do Mercado Livre

O adaptador `src/collectors/mercado-livre` agora consulta a busca pública oficial `api.mercadolibre.com/sites/MLB/search`, normaliza os anúncios e limita cada consulta a 50 resultados. Ele registra preço, URL, imagem, condição, estoque disponível, vendedor, vendas informadas e frete grátis quando esse dado é fornecido pela busca. A consulta pode usar `MELI_ACCESS_TOKEN` se estiver configurado, mas a busca pública básica não exige que o usuário compartilhe credenciais no chat.

**Limitações deliberadas:** a busca pública não fornece de forma consistente a nota e a quantidade de avaliações exigidas pelo Garimpo Pro. O coletor não inventa esses campos: envia `rating` e `reviewCount` como indisponíveis e o motor rejeita a oferta até que esses dados sejam obtidos por um endpoint autorizado. Também não gera link de afiliado automaticamente: isso continua dependendo de validar as permissões e o mecanismo disponível na conta do programa de afiliados. Portanto, a coleta pública pode funcionar antes da aprovação do DevCenter, mas não equivale à integração completa de afiliados.

## Segurança adicional

Em `NODE_ENV=production`, o servidor exige `ADMIN_USER` e `ADMIN_PASSWORD` (mínimo de 16 caracteres) e protege o painel e as rotas com HTTP Basic Authentication. `/health` permanece público para monitoramento. Configure HTTPS na frente do Node (proxy reverso) e use uma senha aleatória forte. Em desenvolvimento local, a autenticação não é imposta.

## Estado real das integrações

| Recurso | Estado nesta versão |
|---|---|
| Busca pública Mercado Livre | Implementada no adaptador; ativação por `MELI_ENABLED=true` |
| Avaliações detalhadas Mercado Livre | Dependem de token/permissão e validação do endpoint |
| Link afiliado Mercado Livre | Pendente de confirmação do mecanismo autorizado da conta |
| Shopee | Aguardando liberação e credenciais da Open API |
| WhatsApp | Fila/idempotência implementadas; envio depende de provedor autorizado que suporte os grupos |
| RSS | Leitura e teste de feed implementados; ingestão/publicação automatizada requer regras adicionais e autorização da fonte |
| Histórico de 90 dias | Persistência implementada; só haverá aprovação baseada em histórico após acumular observações reais por 90 dias |

Para experimentar a busca pública do Mercado Livre localmente, configure `MELI_ENABLED=true` no `.env` e execute `npm run scan`. A API grava o resultado da coleta e o motor pode rejeitar anúncios sem reputação ou histórico suficientes — isso é esperado e evita aprovação indevida.

## Integração experimental com WhatsApp Web

Esta versão inclui um adaptador opcional baseado em `whatsapp-web.js` para conectar uma sessão do WhatsApp Web, listar grupos, selecionar destinos e processar a fila de publicações. É uma integração **não oficial**, sujeita a mudanças, desconexões e restrições/banimento da conta pelo WhatsApp. Não existe garantia de segurança da conta. Use somente em grupos nos quais você tenha autorização para publicar e respeite as regras e o consentimento dos participantes.

### Ativação

1. Instale as dependências com `npm install` (o pacote `whatsapp-web.js` utiliza Chromium/Puppeteer; em Linux pode ser necessário instalar bibliotecas do sistema para o Chromium).
2. Faça backup do `.env` e mantenha a pasta `.wwebjs_auth` protegida. Ela contém a sessão autenticada; não compartilhe nem envie essa pasta.
3. Em `.env`, defina `WHATSAPP_AUTO_SEND=false` inicialmente. Reinicie o backend.
4. Acesse `POST /api/whatsapp/connect` e consulte `GET /api/whatsapp/status` até aparecer o QR Code em `qrDataUrl`. Escaneie-o pelo WhatsApp do telefone.
5. Quando o status for `ready`, chame `POST /api/whatsapp/groups/sync`. Os grupos descobertos entram desativados.
6. Consulte `GET /api/groups` e ative apenas os destinos autorizados com `PATCH /api/groups/:id` enviando `{"active":true}`.
7. Faça um teste manual controlado antes de ativar a fila automática. Para liberar o worker, defina `WHATSAPP_AUTO_SEND=true`, reinicie o backend e habilite `POST /api/whatsapp/auto-send` com `{"enabled":true}`.
8. Para interromper a fila, envie `POST /api/whatsapp/auto-send` com `{"enabled":false}`. Para encerrar a sessão, use `POST /api/whatsapp/disconnect`.

O worker envia até cinco mensagens por ciclo, com intervalo configurável por `WHATSAPP_SEND_DELAY_MS` (padrão 15 segundos). Falhas são registradas como `failed` e não são reenviadas automaticamente. O envio automático exige simultaneamente `WHATSAPP_AUTO_SEND=true`, sessão `ready` e configuração `whatsapp_publishing.enabled=true`.

### Endpoints WhatsApp

- `GET /api/whatsapp/status`
- `POST /api/whatsapp/connect`
- `GET /api/whatsapp/groups`
- `POST /api/whatsapp/groups/sync`
- `POST /api/whatsapp/auto-send` com `{ "enabled": true|false }`
- `POST /api/whatsapp/disconnect`

Em produção, proteja esses endpoints com autenticação e TLS. A autenticação Basic já existente é apenas uma proteção inicial; use senha forte, HTTPS e acesso restrito. O QR Code e os endpoints administrativos não devem ficar publicamente acessíveis.
\n## Fila automática de publicações\n\nCada varredura tenta enfileirar automaticamente ofertas qualificadas que já tenham link afiliado válido para os 2 a 5 grupos WhatsApp ativos. A restrição UNIQUE(offer_id, group_id) impede duplicações por grupo. Ofertas sem link afiliado não são enfileiradas.\n\nO envio efetivo continua protegido por `whatsapp_publishing.enabled=true` no banco, `WHATSAPP_AUTO_SEND=true` no `.env` e WhatsApp conectado. Os coletores Shopee e Mercado Livre ainda dependem das credenciais e integrações oficiais pendentes; esta atualização não transforma stubs em conectores reais nem cria links afiliados.\n

## Atualização — coleta ampliada e reputação oficial

- O coletor do Mercado Livre agora consulta múltiplos termos por categoria (perfumaria, tênis, camisetas e artigos gerais), deduplica anúncios por ID e respeita um intervalo mínimo entre requisições.
- Quando `MELI_ACCESS_TOKEN` estiver configurado, enriquece uma amostra limitada de anúncios com `GET /reviews/item/{ITEM_ID}`, usando `rating_average` e `paging.total` para os critérios de reputação. O endpoint oficial de opiniões requer access token; erros de permissão, expiração e rate limit são exibidos no diagnóstico da varredura.
- O preço `original_price` do anúncio não é tratado como histórico de preço. A aprovação continua bloqueada até o Garimpo Pro acumular histórico real de 90 dias e comprovar nota, quantidade de avaliações e score mínimos.
- A busca pública do Mercado Livre fica habilitada por padrão quando `MELI_ENABLED` não está definido. Se seu `.env` antigo contiver `MELI_ENABLED=false`, altere para `MELI_ENABLED=true` e reinicie o servidor. O `.env` local não é substituído pelo ZIP.
- Shopee permanece desativada até a liberação da Open API e credenciais. A geração de links de afiliado também permanece pendente de confirmação do mecanismo oficial da conta; não publicamos anúncios sem link afiliado válido.

Documentação oficial consultada: [Busca de itens](https://developers.mercadolivre.com.br/pt_br/servicos-gerenciamento-de-contatos/itens-e-buscas) e [Opiniões de produtos](https://developers.mercadolivre.com.br/pt_br/opinioes-sobre-um-produto).


## Permanência das integrações (Render)

- **Shopee Afiliados:** o App ID e o Secret ficam nas Environment Variables do Render. Não há QR nem sessão interativa; os dados continuam disponíveis após deploy enquanto as variáveis permanecerem configuradas.
- **Mercado Livre:** Access Token e Refresh Token são armazenados em PostgreSQL e renovados pelo backend. A permanência depende da permanência do banco. Bancos gratuitos do Render expiram 30 dias após a criação; para uso contínuo, migre o PostgreSQL para um plano pago antes da expiração.
- **WhatsApp:** a sessão é persistida no **PostgreSQL** (`whatsapp_sessions`, via `RemoteAuth` do whatsapp-web.js com store próprio em `src/publishers/whatsapp/postgres-session-store.js`), criptografada com AES-256-GCM usando `WHATSAPP_SESSION_ENCRYPTION_KEY` ou, na falta, `ADMIN_PASSWORD`. O backup é gravado cerca de 1 minuto após a primeira autenticação e atualizado a cada `WHATSAPP_SESSION_BACKUP_MS` (padrão 30 min; backup frequente disputava RAM com o Chrome e ajudava o OOM no free). Por padrão o Chrome **não** sobe na inicialização (`WHATSAPP_AUTOSTART=false`): o painel fica estável e o WhatsApp só consome memória quando você clica em Conectar — aí a sessão é restaurada do banco sem QR. `WHATSAPP_AUTOSTART=true` volta a reconectar sozinho no boot. Quedas de conexão reconectam com backoff (até `WHATSAPP_RECONNECT_MAX_ATTEMPTS`, padrão 3), destruindo o Chrome antigo antes para não acumular processos. QR só volta a ser pedido se a sessão for revogada no celular, expirar no WhatsApp, o banco for apagado ou o segredo de criptografia mudar. Uma sessão LocalAuth antiga ainda presente no disco é migrada para o banco automaticamente na primeira subida. `WHATSAPP_SESSION_PATH` virou só o diretório de trabalho efêmero do Chrome; `WHATSAPP_SESSION_STORE=local` volta ao comportamento antigo (não recomendado no Render).
- O painel não desconecta integrações ao fechar o navegador. Reconexões ainda podem ser necessárias se a conta revogar o acesso, se o provedor invalidar a sessão, se as credenciais forem rotacionadas ou se o armazenamento for perdido.

**Limites do Render Free (honesto):** com a sessão no Postgres, restart, deploy e spin-down não pedem QR de novo — mas o serviço free **dorme após ~15 min sem tráfego** e só acorda com uma requisição HTTP (o painel abrindo, por exemplo); enquanto dorme, nada é enviado, e a fila só anda depois que ele acorda e o WhatsApp reconecta. A RAM do free é pouca para Chrome + WhatsApp Web: pode ficar lento ou cair por memória (a reconexão automática ajuda, não resolve falta de RAM). O banco free também expira (30 dias) e tem 1 GB — se ele for apagado, a sessão vai junto. Um **plano pago** resolve o sono (serviço sempre ligado), dá mais RAM e permite Persistent Disk e banco permanente; o custo deve ser confirmado no painel Render antes de qualquer upgrade.

## Instalação local no macOS (VS Code)

1. Baixe o ZIP desta versão e extraia a pasta `garimpo-pro`.
2. Abra essa pasta no VS Code: **File → Open Folder**.
3. No terminal integrado, rode:

```bash
cp .env.example .env
docker compose up -d
npm install
npm run db:init
npm run dev
```

4. Abra `http://localhost:3000`.

### Credenciais e sessões locais

- Edite apenas o arquivo `.env` local com as credenciais oficiais da Shopee e do Mercado Livre. O arquivo já é ignorado pelo Git e não acompanha o ZIP.
- Shopee: App ID e App Secret ficam no `.env`; o painel não pede login interativo a cada abertura.
- Mercado Livre: depois de concluir o OAuth, os tokens ficam no PostgreSQL do Docker. Não apague o volume `garimpo_pgdata` e não use `docker compose down -v`, pois isso apaga o banco local.
- WhatsApp: o QR é necessário na primeira autenticação. A sessão LocalAuth fica em `~/.garimpo-pro/whatsapp-session` e o servidor tenta restaurá-la ao iniciar. Não apague essa pasta. Uma revogação pelo WhatsApp ou perda da sessão ainda pode exigir novo QR.
- Para encerrar o servidor, use `Ctrl+C`. O banco pode continuar rodando no Docker; para pará-lo, use `docker compose stop`.

**Nota sobre o Mercado Livre:** para o OAuth funcionar com o painel local, o `MELI_REDIRECT_URI` precisa apontar para uma URL HTTPS acessível pelo Mercado Livre e exatamente igual à URL cadastrada no DevCenter. `localhost` sozinho não é suficiente para receber o callback externo. A URL HTTPS será configurada separadamente antes da primeira autorização local.

### Segurança

Nunca envie o arquivo `.env`, a pasta `~/.garimpo-pro/whatsapp-session` ou o volume do PostgreSQL para terceiros. Não publique o painel local diretamente na internet sem autenticação e proteção adequadas.

## Vendas e comissões de afiliado (sincronização automática)

- **Shopee (automático):** o serviço `src/services/shopee-affiliate-sync.js` busca as conversões dos últimos ~90 dias via `conversionReport` da Affiliate Open API (mesmo endpoint GraphQL e assinatura SHA256 do coletor, credenciais `SHOPEE_APP_ID`/`SHOPEE_APP_SECRET`), com paginação por `scrollId`, e grava/atualiza em `affiliate_events` (`platform='shopee'`, idempotente por conversão, sem apagar lançamentos manuais). Roda junto de cada varredura agendada e na hora pelo botão **Sincronizar** em Vendas e comissões ou `POST /api/affiliate/sync/shopee`. Comissão é a estimada (`estimatedTotalCommission`) até a validação da Shopee; status `approved` só para conversões concluídas/validadas. O valor bruto da venda vem de `orders.items` (`actualAmount`, fallback `itemPrice × qty`); como o schema varia por conta, o sync tenta variantes de query degradando subcampo a subcampo e loga qual foi aceita (`queryVariant` na resposta). Se a conta só expuser a query mínima, o bruto fica desconhecido e a UI mostra “—” em vez de R$ 0,00.
  - **Atenção à duplicidade:** se você também lançar manualmente o total mensal da Shopee (`manual:AAAA-MM`), os dois somam nos KPIs. Com a sincronização ativa, use o lançamento manual só para meses fora da janela de ~90 dias — ou zere o lançamento manual do mês sincronizado.
- **Mercado Livre (leitura do painel logado):** não há API pública oficial de relatório de afiliado do ML. O serviço `src/services/ml-affiliate-sync.js` lê a Central de Afiliados com o cookie da sua sessão logada (variável `MELI_AFFILIATE_COOKIE`, nunca no código nem em log) e grava em `affiliate_events` (`platform='mercado_livre'`, idempotente por venda, sem tocar lançamentos `manual:%`). Roda junto da varredura agendada (se o cookie estiver configurado), pelo botão **Sincronizar** (resultado separado do da Shopee) ou `POST /api/affiliate/sync/mercadolivre`. Endpoint real do painel confirmado no DevTools em 2026-12-22: `GET /affiliate-program/api/dashboard/ganancias?metric_tab=general&type=GENERAL&filter_time_range=<inicio>--<fim>` (na mesma base: `general`, `categories-products`, `orders-cancelled`). O serviço usa `ganancias` como principal, um pedido por mês (mês atual + 2 anteriores ≈ 90 dias, datas em -03:00): se o retorno trouxer lista de vendas, grava por venda; se trouxer só o agregado do período, grava um evento agregado idempotente por mês (`ml:ganancias:AAAA-MM`, atualiza sem duplicar). Candidatos antigos e `MELI_AFFILIATE_REPORT_URL` seguem como fallback. **Validar na primeira execução:** conferir no log as chaves do topo do retorno de `ganancias` e se a comissão bate com a tela de Métricas; com o sync ativo, não lance manual do ML do mesmo mês (dobra). Sessão expirada retorna erro legível pedindo cookie novo.
  - **Como pegar o cookie:** logado no Mercado Livre no navegador, abra `mercadolivre.com.br/afiliados`, DevTools (F12) → Application → Storage → Cookies → `https://www.mercadolivre.com.br`. Copie os pares `nome=valor` dos cookies da sessão (incluindo `_csrf` e os de sessão/autenticação, ex. `ssid`, `_d2id`, `orguserid` quando presentes) e monte uma linha só: `nome1=valor1; nome2=valor2; ...`. Cole em `MELI_AFFILIATE_COOKIE` nas Environment Variables do Render (ou no `.env` local). Alternativa: exportar os cookies em JSON com uma extensão e colar o JSON inteiro — o serviço aceita os dois formatos.
  - **Risco:** o cookie dá acesso à sua conta logada — trate como senha, nunca compartilhe nem versione. É uso não oficial: pode quebrar quando o ML mudar o painel, a sessão expira periodicamente (renove o cookie), e pode gerar atrito com os termos do programa. Com o sync ativo, não lance manualmente o mesmo mês do ML (somaria em dobro); manual só para meses fora do alcance do painel.
