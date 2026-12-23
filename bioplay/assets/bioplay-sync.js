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
  function meta() { return readJson(META_KEY, {}); }
  function setMeta(projeto, iso) { var m = meta(); m[projeto] = iso; writeJson(META_KEY, m); }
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
  // Retorno de magic link / Google: tokens vêm no fragmento da URL.
  function captureUrlSession() {
    if (!location.hash || location.hash.indexOf('access_token=') === -1) return;
    var params = new URLSearchParams(location.hash.slice(1));
    var s = sessionFromTokenResponse({
      access_token: params.get('access_token'),
      refresh_token: params.get('refresh_token'),
      expires_in: Number(params.get('expires_in') || 3600)
    });
    if (s) {
      saveSession(s);
      history.replaceState(null, '', location.pathname + location.search);
      fetchUser().then(function () { pullAll(); });
    }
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
    if (!entry || !dados || typeof dados !== 'object' || !dados.keys) return false;
    var changed = false;
    entry.keys.forEach(function (k) {
      if (!(k in dados.keys)) return;
      var v = dados.keys[k];
      if (v !== null && typeof v !== 'string') return; // só aceita o formato esperado
      if (v !== null && v.length > 2000000) return;     // trava de tamanho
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
  function push(projeto) {
    return ensureFreshSession().then(function (s) {
      if (!s || !s.user) return false;
      var dados = snapshot(projeto);
      var updated = meta()[projeto] || nowIso();
      return authFetch('/rest/v1/progresso', {
        method: 'POST',
        headers: { 'Prefer': 'resolution=merge-duplicates,return=minimal' },
        body: JSON.stringify({ user_id: s.user.id, projeto: projeto, dados: dados, updated_at: updated })
      }).then(function () { return true; }).catch(function () { return false; });
    });
  }
  function schedulePush(projeto) {
    clearTimeout(pushTimers[projeto]);
    pushTimers[projeto] = setTimeout(function () { push(projeto); }, 1500);
  }
  function pullAll() {
    return ensureFreshSession().then(function (s) {
      if (!s || !s.user) return;
      return authFetch('/rest/v1/progresso?select=projeto,dados,updated_at').then(function (rows) {
        var byProjeto = {};
        (rows || []).forEach(function (r) { byProjeto[r.projeto] = r; });
        Object.keys(registry).forEach(function (projeto) {
          var remote = byProjeto[projeto];
          var localTs = meta()[projeto] || '';
          if (remote && remote.updated_at > localTs) {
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
          } else if (!remote || localTs > remote.updated_at) {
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
        Object.keys(registry).forEach(function (p) { push(p); });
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
  var btnStyle = 'padding:8px 14px;border-radius:999px;border:1px solid rgba(20,83,45,.35);' +
    'background:#14532d;color:#f0fdf4;font:600 13px system-ui,sans-serif;cursor:pointer';
  var btnGhost = 'padding:8px 14px;border-radius:999px;border:1px solid rgba(20,83,45,.35);' +
    'background:transparent;color:inherit;font:600 13px system-ui,sans-serif;cursor:pointer';
  var inputStyle = 'padding:8px 12px;border-radius:10px;border:1px solid rgba(120,120,120,.45);' +
    'font:400 14px system-ui,sans-serif;min-width:0;flex:1;background:transparent;color:inherit';

  function mountLogin(container) {
    if (!container) return;
    function render() {
      container.innerHTML = '';
      var user = api.user();
      var box = el('div', null, 'display:flex;flex-wrap:wrap;gap:8px;align-items:center;justify-content:center');
      if (user) {
        box.appendChild(el('span', '👤 ' + (user.email || 'Conta conectada') + ' — progresso sincronizando',
          'font:600 13px system-ui,sans-serif'));
        var out = el('button', 'Sair', btnGhost);
        out.type = 'button';
        out.addEventListener('click', function () { api.signOut(); });
        box.appendChild(out);
        container.appendChild(box);
        return;
      }
      var email = el('input', null, inputStyle);
      email.type = 'email'; email.placeholder = 'Seu e-mail'; email.autocomplete = 'email'; email.setAttribute('aria-label', 'Seu e-mail');
      var pass = el('input', null, inputStyle);
      pass.type = 'password'; pass.placeholder = 'Senha do BioPlay'; pass.autocomplete = 'current-password'; pass.setAttribute('aria-label', 'Senha do BioPlay');
      var status = el('span', '', 'font:500 12px system-ui,sans-serif;width:100%;text-align:center'); status.setAttribute('role', 'status'); status.setAttribute('aria-live', 'polite');
      function busy(msg) { status.textContent = msg; }
      function fail(err) { status.textContent = '⚠️ ' + traduzErro(err); }
      var bIn = el('button', 'Entrar', btnStyle); bIn.type = 'button';
      bIn.addEventListener('click', function () {
        busy('Entrando…');
        api.signIn(email.value.trim(), pass.value).then(function () { busy(''); pullAll(); }).catch(fail);
      });
      var bUp = el('button', 'Criar conta', btnGhost); bUp.type = 'button';
      bUp.addEventListener('click', function () {
        busy('Criando conta…');
        api.signUp(email.value.trim(), pass.value).then(function (r) {
          busy(r && r.needsConfirmation
            ? 'Conta criada! Confira seu e-mail para confirmar e depois entre.'
            : '');
          pullAll();
        }).catch(fail);
      });
      var bMagic = el('button', 'Link mágico', btnGhost); bMagic.type = 'button';
      bMagic.addEventListener('click', function () {
        busy('Enviando link…');
        api.magicLink(email.value.trim()).then(function () {
          busy('Link enviado! Abra seu e-mail e clique para entrar.');
        }).catch(fail);
      });
      var bGoogle = el('button', 'Entrar com Google', btnGhost); bGoogle.type = 'button';
      bGoogle.addEventListener('click', function () { api.signInGoogle(); });
      box.appendChild(email); box.appendChild(pass);
      box.appendChild(bIn); box.appendChild(bUp);
      box.appendChild(bMagic); box.appendChild(bGoogle);
      box.appendChild(status);
      container.appendChild(box);
    }
    listeners.push(render);
    render();
  }
  function traduzErro(err) {
    var m = String((err && err.message) || err || '');
    if (/invalid login credentials/i.test(m)) return 'E-mail ou senha incorretos.';
    if (/already registered/i.test(m)) return 'Esse e-mail já tem conta — tente entrar.';
    if (/password/i.test(m) && /6|short|weak/i.test(m)) return 'A senha precisa de pelo menos 6 caracteres.';
    if (/rate limit|too many/i.test(m)) return 'Muitas tentativas — espere um pouco e tente de novo.';
    if (/failed to fetch|network/i.test(m)) return 'Sem conexão com o servidor de login agora.';
    return m || 'Algo deu errado. Tente de novo.';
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
      }).then(function (data) { saveSession(sessionFromTokenResponse(data)); return api.user(); });
    },
    signUp: function (email, password) {
      return authFetch('/auth/v1/signup', {
        method: 'POST',
        body: JSON.stringify({ email: email, password: password, options: { emailRedirectTo: location.href } })
      }).then(function (data) {
        var s = sessionFromTokenResponse(data);
        if (s) { saveSession(s); return { needsConfirmation: false }; }
        return { needsConfirmation: true };
      });
    },
    magicLink: function (email) {
      return authFetch('/auth/v1/otp', {
        method: 'POST',
        body: JSON.stringify({ email: email, create_user: true, options: { emailRedirectTo: location.href } })
      });
    },
    signInGoogle: function () {
      location.href = SUPABASE_URL + '/auth/v1/authorize?provider=google&redirect_to=' +
        encodeURIComponent(location.href);
    },
    signOut: function () {
      var done = function () { saveSession(null); };
      authFetch('/auth/v1/logout', { method: 'POST' }).then(done, done);
    },
    syncNow: function () {
      Object.keys(registry).forEach(function (p) { setMeta(p, nowIso()); });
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
