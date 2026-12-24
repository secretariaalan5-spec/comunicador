/**
 * Fallback seguro para Socket.io sem script inline (compatível com CSP estrito).
 * Carrega /socket.io/socket.io.js apenas se o CDN não estiver disponível (ex.: rede local offline).
 */
if (typeof window.io === 'undefined') {
  const script = document.createElement('script');
  script.src = '/socket.io/socket.io.js';
  script.async = false;
  document.head.appendChild(script);
}
