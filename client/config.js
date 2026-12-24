/**
 * Configuração do Cliente — Backstage Intercom
 *
 * - Em testes locais (quando o servidor Node serve a pasta client/), deixe
 *   serverUrl vazio ("") para conectar automaticamente em window.location.origin.
 * - Em produção separada (ex.: frontend na Vercel e backend no Render/Railway),
 *   preencha serverUrl com a URL HTTPS do servidor de sinalização:
 *     serverUrl: "https://seu-intercom.onrender.com"
 * - Também é possível sobrescrever dinamicamente via URL: ?server=https://...
 */
window.INTERCOM_CONFIG = {
  serverUrl: '',
  defaultIceServers: [
    { urls: 'stun:stun.l.google.com:19302' },
    { urls: 'stun:stun1.l.google.com:19302' },
    { urls: 'stun:stun2.l.google.com:19302' }
  ]
};
