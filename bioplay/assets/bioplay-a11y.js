/* BioPlay — acessibilidade compartilhada (teclado, modais, foco, rótulos).
   Melhora progressiva: não muda o visual para quem usa mouse, além do foco visível. */
(function () {
  'use strict';
  var script = document.currentScript;
  var lightContrast = script && script.getAttribute('data-contrast') === 'light';

  var css = [
    ':focus-visible{outline:3px solid #0d9488!important;outline-offset:2px!important;border-radius:6px}',
    '.svg-hotspot:focus-visible{outline:none!important;stroke:#0d9488!important;stroke-width:3px!important}',
    '[class*="text-[11px]"]{font-size:12.5px!important}',
    '[class*="text-[10px]"]{font-size:11px!important}',
    lightContrast ? 'html:not(.dark) .text-slate-400{color:#526174!important}' : '',
    // Espaço no fim da página para os botões flutuantes (voltar/música) não
    // cobrirem o último conteúdo; na impressão, sem esse respiro.
    'body{padding-bottom:96px}',
    '@media print{body{padding-bottom:0}}',
    // Texto selecionável (copiar termo p/ Anki/busca); só controles e jogo
    // restringem a seleção.
    'body{user-select:text;-webkit-user-select:text}',
    'button,[role="button"],input[type="checkbox"],input[type="radio"]{user-select:none;-webkit-user-select:none}',
    'input,textarea,select{user-select:text;-webkit-user-select:text}',
    '@media (prefers-reduced-motion: reduce){*,*::before,*::after{animation-duration:.01ms!important;animation-iteration-count:1!important;transition-duration:.01ms!important;scroll-behavior:auto!important}}'
  ].join('\n');
  var style = document.createElement('style');
  style.textContent = css;
  document.head.appendChild(style);

  function clean(s) { return (s || '').replace(/\s+/g, ' ').trim().slice(0, 120); }
  function labelFor(el) {
    var oc = el.getAttribute('onclick') || '';
    var m = oc.match(/inspectHotspot\('([^']+)'/);
    if (m) return m[1];
    if (/flipFlashcard|toggleFlashcard/.test(oc)) return 'Virar o cartão de estudo';
    if (/petMascot/.test(oc)) return 'Interagir com o Iggy';
    if (/simulateBristolType\((\d+)\)/.test(oc)) return 'Simular o tipo ' + oc.match(/simulateBristolType\((\d+)\)/)[1] + ' da Escala de Bristol';
    return clean(el.getAttribute('title') || el.getAttribute('aria-label') || el.textContent) || 'Abrir';
  }
  function enhanceClickable(root) {
    var sel = 'div[onclick], span[onclick], li[onclick], .svg-hotspot[onclick], g[onclick], path[onclick], circle[onclick], rect[onclick]';
    (root.querySelectorAll ? root.querySelectorAll(sel) : []).forEach(function (el) {
      if (el.dataset.a11yDone) return;
      el.dataset.a11yDone = '1';
      if (!el.hasAttribute('tabindex')) el.setAttribute('tabindex', '0');
      if (!el.hasAttribute('role')) el.setAttribute('role', 'button');
      if (!el.getAttribute('aria-label')) el.setAttribute('aria-label', labelFor(el));
      el.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ' || e.key === 'Spacebar') {
          e.preventDefault();
          el.dispatchEvent(new MouseEvent('click', { bubbles: true, cancelable: true, view: window }));
        }
      });
    });
    // Rótulos de importação (label + input file escondido) alcançáveis por teclado
    (root.querySelectorAll ? root.querySelectorAll('label') : []).forEach(function (lab) {
      var input = lab.querySelector('input[type="file"]');
      if (!input || lab.dataset.a11yDone) return;
      lab.dataset.a11yDone = '1';
      lab.setAttribute('tabindex', '0');
      lab.setAttribute('role', 'button');
      if (!lab.getAttribute('aria-label')) lab.setAttribute('aria-label', clean(lab.textContent) || 'Importar arquivo');
      lab.addEventListener('keydown', function (e) {
        if (e.key === 'Enter' || e.key === ' ') { e.preventDefault(); input.click(); }
      });
    });
    // Campos sem rótulo acessível ganham aria-label do placeholder/título
    (root.querySelectorAll ? root.querySelectorAll('input, select, textarea') : []).forEach(function (el) {
      if (el.type === 'hidden' || el.getAttribute('aria-label') || el.getAttribute('aria-labelledby')) return;
      if (el.id && document.querySelector('label[for="' + el.id + '"]')) return;
      var wrap = el.closest('div'); var near = wrap && wrap.querySelector('label');
      var lab = clean((near && near.textContent) || el.getAttribute('placeholder') || el.getAttribute('title') || el.name || el.id || '');
      if (el.type === 'file') lab = lab || 'Escolher arquivo';
      if (el.type === 'search' || /busc|pesquis|search/i.test(lab + ' ' + (el.id || ''))) lab = lab || 'Buscar';
      if (lab) el.setAttribute('aria-label', lab);
    });
    // SVG decorativos dentro de botões/links não competem com o leitor de tela
    (root.querySelectorAll ? root.querySelectorAll('button svg, a svg') : []).forEach(function (svg) {
      if (!svg.querySelector('title')) { svg.setAttribute('aria-hidden', 'true'); svg.setAttribute('focusable', 'false'); }
    });
  }

  /* ---------- Modais ---------- */
  var lastFocused = null;
  function isVisible(el) {
    return !el.classList.contains('hidden') && getComputedStyle(el).display !== 'none';
  }
  function modals() {
    return Array.prototype.slice.call(document.querySelectorAll('[id*="modal"], [role="dialog"]'));
  }
  function setupModal(m) {
    if (m.dataset.a11yModal) return;
    m.dataset.a11yModal = '1';
    if (!m.getAttribute('role')) m.setAttribute('role', 'dialog');
    if (m.id !== 'hotspot-popup') m.setAttribute('aria-modal', 'true');
    if (!m.getAttribute('aria-label') && !m.getAttribute('aria-labelledby')) {
      var h = m.querySelector('h1,h2,h3,h4');
      m.setAttribute('aria-label', clean(h && h.textContent) || 'Janela de diálogo');
    }
    if (!m.hasAttribute('tabindex')) m.setAttribute('tabindex', '-1');
    var wasVisible = isVisible(m);
    new MutationObserver(function () {
      var now = isVisible(m);
      if (now && !wasVisible) {
        lastFocused = document.activeElement;
        var h = m.querySelector('h1,h2,h3,h4');
        if (h && clean(h.textContent)) m.setAttribute('aria-label', clean(h.textContent));
        var target = m.querySelector('button, [href], input, select, textarea, [tabindex="0"]') || m;
        setTimeout(function () { try { target.focus(); } catch (e) {} }, 30);
      } else if (!now && wasVisible) {
        if (lastFocused && document.contains(lastFocused)) {
          try { lastFocused.focus(); } catch (e) {}
        }
        lastFocused = null;
      }
      wasVisible = now;
    }).observe(m, { attributes: true, attributeFilter: ['class', 'style'] });
  }
  function closeModal(m) {
    var btn = m.querySelector('button[aria-label*="Fechar" i], button[onclick*="close" i], button[onclick*="fechar" i]');
    if (btn) { btn.click(); return; }
    m.classList.add('hidden');
    m.classList.remove('flex');
    m.classList.remove('show');
  }
  document.addEventListener('keydown', function (e) {
    if (e.key !== 'Escape') return;
    var open = modals().filter(isVisible);
    if (open.length) { e.preventDefault(); closeModal(open[open.length - 1]); }
  });

  function init() {
    enhanceClickable(document);
    modals().forEach(setupModal);
    new MutationObserver(function (muts) {
      muts.forEach(function (mu) {
        mu.addedNodes.forEach(function (n) {
          if (n.nodeType !== 1) return;
          enhanceClickable(n.parentNode || document);
          if (n.id && /modal/.test(n.id)) setupModal(n);
          if (n.querySelectorAll) n.querySelectorAll('[id*="modal"]').forEach(setupModal);
        });
      });
    }).observe(document.body, { childList: true, subtree: true });
  }
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', init);
  else init();
})();
