/**
 * Servidor de Sinalização WebRTC — Backstage Intercom (Push-to-Talk)
 *
 * Responsabilidades:
 * 1. Gerenciar salas dinâmicas identificadas por PIN em memória (sem banco de dados).
 * 2. Validar opcionalmente um PIN global de acesso (GLOBAL_ACCESS_PIN).
 * 3. Encaminhar mensagens de sinalização WebRTC (offer, answer, ice-candidate)
 *    exclusivamente entre participantes da mesma sala.
 * 4. Propagar o estado de transmissão (quem está falando) em modo full-duplex.
 * 5. Opcionalmente servir o frontend PWA (../client) para testes locais/túneis.
 */

require('dotenv').config();

const path = require('path');
const fs = require('fs');
const http = require('http');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');

const PORT = Number(process.env.PORT) || 3000;
const GLOBAL_ACCESS_PIN = (process.env.GLOBAL_ACCESS_PIN || '').trim().toUpperCase();
const SERVE_CLIENT = (process.env.SERVE_CLIENT || 'true').toLowerCase() !== 'false';
const MAX_ROOM_PARTICIPANTS = 12; // Limite seguro para topologia malha P2P em celulares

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

const iceServers = loadIceServers();
const corsOrigin = parseCorsOrigin();

const app = express();
app.disable('x-powered-by');
app.use(
  cors({
    origin: corsOrigin,
    methods: ['GET', 'POST']
  })
);
app.use(express.json());

const server = http.createServer(app);

const io = new Server(server, {
  cors: {
    origin: corsOrigin,
    methods: ['GET', 'POST']
  },
  // Heartbeat rápido para detectar desconexões em redes móveis de eventos ao vivo
  pingInterval: 10000,
  pingTimeout: 5000,
  transports: ['websocket', 'polling']
});

/**
 * Mapa em memória de salas ativas:
 * roomPin (string) -> Map<socketId (string), Participant>
 *
 * Participant = {
 *   id: string,
 *   name: string,
 *   role: string,
 *   isSpeaking: boolean,
 *   joinedAt: string
 * }
 */
const rooms = new Map();

function sanitizeName(value) {
  if (typeof value !== 'string') return '';
  return value.replace(/\s+/g, ' ').trim().slice(0, 40);
}

function normalizePin(value) {
  if (typeof value !== 'string') return '';
  return value.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
}

function getTotalParticipants() {
  let total = 0;
  for (const members of rooms.values()) {
    total += members.size;
  }
  return total;
}

function serializeRoomUsers(roomPin) {
  const members = rooms.get(roomPin);
  if (!members) return [];
  return Array.from(members.values()).map((member) => ({
    id: member.id,
    name: member.name,
    role: member.role,
    isSpeaking: member.isSpeaking,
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

// ============================================================================
// Rotas HTTP
// ============================================================================

app.get('/health', (_req, res) => {
  res.json({
    status: 'ok',
    uptime: Math.round(process.uptime()),
    activeRooms: rooms.size,
    totalParticipants: getTotalParticipants(),
    requiresGlobalAccessPin: Boolean(GLOBAL_ACCESS_PIN),
    maxRoomParticipants: MAX_ROOM_PARTICIPANTS
  });
});

app.get('/ice-config', (_req, res) => {
  res.json({
    iceServers,
    requiresGlobalAccessPin: Boolean(GLOBAL_ACCESS_PIN)
  });
});

// Serve o cliente PWA diretamente em testes locais (SERVE_CLIENT=true)
const clientDir = path.resolve(__dirname, '..', 'client');
if (SERVE_CLIENT && fs.existsSync(clientDir)) {
  app.use(express.static(clientDir));
  app.get('/', (_req, res) => {
    res.sendFile(path.join(clientDir, 'index.html'));
  });
}

// ============================================================================
// Eventos de Sinalização (Socket.io)
// ============================================================================

io.on('connection', (socket) => {
  socket.data.roomPin = null;
  socket.data.name = null;

  /**
   * Entrada em uma sala via Código da Sala (PIN) dinâmico.
   * payload: { name, pin, accessCode? }
   */
  socket.on('join-room', (payload = {}, ack) => {
    const respond = typeof ack === 'function' ? ack : () => {};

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

    // Se GLOBAL_ACCESS_PIN estiver configurado no servidor (.env), valida o acesso
    if (GLOBAL_ACCESS_PIN && accessCode !== GLOBAL_ACCESS_PIN) {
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

    console.log(`[SALA ${pin}] + ${name} (${socket.id}) | Total: ${members.size}`);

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
    const { targetId, sdp } = payload;
    if (!sdp || !isSameRoom(socket, targetId)) return;

    io.to(targetId).emit('webrtc-offer', {
      fromId: socket.id,
      sdp
    });
  });

  /**
   * Encaminha SDP Answer para um peer específico da mesma sala.
   */
  socket.on('webrtc-answer', (payload = {}) => {
    const { targetId, sdp } = payload;
    if (!sdp || !isSameRoom(socket, targetId)) return;

    io.to(targetId).emit('webrtc-answer', {
      fromId: socket.id,
      sdp
    });
  });

  /**
   * Encaminha ICE Candidate para um peer específico da mesma sala.
   */
  socket.on('webrtc-ice-candidate', (payload = {}) => {
    const { targetId, candidate } = payload;
    if (!candidate || !isSameRoom(socket, targetId)) return;

    io.to(targetId).emit('webrtc-ice-candidate', {
      fromId: socket.id,
      candidate
    });
  });

  /**
   * Atualiza o status de transmissão (PTT / Mãos Livres) em full-duplex.
   */
  socket.on('speaking-state', (payload = {}) => {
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

  socket.on('leave-room', () => {
    const prevPin = socket.data.roomPin;
    const prevName = socket.data.name;
    leaveCurrentRoom(socket, 'leave');
    if (prevPin) {
      console.log(`[SALA ${prevPin}] - ${prevName || socket.id} saiu`);
    }
  });

  socket.on('disconnect', (reason) => {
    const prevPin = socket.data.roomPin;
    const prevName = socket.data.name;
    leaveCurrentRoom(socket, reason || 'disconnect');
    if (prevPin) {
      console.log(`[SALA ${prevPin}] - ${prevName || socket.id} desconectou (${reason})`);
    }
  });
});

// Inicia o servidor apenas quando executado diretamente (permite importação em testes)
if (require.main === module) {
  server.listen(PORT, '0.0.0.0', () => {
    console.log('====================================================');
    console.log(` Backstage Intercom — Servidor de Sinalização`);
    console.log(` Porta HTTP/WS : ${PORT}`);
    console.log(` CORS          : ${Array.isArray(corsOrigin) ? corsOrigin.join(', ') : corsOrigin}`);
    console.log(` Acesso Global : ${GLOBAL_ACCESS_PIN ? 'Protegido por GLOBAL_ACCESS_PIN' : 'PIN dinâmico por sala'}`);
    console.log(` Servir Client : ${SERVE_CLIENT && fs.existsSync(clientDir) ? `Sim (${clientDir})` : 'Não'}`);
    console.log(` Health Check  : http://localhost:${PORT}/health`);
    console.log('====================================================');
  });
}

module.exports = {
  app,
  server,
  io,
  rooms,
  normalizePin,
  sanitizeName
};
