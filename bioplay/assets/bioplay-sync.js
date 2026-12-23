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
  var registry = {}; // projeto -> { keys: [...], strip: fn|null }
  var hashes = {};   // projeto -> hash do conteúdo local conhecido
  var pushTimers = {};
  var listeners = [];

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
  function setMeta(projeto, iso) { var m = meta(); m[projeto] = iso; writeJson(META_KEY, m); }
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
    allProgressKeys().forEach(function (k) { try { localStorage.removeItem(k); } catch (e) {} });
    try { localStorage.removeItem(META_KEY); } catch (e) {}
    Object.keys(registry).forEach(function (projeto) {
      hashes[projeto] = hashStr(JSON.stringify(snapshot(projeto)));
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
      pullAll();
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
          throw new Error(msg);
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
  function ensureFreshSession() {
    var s = session();
    if (!s) return Promise.resolve(null);
    if (Date.now() < s.expires_at - 60000) {
      return s.user ? Promise.resolve(s) : fetchUser().then(function () { return session(); });
    }
    if (!s.refresh_token) { saveSession(null); return Promise.resolve(null); }
    return authFetch('/auth/v1/token?grant_type=refresh_token', {
      method: 'POST', body: JSON.stringify({ refresh_token: s.refresh_token })
    }).then(function (data) {
      var ns = sessionFromTokenResponse(data);
      if (ns && !ns.user && s.user) ns.user = s.user;
      saveSession(ns);
      return ns;
    }).catch(function () { saveSession(null); return null; });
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
  function applyRemote(projeto, dados) {
    var entry = registry[projeto];
    if (!entry || !dados || typeof dados !== 'object' || Array.isArray(dados)) return false;
    if (dados.v !== 1 || !dados.keys || typeof dados.keys !== 'object' || Array.isArray(dados.keys)) return false;
    try { if (JSON.stringify(dados).length > MAX_DADOS_BYTES) return false; } catch (e) { return false; }
    var changed = false;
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
    hashes[projeto] = hashStr(JSON.stringify(snapshot(projeto)));
    return changed;
  }
  function push(projeto, opts) {
    return ensureFreshSession().then(function (s) {
      if (!s || !s.user) return false;
      if (metaOwner() && metaOwner() !== s.user.id) return false; // nunca sobe p/ conta errada
      var dados = snapshot(projeto);
      try { if (JSON.stringify(dados).length > MAX_DADOS_BYTES) return false; } catch (e) { return false; }
      var updated = meta()[projeto] || nowIso();
      return authFetch('/rest/v1/progresso', {
        method: 'POST',
        keepalive: !!(opts && opts.keepalive),
        headers: { 'Prefer': 'resolution=merge-duplicates,return=representation' },
        body: JSON.stringify({ user_id: s.user.id, projeto: projeto, dados: dados, updated_at: updated })
      }).then(function (rows) {
        // O servidor carimba updated_at (trigger); guardamos o dele, não o relógio local.
        var row = Array.isArray(rows) ? rows[0] : rows;
        if (row && row.updated_at) setMeta(projeto, row.updated_at);
        setMetaOwner(s.user.id);
        return true;
      }).catch(function () { return false; });
    });
  }
  function schedulePush(projeto) {
    clearTimeout(pushTimers[projeto]);
    pushTimers[projeto] = setTimeout(function () { push(projeto); }, 1500);
  }
  function pullAll() {
    return ensureFreshSession().then(function (s) {
      if (!s || !s.user) return;
      if (!prepareForUser(s.user)) return;
      return authFetch('/rest/v1/progresso?select=projeto,dados,updated_at').then(function (rows) {
        var byProjeto = {};
        (rows || []).forEach(function (r) { byProjeto[r.projeto] = r; });
        Object.keys(registry).forEach(function (projeto) {
          var remote = byProjeto[projeto];
          var localTs = meta()[projeto] || '';
          if (remote && Date.parse(remote.updated_at) > (Date.parse(localTs) || 0)) {
            var changed = applyRemote(projeto, remote.dados);
            setMeta(projeto, remote.updated_at);
            if (changed) {
              // Recarrega uma única vez para a página reler o progresso baixado.
              var guard = 'bioplay_sync_reload_' + projeto;
              try {
                if (sessionStorage.getItem(guard) !== remote.updated_at) {
                  sessionStorage.setItem(guard, remote.updated_at);
                  location.reload();
                }
              } catch (e) {}
            }
          } else if (!remote || (Date.parse(localTs) || 0) > Date.parse(remote.updated_at)) {
            if (hashes[projeto] && snapshotHasData(projeto)) schedulePush(projeto);
          }
        });
      }).catch(function () { /* offline ou tabela ainda não criada: segue local */ });
    });
  }
  function snapshotHasData(projeto) {
    var dados = snapshot(projeto);
    return dados && Object.keys(dados.keys).some(function (k) { return dados.keys[k] !== null; });
  }
  function watchLocalChanges() {
    setInterval(function () {
      Object.keys(registry).forEach(function (projeto) {
        var h = hashStr(JSON.stringify(snapshot(projeto)));
        if (hashes[projeto] === undefined) { hashes[projeto] = h; return; }
        if (h !== hashes[projeto]) {
          hashes[projeto] = h;
          setMeta(projeto, nowIso());
          schedulePush(projeto);
        }
      });
    }, 3000);
    document.addEventListener('visibilitychange', function () {
      if (document.visibilityState === 'hidden') {
        Object.keys(registry).forEach(function (p) { push(p, { keepalive: true }); });
      }
    });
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
            render(); pullAll();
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
          pullAll();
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
        api.signIn(email.value.trim(), pass.value).then(function () { busy(''); pullAll(); }).catch(fail);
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
      registry[projeto] = { keys: keys.slice(), strip: (options && options.strip) || null };
      hashes[projeto] = hashStr(JSON.stringify(snapshot(projeto)));
      if (!meta()[projeto] && snapshotHasData(projeto)) setMeta(projeto, nowIso());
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
    syncNow: function () {
      // Sem carimbar "agora" antes de baixar: a mescla usa os timestamps reais.
      return pullAll();
    },
    mountLogin: mountLogin,
    _pullAll: pullAll
  };
  window.BioPlaySync = api;

  captureUrlSession();
  document.addEventListener('DOMContentLoaded', function () {
    mountLogin(document.getElementById('bioplay-login'));
    pullAll();
    watchLocalChanges();
  });
})();
