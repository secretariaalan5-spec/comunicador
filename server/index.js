/**
 * Servidor de Sinalização WebRTC — Backstage Intercom (Push-to-Talk)
 *
 * Responsabilidades e controles de segurança:
 * 1. Gerenciar salas dinâmicas identificadas por PIN em memória (sem banco de dados).
 * 2. Validar opcionalmente um PIN global de acesso com comparação timing-safe.
 * 3. Aplicar rate-limiting contra força bruta/flood em join-room e eventos de sinalização.
 * 4. Limitar conexões simultâneas por IP, salas totais e tamanho de pacotes SDP/ICE.
 * 5. Aplicar cabeçalhos HTTP de segurança (HSTS, CSP, Referrer-Policy, Permissions-Policy).
 * 6. Encaminhar mensagens WebRTC exclusivamente entre participantes da mesma sala.
 */

require('dotenv').config();

const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT) || 3000;
const IS_PROD = (process.env.NODE_ENV || '').toLowerCase() === 'production';
const GLOBAL_ACCESS_PIN = (process.env.GLOBAL_ACCESS_PIN || '').trim().toUpperCase();
const SERVE_CLIENT = (process.env.SERVE_CLIENT || 'true').toLowerCase() !== 'false';

// Limites operacionais e proteção contra abuso
const MAX_ROOM_PARTICIPANTS = 12; // Limite seguro para malha P2P em celulares
const MAX_ACTIVE_ROOMS = Number(process.env.MAX_ACTIVE_ROOMS) || 50;
const MAX_CONNECTIONS_PER_IP = Number(process.env.MAX_CONNECTIONS_PER_IP) || 25; // Comporta equipe inteira no mesmo Wi-Fi NAT
const JOIN_RATE_LIMIT_MAX = 10; // Tentativas de join por minuto por IP
const JOIN_RATE_LIMIT_WINDOW_MS = 60 * 1000;
const SIGNAL_RATE_LIMIT_MAX = 180; // Pacotes SDP/ICE por 10s por socket
const SIGNAL_RATE_LIMIT_WINDOW_MS = 10 * 1000;
const MAX_SDP_LENGTH = 32 * 1024;
const MAX_CANDIDATE_LENGTH = 4 * 1024;

const DEFAULT_ICE_SERVERS = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' }
];

/**
 * Lê servidores STUN/TURN do .env, com fallback seguro para STUN público do Google.
 */
function loadIceServers() {
  const raw = process.env.ICE_SERVERS_JSON;
  if (!raw || !raw.trim()) {
    return DEFAULT_ICE_SERVERS;
  }

  try {
    const parsed = JSON.parse(raw);
    if (Array.isArray(parsed) && parsed.length > 0) {
      return parsed;
    }
    console.warn('[ICE] ICE_SERVERS_JSON não é um array válido. Usando STUN padrão.');
  } catch (err) {
    console.warn('[ICE] Erro ao interpretar ICE_SERVERS_JSON:', err.message);
  }
  return DEFAULT_ICE_SERVERS;
}

/**
 * Converte CORS_ORIGIN em configuração aceita por Express e Socket.io.
 */
function parseCorsOrigin() {
  const raw = (process.env.CORS_ORIGIN || '*').trim();
  if (!raw || raw === '*') {
    return '*';
  }
  return raw
    .split(',')
    .map((origin) => origin.trim().replace(/\/+$/, ''))
    .filter(Boolean);
}

/**
 * Comparação em tempo constante via SHA-256 para evitar ataques de timing no PIN global.
 */
function timingSafeEqualString(a, b) {
  const hashA = crypto.createHash('sha256').update(String(a)).digest();
  const hashB = crypto.createHash('sha256').update(String(b)).digest();
  return crypto.timingSafeEqual(hashA, hashB);
}

/**
 * Extrai o IP real do cliente (respeitando proxy reverso do Render/Railway).
 */
function getClientIp(socket) {
  const forwarded = socket.handshake.headers['x-forwarded-for'];
  if (typeof forwarded === 'string' && forwarded.trim()) {
    return forwarded.split(',')[0].trim();
  }
  return socket.handshake.address || 'unknown';
}

const iceServers = loadIceServers();
const corsOrigin = parseCorsOrigin();

const app = express();
app.disable('x-powered-by');
app.set('trust proxy', 1);

// Cabeçalhos de segurança HTTP
app.use((req, res, next) => {
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.setHeader('X-Frame-Options', 'DENY');
  res.setHeader('Referrer-Policy', 'no-referrer');
  res.setHeader('Permissions-Policy', 'microphone=(self), camera=(), geolocation=()');
  res.setHeader(
    'Content-Security-Policy',
    [
      "default-src 'self'",
      "script-src 'self' https://cdn.socket.io",
      "style-src 'self' https://fonts.googleapis.com",
      "font-src 'self' https://fonts.gstatic.com",
      "img-src 'self' data:",
      "connect-src 'self' https: wss: ws:",
      "media-src 'self' blob:",
      "worker-src 'self'",
      "manifest-src 'self'",
      "object-src 'none'",
      "base-uri 'self'",
      "frame-ancestors 'none'"
    ].join('; ')
  );

  if (req.secure || req.headers['x-forwarded-proto'] === 'https') {
    res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
  }

  next();
});

app.use(
  cors({
    origin: corsOrigin,
    methods: ['GET', 'POST']
  })
);
app.use(express.json({ limit: '16kb' }));

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: corsOrigin,
    methods: ['GET', 'POST']
  },
  maxHttpBufferSize: 64 * 1024, // 64 KB — suficiente para SDP/ICE, bloqueia payloads gigantes
  pingInterval: 25000,
  pingTimeout: 30000,
  connectionStateRecovery: {
    maxDisconnectionDuration: 2 * 60 * 1000,
    skipMiddlewares: true
  },
  transports: ['websocket', 'polling']
});

/**
 * Estruturas em memória:
 * - rooms: roomPin -> Map<socketId, Participant>
 * - connectionsByIp: ip -> quantidade de sockets conectados
 * - joinAttemptsByIp: ip -> timestamps[] das tentativas recentes de join-room
 */
const rooms = new Map();
const connectionsByIp = new Map();
const joinAttemptsByIp = new Map();
const pendingDisconnects = new Map();
const DISCONNECT_GRACE_MS = 15 * 1000;

function sanitizeName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/[\u0000-\u001F\u007F]/g, '').replace(/\s+/g, ' ').trim().slice(0, 40);
}

function normalizePin(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
}

function isJoinRateLimited(ip) {
  const now = Date.now();
  const list = joinAttemptsByIp.get(ip) || [];
  const recent = list.filter((ts) => now - ts < JOIN_RATE_LIMIT_WINDOW_MS);
  if (recent.length >= JOIN_RATE_LIMIT_MAX) {
    joinAttemptsByIp.set(ip, recent);
    return true;
  }
  recent.push(now);
  joinAttemptsByIp.set(ip, recent);
  return false;
}

function createSignalRateLimiter() {
  let count = 0;
  let windowStart = Date.now();
  return () => {
    const now = Date.now();
    if (now - windowStart >= SIGNAL_RATE_LIMIT_WINDOW_MS) {
      windowStart = now;
      count = 0;
    }
    count += 1;
    return count <= SIGNAL_RATE_LIMIT_MAX;
  };
}

function serializeRoomUsers(roomPin) {
  const members = rooms.get(roomPin);
  if (!members) return [];
  return Array.from(members.values()).map((member) => ({
    id: member.id,
    name: member.name,
    role: member.role,
    isSpeaking: member.isSpeaking,
    presence: member.presence || 'active',
    joinedAt: member.joinedAt
  }));
}

/**
 * Remove um socket da sua sala atual e notifica os demais participantes.
 */
function leaveCurrentRoom(socket, reason = 'leave') {
  const roomPin = socket.data.roomPin;
  if (!roomPin) return;

  const members = rooms.get(roomPin);
  if (members) {
    const departing = members.get(socket.id);
    members.delete(socket.id);

    if (departing && departing.isSpeaking) {
      io.to(roomPin).emit('peer-speaking', {
        peerId: socket.id,
        name: departing.name,
        speaking: false
      });
    }

    if (members.size === 0) {
      rooms.delete(roomPin);
    } else {
      io.to(roomPin).emit('peer-left', {
        peerId: socket.id,
        name: departing ? departing.name : '',
        reason
      });
      io.to(roomPin).emit('room-users', {
        pin: roomPin,
        users: serializeRoomUsers(roomPin)
      });
    }
  }

  socket.leave(roomPin);
  socket.data.roomPin = null;
  socket.data.name = null;
}

/**
 * Garante que remetente e destinatário estão conectados na mesma sala antes
 * de encaminhar mensagens de sinalização WebRTC.
 */
function isSameRoom(senderSocket, targetId) {
  const roomPin = senderSocket.data.roomPin;
  if (!roomPin || typeof targetId !== 'string' || !targetId) return false;
  const members = rooms.get(roomPin);
  if (!members) return false;
  return members.has(senderSocket.id) && members.has(targetId);
}

function isValidSdp(sdp) {
  return (
    sdp &&
    typeof sdp === 'object' &&
    (sdp.type === 'offer' || sdp.type === 'answer') &&
    typeof sdp.sdp === 'string' &&
    sdp.sdp.length > 0 &&
    sdp.sdp.length <= MAX_SDP_LENGTH
  );
}

function isValidIceCandidate(candidate) {
  return (
    candidate &&
    typeof candidate === 'object' &&
    typeof candidate.candidate === 'string' &&
    candidate.candidate.length <= MAX_CANDIDATE_LENGTH
  );
}

// Limpeza periódica do histórico de rate-limit para evitar crescimento em memória
const rateLimitCleanup = setInterval(() => {
  const now = Date.now();
  for (const [ip, list] of joinAttemptsByIp.entries()) {
    const recent = list.filter((ts) => now - ts < JOIN_RATE_LIMIT_WINDOW_MS);
    if (recent.length === 0) {
      joinAttemptsByIp.delete(ip);
    } else {
      joinAttemptsByIp.set(ip, recent);
    }
  }
}, 5 * 60 * 1000);
rateLimitCleanup.unref();

// ============================================================================
// Rotas HTTP
// ============================================================================

// Health check mínimo (não expõe contagem de salas/participantes para terceiros)
app.get('/health', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    status: 'ok',
    uptime: Math.round(process.uptime())
  });
});

app.get('/ice-config', (_req, res) => {
  res.setHeader('Cache-Control', 'no-store');
  res.json({
    iceServers,
    requiresGlobalAccessPin: Boolean(GLOBAL_ACCESS_PIN)
  });
});

// Serve o cliente PWA diretamente em testes locais ou deploy único (SERVE_CLIENT=true)
const clientDir = path.resolve(__dirname, '..', 'client');
if (SERVE_CLIENT && fs.existsSync(clientDir)) {
  app.use(
    express.static(clientDir, {
      setHeaders: (res, filePath) => {
        if (/\.(html|js|css|json)$/i.test(filePath)) {
          res.setHeader('Cache-Control', 'no-cache');
        }
      }
    })
  );
  app.get('/', (_req, res) => {
    res.sendFile(path.join(clientDir, 'index.html'));
  });
}

// ============================================================================
// Middleware de Conexão Socket.io (limite por IP)
// ============================================================================

io.use((socket, next) => {
  const ip = getClientIp(socket);
  const current = connectionsByIp.get(ip) || 0;
  if (current >= MAX_CONNECTIONS_PER_IP) {
    return next(new Error('Limite de conexões simultâneas atingido para esta rede.'));
  }
  connectionsByIp.set(ip, current + 1);
  socket.data.clientIp = ip;
  return next();
});

// ============================================================================
// Eventos de Sinalização (Socket.io)
// ============================================================================

io.on('connection', (socket) => {
  if (!socket.recovered) {
    socket.data.roomPin = null;
    socket.data.name = null;
  } else {
    // Sessão recuperada pelo connectionStateRecovery: cancela a remoção pendente da sala
    const pending = pendingDisconnects.get(socket.id);
    if (pending) {
      clearTimeout(pending);
      pendingDisconnects.delete(socket.id);
    }
    const recoveredPin = socket.data.roomPin;
    if (recoveredPin) {
      const members = rooms.get(recoveredPin);
      const participant = members ? members.get(socket.id) : null;
      if (participant) {
        participant.presence = 'active';
        io.to(recoveredPin).emit('peer-presence', {
          peerId: socket.id,
          presence: 'active'
        });
        io.to(recoveredPin).emit('room-users', {
          pin: recoveredPin,
          users: serializeRoomUsers(recoveredPin)
        });
        console.log(`[SALA ${recoveredPin}] ~ ${participant.name} recuperou sessão sem cair`);
      }
    }
  }
  const allowSignal = createSignalRateLimiter();

  /**
   * Entrada em uma sala via Código da Sala (PIN) dinâmico.
   * payload: { name, pin, accessCode? }
   */
  socket.on('join-room', (payload = {}, ack) => {
    const respond = typeof ack === 'function' ? ack : () => {};

    if (isJoinRateLimited(socket.data.clientIp)) {
      return respond({
        ok: false,
        error: 'Muitas tentativas em sequência. Aguarde 1 minuto e tente novamente.'
      });
    }

    const name = sanitizeName(payload.name);
    const pin = normalizePin(payload.pin);
    const accessCode = normalizePin(payload.accessCode || '');

    if (!name || name.length < 2) {
      return respond({
        ok: false,
        error: 'Informe seu Nome ou Função (mínimo 2 caracteres).'
      });
    }

    if (!pin || pin.length < 3 || pin.length > 24) {
      return respond({
        ok: false,
        error: 'O Código da Sala (PIN) deve ter entre 3 e 24 letras ou números.'
      });
    }

    // Se GLOBAL_ACCESS_PIN estiver configurado no servidor (.env), valida em tempo constante
    if (GLOBAL_ACCESS_PIN && !timingSafeEqualString(accessCode, GLOBAL_ACCESS_PIN)) {
      return respond({
        ok: false,
        error: 'Código de acesso global inválido para este servidor.',
        code: 'INVALID_ACCESS_PIN'
      });
    }

    // Caso o mesmo socket já esteja em outra sala (ou em reconexão), sai antes
    if (socket.data.roomPin) {
      leaveCurrentRoom(socket, 'rejoin');
    }

    let members = rooms.get(pin);
    if (!members) {
      if (rooms.size >= MAX_ACTIVE_ROOMS) {
        return respond({
          ok: false,
          error: 'Limite de salas ativas atingido neste servidor. Tente novamente mais tarde.'
        });
      }
      members = new Map();
      rooms.set(pin, members);
    }

    if (members.size >= MAX_ROOM_PARTICIPANTS) {
      return respond({
        ok: false,
        error: `Sala cheia (limite de ${MAX_ROOM_PARTICIPANTS} operadores por sala em malha P2P).`
      });
    }

    const existingPeers = Array.from(members.values()).map((member) => ({
      id: member.id,
      name: member.name,
      role: member.role,
      isSpeaking: member.isSpeaking
    }));

    const participant = {
      id: socket.id,
      name,
      role: name,
      isSpeaking: false,
      presence: 'active',
      joinedAt: new Date().toISOString()
    };

    members.set(socket.id, participant);
    socket.join(pin);
    socket.data.roomPin = pin;
    socket.data.name = name;

    // Avisa os demais operadores na sala sobre a chegada de um novo peer
    socket.to(pin).emit('peer-joined', {
      peer: {
        id: participant.id,
        name: participant.name,
        role: participant.role,
        isSpeaking: false
      }
    });

    const users = serializeRoomUsers(pin);
    io.to(pin).emit('room-users', { pin, users });

    console.log(`[SALA ${pin}] + ${name} | Total: ${members.size}`);

    return respond({
      ok: true,
      selfId: socket.id,
      pin,
      existingPeers,
      users,
      iceServers
    });
  });

  /**
   * Encaminha SDP Offer para um peer específico da mesma sala.
   */
  socket.on('webrtc-offer', (payload = {}) => {
    if (!allowSignal()) return;
    const { targetId, sdp } = payload;
    if (!isValidSdp(sdp) || !isSameRoom(socket, targetId)) return;

    io.to(targetId).emit('webrtc-offer', {
      fromId: socket.id,
      sdp
    });
  });

  /**
   * Encaminha SDP Answer para um peer específico da mesma sala.
   */
  socket.on('webrtc-answer', (payload = {}) => {
    if (!allowSignal()) return;
    const { targetId, sdp } = payload;
    if (!isValidSdp(sdp) || !isSameRoom(socket, targetId)) return;

    io.to(targetId).emit('webrtc-answer', {
      fromId: socket.id,
      sdp
    });
  });

  /**
   * Encaminha ICE Candidate para um peer específico da mesma sala.
   */
  socket.on('webrtc-ice-candidate', (payload = {}) => {
    if (!allowSignal()) return;
    const { targetId, candidate } = payload;
    if (!isValidIceCandidate(candidate) || !isSameRoom(socket, targetId)) return;

    io.to(targetId).emit('webrtc-ice-candidate', {
      fromId: socket.id,
      candidate
    });
  });

  /**
   * Atualiza o status de transmissão (PTT / Mãos Livres) em full-duplex.
   */
  socket.on('speaking-state', (payload = {}) => {
    if (!allowSignal()) return;
    const roomPin = socket.data.roomPin;
    if (!roomPin) return;

    const members = rooms.get(roomPin);
    const participant = members ? members.get(socket.id) : null;
    if (!participant) return;

    const speaking = Boolean(payload.speaking);
    if (participant.isSpeaking === speaking) return;

    participant.isSpeaking = speaking;

    io.to(roomPin).emit('peer-speaking', {
      peerId: socket.id,
      name: participant.name,
      speaking
    });
  });

  /**
   * Atualiza presença do operador (ex.: 'active' ou 'background' quando foi ao WhatsApp).
   */
  socket.on('presence-state', (payload = {}) => {
    if (!allowSignal()) return;
    const roomPin = socket.data.roomPin;
    if (!roomPin) return;

    const members = rooms.get(roomPin);
    const participant = members ? members.get(socket.id) : null;
    if (!participant) return;

    const allowed = ['active', 'background', 'paused'];
    const status = allowed.includes(payload.status) ? payload.status : 'active';
    if (participant.presence === status) return;

    participant.presence = status;
    io.to(roomPin).emit('peer-presence', {
      peerId: socket.id,
      presence: status
    });
  });

  /**
   * Heartbeat em tempo real: mantém a conexão WebSocket viva em redes móveis/NAT,
   * confirma se o operador ainda está na sala e devolve a lista atualizada da equipe.
   */
  socket.on('heartbeat', (_payload, ack) => {
    const respond = typeof ack === 'function' ? ack : () => {};
    const roomPin = socket.data.roomPin;
    if (!roomPin) {
      return respond({ ok: true, inRoom: false, serverTime: Date.now(), users: [] });
    }
    const members = rooms.get(roomPin);
    const inRoom = Boolean(members && members.has(socket.id));
    return respond({
      ok: true,
      inRoom,
      serverTime: Date.now(),
      users: inRoom ? serializeRoomUsers(roomPin) : []
    });
  });

  socket.on('leave-room', () => {
    const pending = pendingDisconnects.get(socket.id);
    if (pending) {
      clearTimeout(pending);
      pendingDisconnects.delete(socket.id);
    }
    const prevPin = socket.data.roomPin;
    const prevName = socket.data.name;
    leaveCurrentRoom(socket, 'leave');
    if (prevPin) {
      console.log(`[SALA ${prevPin}] - ${prevName || 'operador'} saiu`);
    }
  });

  socket.on('disconnect', (reason) => {
    const ip = socket.data.clientIp;
    if (ip) {
      const nextCount = (connectionsByIp.get(ip) || 1) - 1;
      if (nextCount <= 0) {
        connectionsByIp.delete(ip);
      } else {
        connectionsByIp.set(ip, nextCount);
      }
    }

    const prevPin = socket.data.roomPin;
    const prevName = socket.data.name;
    if (!prevPin) return;

    // Saída explícita remove da sala imediatamente
    const isExplicit =
      reason === 'client namespace disconnect' || reason === 'server namespace disconnect';
    if (isExplicit) {
      const pending = pendingDisconnects.get(socket.id);
      if (pending) {
        clearTimeout(pending);
        pendingDisconnects.delete(socket.id);
      }
      leaveCurrentRoom(socket, reason || 'disconnect');
      console.log(`[SALA ${prevPin}] - ${prevName || 'operador'} desconectou (${reason})`);
      return;
    }

    // Queda transitória de rede: mantém na sala por 15s para permitir connectionStateRecovery sem cortar o WebRTC
    const members = rooms.get(prevPin);
    const participant = members ? members.get(socket.id) : null;
    if (participant) {
      participant.presence = 'reconnecting';
      if (participant.isSpeaking) {
        participant.isSpeaking = false;
        io.to(prevPin).emit('peer-speaking', {
          peerId: socket.id,
          name: participant.name,
          speaking: false
        });
      }
      io.to(prevPin).emit('peer-presence', {
        peerId: socket.id,
        presence: 'reconnecting'
      });
    }

    const existingTimer = pendingDisconnects.get(socket.id);
    if (existingTimer) clearTimeout(existingTimer);

    const timer = setTimeout(() => {
      pendingDisconnects.delete(socket.id);
      leaveCurrentRoom(socket, reason || 'disconnect');
      console.log(`[SALA ${prevPin}] - ${prevName || 'operador'} desconectou (${reason})`);
    }, DISCONNECT_GRACE_MS);
    if (typeof timer.unref === 'function') timer.unref();
    pendingDisconnects.set(socket.id, timer);
  });
});

// Inicia o servidor apenas quando executado diretamente (permite importação em testes)
if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log('====================================================');
    console.log(` Backstage Intercom — Servidor de Sinalização`);
    console.log(` Porta HTTP/WS : ${PORT}`);
    console.log(` Ambiente      : ${IS_PROD ? 'production' : 'development'}`);
    console.log(` CORS          : ${Array.isArray(corsOrigin) ? corsOrigin.join(', ') : corsOrigin}`);
    console.log(` Acesso Global : ${GLOBAL_ACCESS_PIN ? 'Protegido por GLOBAL_ACCESS_PIN' : 'PIN dinâmico por sala'}`);
    console.log(` Servir Client : ${SERVE_CLIENT && fs.existsSync(clientDir) ? `Sim (${clientDir})` : 'Não'}`);
    console.log(` Health Check  : http://localhost:${PORT}/health`);
    if (IS_PROD && corsOrigin === '*') {
      console.warn(' [AVISO SEGURANÇA] CORS_ORIGIN está como "*". Em deploy separado, defina a URL exata da Vercel.');
    }
    console.log('====================================================');
  });
}

module.exports = {
  app,
  server,
  io,
  rooms,
  normalizePin,
  sanitizeName,
  timingSafeEqualString
};
