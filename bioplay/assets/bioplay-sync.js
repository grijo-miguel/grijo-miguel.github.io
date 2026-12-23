/* BioPlay — login + sincronização de progresso (local-first) com Supabase.
 *
 * Como funciona:
 * - Sem login: tudo continua salvo no localStorage, como sempre foi.
 * - Com login (feito uma vez no hub): a sessão fica no localStorage da mesma
 *   origem (grijo-miguel.github.io), então vale para o hub e os 8 projetos.
 *   Cada projeto registra suas chaves de localStorage; o módulo observa
 *   mudanças, envia para a tabela `progresso` e, ao abrir em outro aparelho,
 *   baixa e aplica a versão mais recente (mescla por updated_at).
 *
 * Segurança: aqui só vai a publishable key (pública por desenho). Quem protege
 * os dados é o Row Level Security no banco (cada usuário só acessa o seu).
 * Nenhuma chave secreta deve entrar neste arquivo.
 *
 * Uso em cada página:
 *   <script src="assets/bioplay-sync.js"></script>            (hub)
 *   <script src="../assets/bioplay-sync.js"></script>         (projetos)
 *   <script>BioPlaySync.register('zooplay', ['zooplay_progress']);</script>
 * No hub, um elemento <div id="bioplay-login"></div> recebe a caixa de login.
 */
(function () {
  'use strict';

  var SUPABASE_URL = 'https://gezrsywmwqeyzczoflyz.supabase.co';
  var SUPABASE_KEY = 'sb_publishable_GGaIqu2yNW-d43JGWavheQ_Aq4VQIiL'; // publishable (pública)

  var SESSION_KEY = 'bioplay_supabase_session';
  var META_KEY = 'bioplay_sync_meta_v1';
  var RECOVERY_KEY = 'bioplay_recovery_pending';
  var PKCE_KEY = 'bioplay_pkce_verifier';
  var HUB_URL = 'https://grijo-miguel.github.io/bioplay/';
  // Login com Google: código pronto, mas botão oculto enquanto o provedor
  // Google não estiver ativado no Supabase (Authentication > Providers).
  // Para religar, basta trocar para true.
  var GOOGLE_LOGIN_ENABLED = false;
  // Link mágico: código pronto, mas botão oculto por decisão do Miguel
  // (login fica só e-mail + senha do BioPlay por enquanto; o envio de
  // e-mails do plano gratuito é limitado). Para religar, trocar para true.
  var MAGIC_LINK_ENABLED = false;
  var MAX_DADOS_BYTES = 262144; // mesmo teto de 256 KB da tabela `progresso`
  // Chaves de progresso conhecidas (hub + 8 projetos): usadas para apagar o
  // aparelho no logout/troca de conta mesmo a partir do hub.
  var KNOWN_PROGRESS_KEYS = [
    'bioplay_custom_links_v1', 'bioplay_theme_v1', 'bioplay_musica',
    'ifrj_bio_grade_v2', 'ecoeras_progress_v1', 'imunoplay_progress_v1',
    'anatofisiologia_progress_v1', 'bioquimica_progress_v1',
    'embriologia_progress_v1', 'embriologia_previda_v1', 'amerdolado_progress_v1',
    'zooplay_progress', 'zooplay_theme', 'bioplay_desempenho_v1'
  ];
  var registry = {}; // projeto -> { keys: [...], strip: fn|null, isEmpty: fn|null }
  var hashes = {};   // projeto -> hash do conteúdo local conhecido
  var pushTimers = {};
  var listeners = [];
  // Controle de sincronização: só sobe o que mudou de verdade (dirty), e
  // nenhum push acontece antes do primeiro pull da sessão — um aparelho
  // novo/vazio nunca pode apagar o progresso que já está na nuvem.
  var dirty = {};          // projeto -> há mudança local ainda não enviada
  var dirtySince = {};     // projeto -> quando a mudança local começou
  var pulled = {};         // projeto -> pull inicial já concluído nesta sessão
  var registerEmpty = {};  // projeto -> estava vazio quando a página abriu
  var wroteBeforePull = {}; // projeto -> escreveu local antes do 1º pull
  var nextRetryAt = {};    // projeto -> backoff após push que falhou
  var pushFailures = {};
  var applying = false;    // aplicando dados da nuvem (não é mudança do usuário)
  var pullInFlight = null;
  var lastPullAt = 0;
  // Status visível da sincronização: nunca falhar em silêncio. A pílula de
  // status (projetos) e a caixa de login (hub) leem daqui.
  var syncStatus = { state: 'idle', at: 0, error: '' }; // idle|syncing|ok|error|offline-login
  var statusListeners = [];
  function setSyncStatus(state, error) {
    syncStatus = { state: state, at: Date.now(), error: error || '' };
    statusListeners.forEach(function (fn) { try { fn(syncStatus); } catch (e) {} });
  }
  function horaStatus(ts) {
    try {
      return new Date(ts).toLocaleTimeString('pt-BR', { hour: '2-digit', minute: '2-digit' });
    } catch (e) { return ''; }
  }

  /* ---------- utilidades ---------- */
  function nowIso() { return new Date().toISOString(); }
  function readJson(key, fallback) {
    try { var v = JSON.parse(localStorage.getItem(key)); return v == null ? fallback : v; }
    catch (e) { return fallback; }
  }
  function writeJson(key, value) {
    try { localStorage.setItem(key, JSON.stringify(value)); } catch (e) { /* cota cheia: segue local */ }
  }
  function meta() { var m = readJson(META_KEY, {}); return (m && typeof m === 'object' && !Array.isArray(m)) ? m : {}; }
  // Meta por projeto: { ts: updated_at da última sincronização, hash: hash do
  // conteúdo sincronizado }. Formato antigo (só a string do ts) é migrado.
  function metaEntry(projeto) {
    var v = meta()[projeto];
    if (typeof v === 'string') return { ts: v, hash: null };
    if (v && typeof v === 'object') return { ts: v.ts || '', hash: v.hash || null };
    return { ts: '', hash: null };
  }
  function setMetaEntry(projeto, ts, hash) {
    var m = meta(); m[projeto] = { ts: ts || '', hash: hash || null }; writeJson(META_KEY, m);
  }
  function metaOwner() { return meta().__owner || null; }
  function setMetaOwner(id) { if (!id) return; var m = meta(); m.__owner = id; writeJson(META_KEY, m); }
  function allProgressKeys() {
    var keys = KNOWN_PROGRESS_KEYS.slice();
    Object.keys(registry).forEach(function (projeto) {
      registry[projeto].keys.forEach(function (k) { if (keys.indexOf(k) === -1) keys.push(k); });
    });
    return keys;
  }
  function localProgressExists() {
    return allProgressKeys().some(function (k) {
      try { return localStorage.getItem(k) !== null; } catch (e) { return false; }
    });
  }
  function eraseLocalProgress() {
    applying = true;
    try {
      allProgressKeys().forEach(function (k) { try { localStorage.removeItem(k); } catch (e) {} });
      try { localStorage.removeItem(META_KEY); } catch (e) {}
    } finally { applying = false; }
    Object.keys(registry).forEach(function (projeto) {
      hashes[projeto] = hashStr(JSON.stringify(snapshot(projeto)));
      dirty[projeto] = false;
      registerEmpty[projeto] = true;
    });
  }
  // Troca de conta: progresso de outra conta neste aparelho nunca é mesclado
  // em silêncio. Sem dono conhecido (uso anônimo), o progresso local é da
  // pessoa que está entrando e pode subir normalmente.
  function prepareForUser(user) {
    if (!user || !user.id) return true;
    var previous = metaOwner() || (session() && session().user && session().user.id) || null;
    if (previous && previous !== user.id && localProgressExists()) {
      var ok = window.confirm(
        'Este aparelho tem progresso salvo de outra conta. Para não misturar as contas, ' +
        'esse progresso será apagado DESTE aparelho antes de entrar na nova conta ' +
        '(o que já foi sincronizado continua na conta anterior). Continuar?');
      if (!ok) return false;
      eraseLocalProgress();
    }
    setMetaOwner(user.id);
    return true;
  }
  function adoptSession(newSession) {
    if (!newSession) return false;
    if (newSession.user && !prepareForUser(newSession.user)) return false;
    saveSession(newSession);
    if (newSession.user) setMetaOwner(newSession.user.id);
    return true;
  }
  function maskEmail(email) {
    if (!email || email.indexOf('@') === -1) return 'Conta conectada';
    var parts = email.split('@');
    return parts[0].slice(0, 1) + '•••@' + parts.slice(1).join('@');
  }
  function hashStr(s) {
    var h = 5381; for (var i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0;
    return String(h) + ':' + s.length;
  }
  function emit() { listeners.forEach(function (fn) { try { fn(api.user()); } catch (e) {} }); }

  /* ---------- sessão ---------- */
  function session() { return readJson(SESSION_KEY, null); }
  function saveSession(s) {
    if (s) writeJson(SESSION_KEY, s); else { try { localStorage.removeItem(SESSION_KEY); } catch (e) {} }
    emit();
  }
  function sessionFromTokenResponse(data) {
    if (!data || !data.access_token) return null;
    return {
      access_token: data.access_token,
      refresh_token: data.refresh_token || null,
      expires_at: Date.now() + ((data.expires_in || 3600) * 1000),
      user: data.user ? { id: data.user.id, email: data.user.email || null } : null
    };
  }
  function fetchUserWithToken(accessToken) {
    return fetch(SUPABASE_URL + '/auth/v1/user', {
      headers: { 'apikey': SUPABASE_KEY, 'Authorization': 'Bearer ' + accessToken }
    }).then(function (res) {
      if (!res.ok) throw new Error('sessão inválida');
      return res.json();
    }).then(function (user) { return { id: user.id, email: user.email || null }; });
  }
  function finishUrlSession(newSession, type) {
    if (!newSession || !newSession.access_token) return;
    fetchUserWithToken(newSession.access_token).then(function (user) {
      newSession.user = user;
      if (!adoptSession(newSession)) return;
      if (type === 'recovery') {
        try { sessionStorage.setItem(RECOVERY_KEY, '1'); } catch (e) {}
        emit(); // reabre a caixa de login já no modo "nova senha"
      }
      pullAll(true);
    }).catch(function () { /* token inválido/expirado: não salva sessão */ });
  }
  // Retorno de link de e-mail (fragmento) ou do Google via PKCE (?code=).
  // Sessão por fragmento só é aceita com `type` esperado; link montado por
  // outra pessoa (sem type ou com type estranho) é ignorado e limpo da URL.
  function captureUrlSession() {
    // Só o hub recebe retorno de autenticação; projetos não aceitam sessão por link.
    if (!/\/bioplay\/(index\.html)?$/.test(location.pathname)) return;
    var query = new URLSearchParams(location.search);
    var code = query.get('code');
    if (code) {
      var verifier = null;
      try { verifier = sessionStorage.getItem(PKCE_KEY); sessionStorage.removeItem(PKCE_KEY); } catch (e) {}
      history.replaceState(null, '', location.pathname);
      if (!verifier) return; // código sem o verificador deste navegador: ignora
      authFetch('/auth/v1/token?grant_type=pkce', {
        method: 'POST', body: JSON.stringify({ auth_code: code, code_verifier: verifier })
      }).then(function (data) { finishUrlSession(sessionFromTokenResponse(data), 'oauth'); })
        .catch(function () { /* código expirado: segue sem login */ });
      return;
    }
    if (!location.hash || location.hash.indexOf('access_token=') === -1) return;
    var params = new URLSearchParams(location.hash.slice(1));
    var type = params.get('type');
    var expected = ['magiclink', 'signup', 'recovery', 'invite'];
    history.replaceState(null, '', location.pathname + location.search);
    if (expected.indexOf(type) === -1) return;
    finishUrlSession(sessionFromTokenResponse({
      access_token: params.get('access_token'),
      refresh_token: params.get('refresh_token'),
      expires_in: Number(params.get('expires_in') || 3600)
    }), type);
  }
  function authHeaders(extra) {
    var s = session();
    var h = { 'apikey': SUPABASE_KEY, 'Content-Type': 'application/json' };
    if (s && s.access_token) h['Authorization'] = 'Bearer ' + s.access_token;
    if (extra) Object.keys(extra).forEach(function (k) { h[k] = extra[k]; });
    return h;
  }
  function authFetch(path, options) {
    options = options || {};
    // options.keepalive é repassado ao fetch (push ao esconder a aba).
    options.headers = authHeaders(options.headers);
    return fetch(SUPABASE_URL + path, options).then(function (res) {
      return res.text().then(function (text) {
        var data = null; try { data = text ? JSON.parse(text) : null; } catch (e) {}
        if (!res.ok) {
          var msg = (data && (data.msg || data.message || data.error_description || data.error)) || ('Erro ' + res.status);
          var err = new Error(msg); err.status = res.status;
          // Código do PostgREST/Postgres (ex.: 42501, 23514) ajuda a
          // diagnosticar sem expor dados: details/hint ficam de fora,
          // pois podem conter valores da linha.
          if (data && data.code) err.code = String(data.code);
          err.path = String(path || '').split('?')[0];
          throw err;
        }
        return data;
      });
    });
  }
  function fetchUser() {
    return authFetch('/auth/v1/user').then(function (user) {
      var s = session(); if (!s) return null;
      s.user = { id: user.id, email: user.email || null };
      if (!prepareForUser(s.user)) { saveSession(null); return null; }
      saveSession(s);
      return s.user;
    }).catch(function () { return null; });
  }
  function refreshSession() {
    var s = session();
    if (!s || !s.refresh_token) { saveSession(null); return Promise.resolve(null); }
    return authFetch('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST', body: JSON.stringify({ refresh_token: s.refresh_token })
    }).then(function (data) {
      var ns = sessionFromTokenResponse(data);
      if (ns && !ns.user && s.user) ns.user = s.user;
      saveSession(ns);
      return ns;
    }).catch(function () { saveSession(null); return null; });
  }
  function ensureFreshSession() {
    var s = session();
    if (!s) return Promise.resolve(null);
    if (s.expires_at && Date.now() < s.expires_at - 60000) {
      return s.user ? Promise.resolve(s) : fetchUser().then(function () { return session(); });
    }
    return refreshSession();
  }
  // Chamada autenticada com uma segunda chance: se o servidor responder 401
  // (token expirado/revogado antes da hora), renova a sessão e tenta de
  // novo. Se nem assim, o erro sobe para aparecer no status — nunca some.
  function authedFetch(path, options) {
    return ensureFreshSession().then(function (s) {
      if (!s || !s.user) {
        var e = new Error('sem login'); e.status = 401; e.noLogin = true; throw e;
      }
      return authFetch(path, options).catch(function (err) {
        if (!err || err.status !== 401) throw err;
        return refreshSession().then(function (ns) {
          if (!ns || !ns.user) {
            var e2 = new Error('sessão expirada'); e2.status = 401; throw e2;
          }
          return authFetch(path, options);
        });
      });
    });
  }
  function resumoErro(msg) {
    // Mensagem curta e segura para a pílula: sem e-mails, tokens ou UUIDs.
    var m = String(msg || '')
      .replace(/[\w.+-]+@[\w-]+\.[\w.]+/g, '[e-mail]')
      .replace(/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi, '[id]')
      .replace(/\s+/g, ' ').trim();
    return m.length > 90 ? m.slice(0, 87) + '…' : m;
  }
  function registrarErroSync(err, texto) {
    // Último erro detalhado para depuração (sem token nem dados do aluno).
    try {
      localStorage.setItem('bioplay_sync_last_error', JSON.stringify({
        at: new Date().toISOString(),
        status: (err && err.status) || null,
        code: (err && err.code) || null,
        message: resumoErro(err && err.message),
        path: (err && err.path) || null,
        texto: texto
      }));
    } catch (e) {}
  }
  function erroSyncTexto(err) {
    var texto;
    var msg = String((err && err.message) || '');
    var status = err && err.status;
    if (err && err.noLogin) texto = 'entre na conta para sincronizar';
    else if ((typeof navigator !== 'undefined' && navigator.onLine === false) ||
             /failed to fetch|network|load failed/i.test(msg)) texto = 'sem internet agora — tenta de novo quando voltar';
    else if (status === 401) texto = 'erro 401 — sessão expirada, entre de novo no BioPlay';
    else if (status === 403 && /permission denied|row-level security|42501/i.test(msg + ' ' + ((err && err.code) || '')))
      texto = 'erro 403 — permissão no banco (rodar o SQL atualizado no Supabase)';
    else if (status === 403) texto = 'erro 403 — acesso negado: ' + resumoErro(msg);
    else if (status === 400 && /progresso_projeto_valido/i.test(msg))
      texto = 'erro 400 — projeto não permitido no banco (rodar o SQL atualizado)';
    else if (status === 400 && /progresso_dados_tamanho/i.test(msg))
      texto = 'erro 400 — progresso grande demais para sincronizar';
    else if (status === 400) texto = 'erro 400 — pedido recusado: ' + resumoErro(msg);
    else if (status === 404) texto = 'erro 404 — tabela de progresso não encontrada (rodar o SQL no Supabase)';
    else if (status === 409) texto = 'erro 409 — conflito ao salvar, tocar para tentar de novo';
    else if (status === 413) texto = 'erro 413 — progresso grande demais para sincronizar';
    else if (status === 429) texto = 'erro 429 — muitas tentativas, espera um pouco';
    else if (status >= 500) texto = 'erro ' + status + ' — servidor do Supabase instável, tenta de novo';
    else if (status) texto = 'erro ' + status + ' ao sincronizar: ' + resumoErro(msg);
    else texto = 'erro ao sincronizar: ' + resumoErro(msg);
    registrarErroSync(err, texto);
    return texto;
  }

  /* ---------- progresso local <-> nuvem ---------- */
  function snapshot(projeto) {
    var entry = registry[projeto]; if (!entry) return null;
    var keys = {};
    entry.keys.forEach(function (k) {
      var v = null;
      try { v = localStorage.getItem(k); } catch (e) {}
      keys[k] = v;
    });
    var dados = { v: 1, keys: keys };
    if (entry.strip) dados = entry.strip(dados) || dados;
    return dados;
  }
  // Hash comparável entre aparelho e nuvem: mesma ordem de chaves do
  // snapshot local, independente da ordem que o JSON voltou do servidor.
  function canonicalHash(projeto, dados) {
    var entry = registry[projeto];
    if (!entry || !dados || !dados.keys) return '';
    var keys = {};
    entry.keys.forEach(function (k) { keys[k] = (k in dados.keys) ? dados.keys[k] : null; });
    return hashStr(JSON.stringify({ v: 1, keys: keys }));
  }
  function snapshotHasData(projeto) {
    var dados = snapshot(projeto);
    return dados && Object.keys(dados.keys).some(function (k) { return dados.keys[k] !== null; });
  }
  // "Vazio" = sem progresso de verdade. Cada projeto pode ensinar o seu
  // critério (options.isEmpty no register); sem isso, vazio é tudo null/''.
  function snapshotEmpty(projeto, dados) {
    var entry = registry[projeto];
    if (!dados || !dados.keys) return true;
    if (entry && entry.isEmpty) {
      try { return !!entry.isEmpty(dados); } catch (e) { /* cai no critério geral */ }
    }
    return Object.keys(dados.keys).every(function (k) {
      var v = dados.keys[k];
      return v === null || v === '' || v === '[]' || v === '{}' || v === 'null';
    });
  }
  function markDirty(projeto) {
    if (applying) return;
    if (!dirty[projeto]) dirtySince[projeto] = Date.now();
    dirty[projeto] = true;
    if (!pulled[projeto]) wroteBeforePull[projeto] = true;
    schedulePush(projeto);
  }
  function applyRemote(projeto, dados) {
    var entry = registry[projeto];
    if (!entry || !dados || typeof dados !== 'object' || Array.isArray(dados)) return false;
    if (dados.v !== 1 || !dados.keys || typeof dados.keys !== 'object' || Array.isArray(dados.keys)) return false;
    try { if (JSON.stringify(dados).length > MAX_DADOS_BYTES) return false; } catch (e) { return false; }
    var changed = false;
    applying = true;
    try {
      entry.keys.forEach(function (k) {
        if (!(k in dados.keys)) return;
        var v = dados.keys[k];
        if (v !== null && typeof v !== 'string') return; // só aceita o formato esperado
        if (v !== null && v.length > MAX_DADOS_BYTES) return; // trava de tamanho
        var atual = null; try { atual = localStorage.getItem(k); } catch (e) {}
        if (atual !== v) {
          changed = true;
          try {
            if (v === null) localStorage.removeItem(k); else localStorage.setItem(k, v);
          } catch (e) {}
        }
      });
    } finally { applying = false; }
    hashes[projeto] = hashStr(JSON.stringify(snapshot(projeto)));
    dirty[projeto] = false;
    return changed;
  }
  function reloadForRemote(projeto, remote) {
    // Recarrega para a página reler o progresso baixado, com trava contra
    // loop (se o navegador não conseguir gravar o localStorage).
    var guard = 'bioplay_sync_reload_' + projeto;
    var stamp = remote.updated_at + ':' + hashStr(JSON.stringify(remote.dados));
    try {
      var prev = sessionStorage.getItem(guard) || '';
      var parts = prev.split('|');
      var count = parts[0] === stamp ? (parseInt(parts[1], 10) || 0) : 0;
      if (count >= 2) return;
      sessionStorage.setItem(guard, stamp + '|' + (count + 1));
    } catch (e) {}
    location.reload();
  }
  function doPush(projeto, opts, s) {
    var dados = snapshot(projeto);
    // Aparelho que nunca sincronizou e está vazio não sobe nada: é assim que
    // um celular novo apagava a grade montada no computador.
    if (snapshotEmpty(projeto, dados) && !metaEntry(projeto).hash) {
      dirty[projeto] = false;
      return Promise.resolve(false);
    }
    try {
      if (JSON.stringify(dados).length > MAX_DADOS_BYTES) {
        setSyncStatus('error', 'progresso grande demais para sincronizar (limite de 256 KB)');
        return Promise.resolve(false);
      }
    } catch (e) { return Promise.resolve(false); }
    var pushedHash = hashStr(JSON.stringify(dados));
    setSyncStatus('syncing');
    return authedFetch('/rest/v1/progresso?on_conflict=user_id,projeto', {
      method: 'POST',
      keepalive: !!(opts && opts.keepalive),
      headers: { 'Prefer': 'resolution=merge-duplicates,return=representation' },
      body: JSON.stringify({
        user_id: s.user.id, projeto: projeto, dados: dados,
        updated_at: metaEntry(projeto).ts || nowIso()
      })
    }).then(function (rows) {
      // O servidor carimba updated_at (trigger); guardamos o dele, não o relógio local.
      var row = Array.isArray(rows) ? rows[0] : rows;
      setMetaEntry(projeto, (row && row.updated_at) || nowIso(), pushedHash);
      setMetaOwner(s.user.id);
      pushFailures[projeto] = 0;
      nextRetryAt[projeto] = 0;
      if (hashStr(JSON.stringify(snapshot(projeto))) === pushedHash) dirty[projeto] = false;
      else schedulePush(projeto); // mudou durante o envio: manda de novo
      if (!dirty[projeto]) setSyncStatus('ok');
      return true;
    }).catch(function (err) {
      setSyncStatus('error', erroSyncTexto(err));
      // Falhou (offline etc.): continua dirty e tenta de novo com backoff,
      // no próximo ciclo de observação ou quando a conexão voltar.
      pushFailures[projeto] = (pushFailures[projeto] || 0) + 1;
      nextRetryAt[projeto] = Date.now() +
        Math.min(60000, 5000 * Math.pow(2, pushFailures[projeto] - 1));
      return false;
    });
  }
  function push(projeto, opts) {
    // Só sobe mudança de verdade. Esconder a aba sem ter mexido em nada
    // não envia snapshot vazio por cima do progresso da nuvem.
    if (!dirty[projeto]) return Promise.resolve(false);
    return ensureFreshSession().then(function (s) {
      if (!s || !s.user) { setSyncStatus('error', 'entre na conta para sincronizar'); return false; }
      if (metaOwner() && metaOwner() !== s.user.id) {
        setSyncStatus('error', 'conta diferente neste aparelho — saia e entre de novo');
        return false; // nunca sobe p/ conta errada
      }
      if (!pulled[projeto]) {
        // Antes do primeiro envio desta sessão, baixa e mescla: se a nuvem
        // tiver progresso mais novo, ele vence e nada é sobrescrito.
        return pullAll(true).then(function () {
          if (!dirty[projeto] || !pulled[projeto]) return false;
          return doPush(projeto, opts, s);
        });
      }
      return doPush(projeto, opts, s);
    });
  }
  function schedulePush(projeto) {
    clearTimeout(pushTimers[projeto]);
    pushTimers[projeto] = setTimeout(function () { push(projeto); }, 1500);
  }
  function mergeRemote(projeto, remote) {
    var entry = metaEntry(projeto);
    var localDados = snapshot(projeto);
    var localHash = hashStr(JSON.stringify(localDados));
    var localEmpty = snapshotEmpty(projeto, localDados);
    var localChanged = !!dirty[projeto] ||
      (entry.hash ? entry.hash !== localHash
                  : (!localEmpty && snapshotHasData(projeto)));
    if (!remote) {
      if (!localEmpty && snapshotHasData(projeto)) { dirty[projeto] = true; schedulePush(projeto); }
      else dirty[projeto] = false;
      return;
    }
    var remoteEmpty = snapshotEmpty(projeto, remote.dados);
    // Nuvem vazia e aparelho com progresso: restaura a nuvem a partir
    // daqui, nunca o contrário (recupera até apagamento acidental antigo).
    if (remoteEmpty && !localEmpty) {
      dirty[projeto] = true; schedulePush(projeto); return;
    }
    // Aparelho vazio e nuvem com progresso: a nuvem sempre vence.
    if (localEmpty && !remoteEmpty) {
      var changedEmpty = applyRemote(projeto, remote.dados);
      setMetaEntry(projeto, remote.updated_at, hashes[projeto]);
      if (changedEmpty) reloadForRemote(projeto, remote);
      return;
    }
    if (!entry.hash) {
      // Nunca sincronizou neste aparelho. Progresso local com conteúdo que
      // já existia ao abrir a página (ex.: montou sem login e depois
      // entrou) sobe para a conta; escrita automática de estado inicial
      // antes do pull, não — nesse caso a nuvem vence.
      var escreveuInicial = wroteBeforePull[projeto] && registerEmpty[projeto];
      if (localChanged && !localEmpty && !escreveuInicial) {
        dirty[projeto] = true; schedulePush(projeto);
      } else {
        var changedNew = applyRemote(projeto, remote.dados);
        setMetaEntry(projeto, remote.updated_at, hashes[projeto]);
        if (changedNew) reloadForRemote(projeto, remote);
      }
      return;
    }
    var remoteHash = canonicalHash(projeto, remote.dados);
    if (remoteHash && remoteHash === localHash) {
      // Conteúdo idêntico dos dois lados: só atualiza o carimbo.
      setMetaEntry(projeto, remote.updated_at, localHash);
      dirty[projeto] = false;
      return;
    }
    if (!localChanged) {
      // Nuvem com conteúdo diferente do aparelho: baixa mesmo se o
      // updated_at parecer igual (carimbo antigo não pode esconder mudança).
      var changedSync = applyRemote(projeto, remote.dados);
      setMetaEntry(projeto, remote.updated_at, hashes[projeto]);
      if (changedSync) reloadForRemote(projeto, remote);
      dirty[projeto] = false;
      return;
    }
    if (remote.updated_at === entry.ts && (!entry.hash || remoteHash === entry.hash)) {
      // Só este aparelho mudou desde a última sincronização.
      dirty[projeto] = true; schedulePush(projeto); return;
    }
    // Os dois lados mudaram: vence quem mudou por último.
    var localTs = dirtySince[projeto] || Date.parse(entry.ts) || 0;
    if ((Date.parse(remote.updated_at) || 0) > localTs) {
      var changedBoth = applyRemote(projeto, remote.dados);
      setMetaEntry(projeto, remote.updated_at, hashes[projeto]);
      if (changedBoth) reloadForRemote(projeto, remote);
    } else {
      dirty[projeto] = true; schedulePush(projeto);
    }
  }
  function pullAll(force) {
    if (pullInFlight) return pullInFlight;
    if (!force && Date.now() - lastPullAt < 10000) return Promise.resolve(true);
    if (!session()) { if (syncStatus.state !== 'error') setSyncStatus('idle'); return Promise.resolve(false); }
    setSyncStatus('syncing');
    pullInFlight = authedFetch('/rest/v1/progresso?select=projeto,dados,updated_at')
      .then(function (rows) {
        var s = session();
        if (s && s.user && !prepareForUser(s.user)) {
          setSyncStatus('error', 'conta diferente neste aparelho — saia e entre de novo');
          return false;
        }
        lastPullAt = Date.now();
        var byProjeto = {};
        (rows || []).forEach(function (r) { byProjeto[r.projeto] = r; });
        Object.keys(registry).forEach(function (projeto) {
          pulled[projeto] = true;
          mergeRemote(projeto, byProjeto[projeto]);
        });
        var pendente = Object.keys(dirty).some(function (p) { return dirty[p]; });
        if (!pendente) setSyncStatus('ok');
        return true;
      }).catch(function (err) {
        // Nunca em silêncio: o status mostra o erro e o botão tenta de novo.
        setSyncStatus('error', erroSyncTexto(err));
        return false;
      }).then(function (ok) { pullInFlight = null; return ok; },
              function () { pullInFlight = null; return false; });
    return pullInFlight;
  }
  // Força o ciclo completo: baixa/mescla, sobe o que estiver pendente e
  // baixa de novo (a mescla recarrega a página se vier progresso novo).
  function syncNowAll() {
    if (!session()) { setSyncStatus('error', 'entre na conta para sincronizar'); return Promise.resolve(false); }
    setSyncStatus('syncing');
    return pullAll(true).then(function () {
      var pendentes = Object.keys(registry).filter(function (p) { return dirty[p]; });
      return pendentes.reduce(function (chain, p) {
        return chain.then(function () {
          clearTimeout(pushTimers[p]);
          return push(p);
        });
      }, Promise.resolve());
    }).then(function () { return pullAll(true); })
      .then(function (ok) {
        var pendente = Object.keys(dirty).some(function (p) { return dirty[p]; });
        if (ok && !pendente) setSyncStatus('ok');
        return ok && !pendente;
      });
  }
  function noteLocalWrite(key) {
    if (applying) return;
    Object.keys(registry).forEach(function (projeto) {
      if (registry[projeto].keys.indexOf(key) === -1) return;
      hashes[projeto] = hashStr(JSON.stringify(snapshot(projeto)));
      markDirty(projeto);
    });
  }
  function patchStorage() {
    // Detecta a escrita na hora (push em ~1,5s em vez de esperar o ciclo de
    // observação). Se o navegador não aceitar, o ciclo abaixo cobre.
    try {
      var origSet = localStorage.setItem.bind(localStorage);
      var origRemove = localStorage.removeItem.bind(localStorage);
      var patchedSet = function (k, v) { origSet(k, v); noteLocalWrite(k); };
      var patchedRemove = function (k) { origRemove(k); noteLocalWrite(k); };
      localStorage.setItem = patchedSet;
      localStorage.removeItem = patchedRemove;
    } catch (e) { /* segue só com o ciclo de observação */ }
  }
  function flushDirty() {
    Object.keys(registry).forEach(function (p) {
      if (dirty[p]) push(p, { keepalive: true });
    });
  }
  function watchLocalChanges() {
    setInterval(function () {
      Object.keys(registry).forEach(function (projeto) {
        var h = hashStr(JSON.stringify(snapshot(projeto)));
        if (hashes[projeto] === undefined) { hashes[projeto] = h; return; }
        if (h !== hashes[projeto]) {
          hashes[projeto] = h;
          markDirty(projeto);
        } else if (dirty[projeto] && Date.now() >= (nextRetryAt[projeto] || 0)) {
          schedulePush(projeto); // retry de push que falhou
        }
      });
    }, 3000);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') flushDirty();
      else pullAll(); // voltou para a aba: busca o que mudou em outro aparelho
    });
    if (window.addEventListener) {
      window.addEventListener('pagehide', flushDirty);
      window.addEventListener('online', function () {
        Object.keys(nextRetryAt).forEach(function (p) { nextRetryAt[p] = 0; });
        pullAll(true);
      });
      window.addEventListener('focus', function () { pullAll(); });
      window.addEventListener('pageshow', function () { pullAll(); });
    }
  }

  /* ---------- caixa de login (hub) ---------- */
  function el(tag, text, style) {
    var n = document.createElement(tag);
    if (text) n.textContent = text;
    if (style) n.setAttribute('style', style);
    return n;
  }
  var btnStyle = 'min-height:48px;width:100%;padding:12px 16px;border-radius:12px;border:1px solid #14532d;' +
    'background:#14532d;color:#f0fdf4;font:700 15px system-ui,sans-serif;cursor:pointer';
  var btnAlt = 'min-height:48px;flex:1 1 150px;padding:12px 14px;border-radius:12px;border:1px solid rgba(20,83,45,.45);' +
    'background:transparent;color:inherit;font:600 14px system-ui,sans-serif;cursor:pointer';
  var btnGhost = 'min-height:44px;padding:8px 10px;border:none;background:transparent;color:inherit;' +
    'font:600 13px system-ui,sans-serif;cursor:pointer;text-decoration:underline;text-underline-offset:3px';
  var inputStyle = 'min-height:48px;padding:12px 14px;border-radius:12px;border:1px solid rgba(120,120,120,.5);' +
    'font:400 16px system-ui,sans-serif;min-width:0;width:100%;box-sizing:border-box;background:transparent;color:inherit';
  var labelStyle = 'display:flex;flex-direction:column;gap:6px;width:100%;min-width:0;' +
    'font:600 13px system-ui,sans-serif;text-align:left';
  var cardStyle = 'display:flex;flex-direction:column;gap:12px;width:100%;max-width:440px;margin:0 auto;' +
    'padding:20px;border-radius:18px;border:1px solid rgba(20,83,45,.25);' +
    'background:rgba(46,147,60,.07);box-shadow:0 8px 24px rgba(20,83,45,.10);box-sizing:border-box;text-align:left';
  var rowStyle = 'display:flex;flex-wrap:wrap;gap:10px;width:100%';
  var linkRowStyle = 'display:flex;flex-wrap:wrap;gap:4px 12px;justify-content:space-between;width:100%';

  function mountLogin(container) {
    if (!container) return;
    function field(labelText, input) {
      var lab = el('label', null, labelStyle);
      lab.appendChild(el('span', labelText));
      lab.appendChild(input);
      return lab;
    }
    function render() {
      container.innerHTML = '';
      var user = api.user();
      var recovery = false;
      try { recovery = sessionStorage.getItem(RECOVERY_KEY) === '1'; } catch (e) {}
      var box = el('form', null, cardStyle);
      var status = el('span', '', 'font:500 13px system-ui,sans-serif;width:100%;text-align:center;min-height:0');
      status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
      function busy(msg) { status.textContent = msg; }
      function fail(err) { status.textContent = '⚠️ ' + traduzErro(err); }

      if (user && recovery) {
        var newPass = el('input', null, inputStyle);
        newPass.type = 'password'; newPass.autocomplete = 'new-password';
        newPass.placeholder = 'Nova senha do BioPlay';
        var bSave = el('button', 'Salvar nova senha', btnStyle); bSave.type = 'submit';
        box.addEventListener('submit', function (ev) {
          ev.preventDefault(); busy('Salvando nova senha…');
          api.updatePassword(newPass.value).then(function () {
            try { sessionStorage.removeItem(RECOVERY_KEY); } catch (e) {}
            render(); pullAll(true);
          }).catch(fail);
        });
        box.appendChild(el('span', '🔑 Defina uma nova senha só para o BioPlay:', 'font:700 16px system-ui,sans-serif;width:100%;text-align:center'));
        box.appendChild(field('Nova senha do BioPlay', newPass));
        box.appendChild(bSave);
        box.appendChild(status);
        container.appendChild(box);
        return;
      }
      if (user) {
        box.appendChild(el('span', '👤 ' + maskEmail(user.email) + ' — progresso salvo no navegador e, com login, sincronizado',
          'font:600 14px system-ui,sans-serif;text-align:center;line-height:1.45'));
        var out = el('button', 'Sair', btnAlt);
        out.type = 'button';
        out.addEventListener('click', function () {
          busy('Saindo…');
          api.signOut().then(function (r) {
            if (r && r.erased) { location.reload(); return; }
            if (r && !r.remoteOk) busy('Você saiu neste aparelho, mas o servidor não confirmou o logout global.');
          });
        });
        var syncLine = el('span', '', 'font:600 13px system-ui,sans-serif;text-align:center');
        syncLine.setAttribute('role', 'status'); syncLine.setAttribute('aria-live', 'polite');
        function paintSync() {
          var st = syncStatus;
          syncLine.textContent = st.state === 'syncing' ? '☁️ Sincronizando…'
            : st.state === 'ok' ? '☁️ Sincronizado às ' + horaStatus(st.at)
            : st.state === 'error' ? '⚠️ ' + (st.error || 'erro ao sincronizar')
            : '';
        }
        statusListeners.push(paintSync); paintSync();
        var bSync = el('button', 'Sincronizar agora', btnAlt); bSync.type = 'button';
        bSync.addEventListener('click', function () { syncNowAll(); });
        box.appendChild(syncLine);
        box.appendChild(bSync);
        box.appendChild(out);
        box.appendChild(status);
        container.appendChild(box);
        return;
      }
      var email = el('input', null, inputStyle);
      email.type = 'email'; email.placeholder = 'voce@exemplo.com'; email.autocomplete = 'email';
      var pass = el('input', null, inputStyle);
      pass.type = 'password'; pass.placeholder = 'Senha nova, só do BioPlay'; pass.autocomplete = 'current-password';
      var bShow = el('button', 'Mostrar senha', btnGhost + ';align-self:flex-end;margin-top:-6px'); bShow.type = 'button';
      bShow.setAttribute('aria-pressed', 'false');
      bShow.addEventListener('click', function () {
        var showing = pass.type === 'text';
        pass.type = showing ? 'password' : 'text';
        bShow.textContent = showing ? 'Mostrar senha' : 'Ocultar senha';
        bShow.setAttribute('aria-pressed', String(!showing));
      });
      var bIn = el('button', 'Entrar', btnStyle); bIn.type = 'submit';
      var bUp = el('button', 'Criar conta', btnGhost); bUp.type = 'button';
      bUp.addEventListener('click', function () {
        pass.autocomplete = 'new-password'; busy('Criando conta…');
        api.signUp(email.value.trim(), pass.value).then(function (r) {
          busy(r && r.needsConfirmation
            ? 'Conta criada! Confira seu e-mail para confirmar e depois entre.'
            : '');
          pullAll(true);
        }).catch(fail);
      });
      var bMagic = el('button', '✉️ Link mágico', btnAlt); bMagic.type = 'button';
      bMagic.addEventListener('click', function () {
        busy('Enviando link…');
        api.magicLink(email.value.trim()).then(function () {
          busy('Se o e-mail estiver certo, o link de entrada foi enviado. Abra seu e-mail e clique para entrar.');
        }).catch(fail);
      });
      var bForgot = el('button', 'Esqueci minha senha', btnGhost); bForgot.type = 'button';
      bForgot.addEventListener('click', function () {
        if (!email.value.trim()) { busy('Digite seu e-mail acima e toque de novo em “Esqueci minha senha”.'); email.focus(); return; }
        busy('Enviando link de recuperação…');
        api.resetPassword(email.value.trim()).then(function () {
          busy('Se houver conta com esse e-mail, enviamos um link para criar uma nova senha do BioPlay.');
        }).catch(fail);
      });
      var bGoogle = el('button', 'Entrar com Google', btnAlt); bGoogle.type = 'button';
      bGoogle.addEventListener('click', function () {
        busy('Abrindo o Google…');
        api.signInGoogle().catch(fail);
      });
      box.addEventListener('submit', function (ev) {
        ev.preventDefault();
        pass.autocomplete = 'current-password'; busy('Entrando…');
        api.signIn(email.value.trim(), pass.value).then(function () { busy(''); pullAll(true); }).catch(fail);
      });
      box.appendChild(el('span', 'Salvar meu progresso',
        'font:800 18px system-ui,sans-serif;text-align:center'));
      box.appendChild(el('span', 'Entre para continuar em qualquer aparelho. Sem conta, o progresso fica salvo neste navegador.',
        'font:400 13px system-ui,sans-serif;text-align:center;line-height:1.45;opacity:.8;margin-top:-6px'));
      box.appendChild(field('Seu e-mail', email));
      box.appendChild(field('Senha do BioPlay', pass));
      box.appendChild(bShow);
      box.appendChild(bIn);
      var links = el('div', null, linkRowStyle);
      links.appendChild(bUp); links.appendChild(bForgot);
      box.appendChild(links);
      // Alternativas (link mágico/Google) em standby: divisor e botões só
      // aparecem se alguma estiver ligada; senão, só e-mail + senha.
      if (MAGIC_LINK_ENABLED || GOOGLE_LOGIN_ENABLED) {
        var divider = el('div', null, 'display:flex;align-items:center;gap:10px;width:100%;opacity:.65');
        divider.appendChild(el('span', null, 'flex:1;border-top:1px solid rgba(120,120,120,.5)'));
        divider.appendChild(el('span', 'ou', 'font:600 12px system-ui,sans-serif'));
        divider.appendChild(el('span', null, 'flex:1;border-top:1px solid rgba(120,120,120,.5)'));
        box.appendChild(divider);
        var alts = el('div', null, rowStyle);
        if (MAGIC_LINK_ENABLED) alts.appendChild(bMagic);
        if (GOOGLE_LOGIN_ENABLED) alts.appendChild(bGoogle);
        box.appendChild(alts);
      }
      box.appendChild(el('span', GOOGLE_LOGIN_ENABLED
        ? '🔒 A senha é nova, só do BioPlay — nunca a do seu e-mail. Pelo Google, a confirmação é na tela oficial do Google. Guardamos só e-mail e progresso.'
        : '🔒 A senha é nova, só do BioPlay — nunca a do seu e-mail. Guardamos só e-mail e progresso.',
        'font:400 12px system-ui,sans-serif;text-align:center;line-height:1.5;opacity:.75'));
      box.appendChild(status);
      container.appendChild(box);
    }
    listeners.push(render);
    render();
  }
  function traduzErro(err) {
    var m = String((err && err.message) || err || '');
    if (/invalid login credentials/i.test(m)) return 'E-mail ou senha incorretos.';
    if (/already registered/i.test(m)) return 'Confira os dados: se você já tem conta, tente entrar; se acabou de criar, confirme pelo e-mail.';
    if (/password/i.test(m) && /6|short|weak/i.test(m)) return 'A senha precisa de pelo menos 6 caracteres.';
    if (/rate limit|too many/i.test(m)) return 'Muitas tentativas — espere um pouco e tente de novo.';
    if (/failed to fetch|network/i.test(m)) return 'Sem conexão com o servidor de login agora.';
    if (/troca de conta cancelada/i.test(m)) return 'Entrada cancelada para não misturar o progresso de outra conta neste aparelho.';
    return 'Não foi possível concluir agora. Confira os dados e tente de novo.';
  }

  /* ---------- API pública ---------- */
  var api = {
    register: function (projeto, keys, options) {
      registry[projeto] = {
        keys: keys.slice(),
        strip: (options && options.strip) || null,
        isEmpty: (options && options.isEmpty) || null
      };
      hashes[projeto] = hashStr(JSON.stringify(snapshot(projeto)));
      registerEmpty[projeto] = snapshotEmpty(projeto, snapshot(projeto));
      // Não carimba "agora" como se o local fosse o mais novo: quem decide
      // é a mescla do pull (antes, isso fazia aparelho vazio vencer a nuvem).
      if (session() && document.readyState !== 'loading') pullAll(true);
    },
    user: function () { var s = session(); return s ? s.user : null; },
    onAuthChange: function (fn) { listeners.push(fn); },
    signIn: function (email, password) {
      return authFetch('/auth/v1/token?grant_type=password', {
        method: 'POST', body: JSON.stringify({ email: email, password: password })
      }).then(function (data) {
        if (!adoptSession(sessionFromTokenResponse(data))) throw new Error('troca de conta cancelada');
        return api.user();
      });
    },
    signUp: function (email, password) {
      return authFetch('/auth/v1/signup', {
        method: 'POST',
        body: JSON.stringify({ email: email, password: password, options: { emailRedirectTo: HUB_URL } })
      }).then(function (data) {
        var s = sessionFromTokenResponse(data);
        if (s) {
          if (!adoptSession(s)) throw new Error('troca de conta cancelada');
          return { needsConfirmation: false };
        }
        return { needsConfirmation: true };
      });
    },
    magicLink: function (email) {
      return authFetch('/auth/v1/otp', {
        method: 'POST',
        body: JSON.stringify({ email: email, create_user: true, options: { emailRedirectTo: HUB_URL } })
      });
    },
    signInGoogle: function () {
      // PKCE: o retorno traz ?code= e só este navegador tem o verificador.
      if (!window.crypto || !crypto.subtle) return Promise.reject(new Error('navegador sem suporte'));
      var bytes = new Uint8Array(32); crypto.getRandomValues(bytes);
      var verifier = btoa(String.fromCharCode.apply(null, bytes))
        .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
      return crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier)).then(function (hash) {
        var challenge = btoa(String.fromCharCode.apply(null, new Uint8Array(hash)))
          .replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
        try { sessionStorage.setItem(PKCE_KEY, verifier); } catch (e) {}
        location.href = SUPABASE_URL + '/auth/v1/authorize?provider=google&redirect_to=' +
          encodeURIComponent(HUB_URL) + '&code_challenge=' + challenge + '&code_challenge_method=s256';
      });
    },
    resetPassword: function (email) {
      return authFetch('/auth/v1/recover?redirect_to=' + encodeURIComponent(HUB_URL), {
        method: 'POST', body: JSON.stringify({ email: email })
      });
    },
    updatePassword: function (password) {
      return authFetch('/auth/v1/user', {
        method: 'PUT', body: JSON.stringify({ password: password })
      });
    },
    signOut: function () {
      var oldUser = api.user();
      var erase = window.confirm(
        'Sair da conta?\n\nOK: sair e APAGAR o progresso salvo neste aparelho (recomendado em computador compartilhado).\n' +
        'Cancelar: sair e MANTER o progresso neste aparelho.');
      return authFetch('/auth/v1/logout?scope=global', { method: 'POST' })
        .then(function () { return true; }, function () { return false; })
        .then(function (remoteOk) {
          saveSession(null);
          try { sessionStorage.removeItem(RECOVERY_KEY); } catch (e) {}
          if (erase) eraseLocalProgress();
          else if (oldUser) setMetaOwner(oldUser.id); // marca o dono p/ não misturar depois
          return { remoteOk: remoteOk, erased: erase };
        });
    },
    syncNow: syncNowAll,
    syncStatus: function () { return syncStatus; },
    onSyncStatus: function (fn) { statusListeners.push(fn); fn(syncStatus); },
    mountLogin: mountLogin,
    _pullAll: pullAll
  };
  window.BioPlaySync = api;

  // Nas páginas dos projetos não há caixa de login: uma pílula de status
  // mostra se o progresso sincronizou (e o erro, se houver), com botão
  // "Sincronizar agora". Sem login, ela vira o convite para entrar.
  function mountSyncStatus() {
    if (document.getElementById('bioplay-login')) return; // hub já tem a caixa
    if (!/\/bioplay\/[^/]+\//.test(location.pathname)) return;
    if (!document.body) return;
    var box = document.getElementById('bioplay-sync-status');
    if (!box) {
      box = document.createElement('div');
      box.id = 'bioplay-sync-status';
      box.setAttribute('style',
        'position:fixed;left:14px;bottom:64px;z-index:40;display:flex;align-items:center;gap:8px;' +
        'max-width:min(92vw,430px);padding:8px 10px 8px 13px;border-radius:999px;' +
        'background:#14532d;color:#f0fdf4;font:700 13px system-ui,sans-serif;' +
        'box-shadow:0 8px 24px rgba(0,0,0,.28);border:1px solid rgba(255,255,255,.35)');
      var label = document.createElement('span');
      label.id = 'bioplay-sync-status-label';
      label.setAttribute('role', 'status');
      label.setAttribute('aria-live', 'polite');
      box.appendChild(label);
      var btn = document.createElement('button');
      btn.id = 'bioplay-sync-now';
      btn.type = 'button';
      btn.textContent = 'Sincronizar agora';
      btn.setAttribute('style',
        'flex:none;padding:6px 11px;border-radius:999px;border:1px solid rgba(255,255,255,.6);' +
        'background:rgba(255,255,255,.14);color:#f0fdf4;font:700 12px system-ui,sans-serif;cursor:pointer');
      btn.addEventListener('click', function () {
        if (!api.user()) { location.href = '../#bioplay-login'; return; }
        syncNowAll();
      });
      box.appendChild(btn);
      document.body.appendChild(box);
    }
    var labelEl = document.getElementById('bioplay-sync-status-label');
    var btnEl = document.getElementById('bioplay-sync-now');
    if (!labelEl || !btnEl) return;
    if (!api.user()) {
      labelEl.textContent = '☁️ Progresso só neste aparelho';
      btnEl.textContent = 'Entrar para sincronizar';
      return;
    }
    btnEl.textContent = 'Sincronizar agora';
    var st = syncStatus;
    if (st.state === 'syncing') labelEl.textContent = '☁️ Sincronizando…';
    else if (st.state === 'ok') labelEl.textContent = '☁️ Sincronizado às ' + horaStatus(st.at);
    else if (st.state === 'error') labelEl.textContent = '⚠️ ' + (st.error || 'erro ao sincronizar') + ' — tocar para tentar de novo';
    else labelEl.textContent = '☁️ Sincronização pronta';
  }
  listeners.push(mountSyncStatus);
  statusListeners.push(mountSyncStatus);

  patchStorage();
  captureUrlSession();
  document.addEventListener('DOMContentLoaded', function () {
    mountLogin(document.getElementById('bioplay-login'));
    mountSyncStatus();
    pullAll(true);
    watchLocalChanges();
  });
})();
