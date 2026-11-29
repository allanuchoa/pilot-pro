// Somente desenvolvimento local: simula o App Bridge para avaliar a interface sem login.
// Carregado por index.html apenas em localhost/127.0.0.1 com ?mock-bridge na URL.
// Sessao falsa: chamadas ao Supabase falham pela RLS (estados de erro visiveis, nenhum dado real exposto).
(function () {
  'use strict';

  if (!/^(localhost|127\.0\.0\.1)$/.test(location.hostname)) {
    location.href = CONFIG.PORTAL_URL;
    return;
  }

  // 'load' garante que o modulo app.js ja registrou o listener de workbench-ready
  window.addEventListener('load', function () {
    document.body.style.display = '';
    window.dispatchEvent(new CustomEvent('workbench-ready', {
      detail: {
        session: { user: { id: '00000000-0000-0000-0000-000000000000', email: 'dev@localhost' } }
      }
    }));
  }, { once: true });
})();
