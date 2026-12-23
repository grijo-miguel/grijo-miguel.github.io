/* BioPlay — registro de desempenho do aluno (acertos/erros por projeto).
 *
 * Como funciona:
 * - Cada projeto chama BioPlayDesempenho.registrar(projeto, tema, acertou, questao)
 *   quando o aluno responde uma questão/caso/classificação.
 * - Os eventos ficam no localStorage (bioplay_desempenho_v1) e, com login,
 *   sincronizam pela tabela `progresso` do Supabase como projeto
 *   'desempenho' (mesma regra de privacidade: cada aluno só vê o seu).
 * - Sem login funciona igual, só neste aparelho.
 * - O painel fica em bioplay/desempenho/ ("Meu desempenho").
 *
 * Uso em cada página (depois do bioplay-sync.js):
 *   <script src="../assets/bioplay-desempenho.js?v=1"></script>
 *   BioPlayDesempenho.registrar('zooplay', 'Invertebrados', true, 'quiz-3');
 */
(function () {
  'use strict';

  var KEY = 'bioplay_desempenho_v1';
  var SESSION_KEY = 'bioplay_desempenho_sessao';
  var MAX_EVENTOS = 2000; // teto p/ caber no limite de 256 KB da tabela

  function agora() { return Date.now(); }

  function sessaoAtual() {
    try {
      var s = sessionStorage.getItem(SESSION_KEY);
      if (!s) {
        s = String(agora());
        sessionStorage.setItem(SESSION_KEY, s);
      }
      return Number(s);
    } catch (e) {
      return 0;
    }
  }

  function ler() {
    try {
      var dados = JSON.parse(localStorage.getItem(KEY));
      if (dados && Array.isArray(dados.eventos)) return dados;
    } catch (e) { /* dado corrompido: começa de novo */ }
    return { v: 1, eventos: [] };
  }

  function salvar(dados) {
    try { localStorage.setItem(KEY, JSON.stringify(dados)); } catch (e) { /* cota cheia */ }
  }

  function texto(v, max) {
    return String(v == null ? '' : v).slice(0, max || 80);
  }

  var api = {
    /* Registra uma resposta. acertou: true/false.
       tema: assunto da questão (p/ "temas para revisar").
       questao: identificador curto da questão (opcional). */
    registrar: function (projeto, tema, acertou, questao) {
      try {
        var dados = ler();
        var ev = {
          p: texto(projeto, 30),
          t: texto(tema || 'Geral', 60),
          q: texto(questao || '', 60),
          ok: acertou ? 1 : 0,
          ts: agora(),
          s: sessaoAtual()
        };
        // Evita duplicar o mesmo clique registrado por dois caminhos.
        var ultimo = dados.eventos[dados.eventos.length - 1];
        if (ultimo && ultimo.p === ev.p && ultimo.q === ev.q && ev.q &&
            ultimo.ok === ev.ok && ev.ts - ultimo.ts < 2000) return;
        dados.eventos.push(ev);
        if (dados.eventos.length > MAX_EVENTOS) {
          dados.eventos = dados.eventos.slice(-MAX_EVENTOS);
        }
        salvar(dados);
      } catch (e) { /* desempenho nunca quebra o jogo */ }
    },

    /* Registra conclusão de atividade sem acerto/erro (conta como acerto
       de participação apenas se o projeto quiser; uso opcional). */
    registrarConclusao: function (projeto, tema) {
      api.registrar(projeto, tema, true, 'conclusao');
    },

    eventos: function () { return ler().eventos.slice(); },
    sessaoAtual: sessaoAtual,

    limpar: function () {
      try { localStorage.removeItem(KEY); } catch (e) {}
    }
  };

  window.BioPlayDesempenho = api;

  // Sincroniza com a conta (se o módulo de login estiver na página).
  if (window.BioPlaySync && window.BioPlaySync.register) {
    window.BioPlaySync.register('desempenho', [KEY]);
  }
})();
