/**
 * Motor WebRTC P2P Mesh (Full-Duplex com Microfone Sob Demanda) — Backstage Intercom
 *
 * Por que microfone sob demanda?
 * Manter uma faixa ativa de getUserMedia o tempo todo (mesmo com track.enabled = false)
 * faz Android e iOS manterem o celular em "modo ligação", bloqueando gravação de vídeo
 * na câmera e áudios no WhatsApp.
 *
 * Solução aplicada:
 * - Ao entrar na sala, negociamos transceivers de áudio 'sendrecv' SEM capturar o microfone.
 *   O operador ouve toda a equipe normalmente, com o microfone do celular 100% livre.
 * - Ao pressionar PTT (ou travar Mãos Livres), capturamos o microfone, passamos pela cadeia
 *   Modo Rádio (voice-processor.js) e injetamos a faixa via sender.replaceTrack(track),
 *   sem renegociação SDP.
 * - Ao soltar o PTT, aplicamos fade-out anti-clique (15 ms), fazemos replaceTrack(null),
 *   limpamos o grafo Web Audio e chamamos rawTrack.stop() — liberando totalmente o hardware
 *   do microfone para câmera, WhatsApp e outros apps.
 */
class WebRTCMesh {
  constructor({
    iceServers,
    audioContainer,
    onSignal,
    onPeerStateChange,
    onAudioPlaybackBlocked,
    onMicReleased,
    onMicLost,
    audioContext = null,
    radioMode = true
  }) {
    this.iceServers = Array.isArray(iceServers) && iceServers.length > 0
      ? iceServers
      : [{ urls: 'stun:stun.l.google.com:19302' }];
    this.audioContainer = audioContainer;
    this.onSignal = onSignal;
    this.onPeerStateChange = onPeerStateChange;
    this.onAudioPlaybackBlocked = onAudioPlaybackBlocked;
    this.onMicReleased = typeof onMicReleased === 'function' ? onMicReleased : () => {};
    // Chamado quando o sistema encerra o microfone sem o usuário pedir (ligação, outro app, fone Bluetooth)
    this.onMicLost = typeof onMicLost === 'function' ? onMicLost : () => {};
    this.releasingMic = false;

    this.selfId = null;
    this.wantTransmit = false;
    this.transmitting = false;
    this.txSessionId = 0;
    this.releaseTimer = null;

    // Só existem enquanto o operador está falando (ou durante os ~110ms do fade-out).
    // Fora da fala ficam null e o microfone físico fica 100% desligado.
    this.rawStream = null;
    this.localStream = null;
    this.voiceProcessor = null;
    this.audioContext = audioContext;
    this.radioMode = radioMode !== false;

    /**
     * Map<peerId, {
     *   pc: RTCPeerConnection,
     *   audioSender: RTCRtpSender | null,
     *   audioEl: HTMLAudioElement | null,
     *   pendingCandidates: RTCIceCandidateInit[],
     *   restartTimer: number | null,
     *   restartAttempts: number
     * }>
     */
    this.peers = new Map();
    this.maxRestartAttempts = 3;
  }

  setSelfId(selfId) {
    this.selfId = selfId;
  }

  setAudioContext(audioContext) {
    this.audioContext = audioContext;
  }

  setIceServers(iceServers) {
    if (Array.isArray(iceServers) && iceServers.length > 0) {
      this.iceServers = iceServers;
    }
  }

  /**
   * Captura o microfone sob demanda, passa pelo Modo Rádio e injeta nos peers ativos.
   * Retorna { active, rawStream?, canceled?, permissionPrompted? }.
   */
  async setTransmit(enabled) {
    const shouldTransmit = Boolean(enabled);

    if (shouldTransmit) {
      this.wantTransmit = true;

      // Se o operador apertou de novo durante o fade-out (~110ms), cancela o desligamento
      // e reabre imediatamente sem precisar chamar getUserMedia outra vez.
      if (this.releaseTimer) {
        clearTimeout(this.releaseTimer);
        this.releaseTimer = null;
      }

      if (this.localStream) {
        this.transmitting = true;
        if (this.voiceProcessor) {
          this.voiceProcessor.setTransmit(true);
        } else {
          this.localStream.getAudioTracks().forEach((t) => {
            t.enabled = true;
          });
        }
        await this._replaceTrackOnAllPeers(this.localStream.getAudioTracks()[0] || null);
        return { active: true, rawStream: this.rawStream };
      }

      const sessionId = ++this.txSessionId;
      const startedAt = Date.now();

      if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
        this.wantTransmit = false;
        const error = new Error(
          'Seu navegador não liberou o microfone. Verifique se está acessando via HTTPS.'
        );
        error.code = 'MEDIA_UNAVAILABLE';
        throw error;
      }

      const constraints = {
        audio: {
          echoCancellation: true,
          noiseSuppression: true,
          autoGainControl: true,
          channelCount: 1
        },
        video: false
      };

      const rawStream = await navigator.mediaDevices.getUserMedia(constraints);
      const elapsedMs = Date.now() - startedAt;

      // Se o usuário soltou o botão (ou saiu da sala) enquanto getUserMedia abria
      // (por exemplo, enquanto tocava em "Permitir" no pop-up do navegador),
      // encerra a faixa imediatamente para nunca deixar o microfone preso.
      if (!this.wantTransmit || sessionId !== this.txSessionId) {
        this._stopStream(rawStream);
        return {
          active: false,
          canceled: true,
          permissionPrompted: elapsedMs > 650
        };
      }

      this.rawStream = rawStream;

      // Se o Android/iOS tirar o microfone do app, a faixa dispara 'ended'.
      // Sem isso a tela continuaria mostrando "TRANSMITINDO" sem áudio nenhum.
      const onTrackEnded = () => {
        if (this.rawStream !== rawStream || this.releasingMic) return;
        this._handleMicLost();
      };
      rawStream.getAudioTracks().forEach((track) => {
        if (typeof track.addEventListener === 'function') {
          track.addEventListener('ended', onTrackEnded);
        }
      });

      // Monta cadeia Modo Rádio (EQ + compressor) sobre a captura fresca
      try {
        if (typeof window !== 'undefined' && typeof window.createProcessedAudioStream === 'function') {
          this.voiceProcessor = window.createProcessedAudioStream(rawStream, {
            audioContext: this.audioContext,
            radioMode: this.radioMode
          });
          this.localStream = this.voiceProcessor.stream;
        } else {
          throw new Error('voice-processor.js indisponível');
        }
      } catch (err) {
        console.warn('[Áudio] Modo Rádio indisponível, usando áudio cru:', err);
        this.voiceProcessor = null;
        this.localStream = rawStream;
      }

      const activeTrack = this.localStream.getAudioTracks()[0] || null;

      // Injeta a faixa de voz em todos os peers sem renegociar SDP
      await this._replaceTrackOnAllPeers(activeTrack);

      // Checa novamente após o await de replaceTrack
      if (!this.wantTransmit || sessionId !== this.txSessionId) {
        await this._releaseMicNow();
        return { active: false, canceled: true };
      }

      this.transmitting = true;
      if (this.voiceProcessor) {
        this.voiceProcessor.setTransmit(true);
      } else if (activeTrack) {
        activeTrack.enabled = true;
      }

      return { active: true, rawStream: this.rawStream };
    }

    // ---- Fechamento de transmissão (libera hardware do microfone) ----
    this.wantTransmit = false;
    this.txSessionId += 1; // Cancela qualquer getUserMedia em andamento
    this.transmitting = false;

    if (this.voiceProcessor) {
      // Fade-out suave de 15ms para evitar clique no áudio
      this.voiceProcessor.setTransmit(false);
      if (!this.releaseTimer) {
        this.releaseTimer = setTimeout(() => {
          this.releaseTimer = null;
          if (!this.wantTransmit) {
            this._releaseMicNow();
          }
        }, 110);
      }
    } else if (this.rawStream || this.localStream) {
      await this._releaseMicNow();
    }

    return { active: false };
  }

  /**
   * Desconecta a faixa dos peers, limpa o grafo Web Audio e encerra a captura
   * física do microfone (rawTrack.stop()), liberando câmera e WhatsApp no celular.
   */
  /**
   * O sistema encerrou o microfone por conta própria. Limpa tudo (para não deixar
   * grafo de áudio e faixas pendurados) e avisa a interface, que decide reabrir ou avisar.
   */
  async _handleMicLost() {
    this.wantTransmit = false;
    this.txSessionId += 1;
    await this._releaseMicNow();
    this.onMicLost();
  }

  async _releaseMicNow() {
    this.releasingMic = true;
    if (this.releaseTimer) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }

    this.transmitting = false;

    await this._replaceTrackOnAllPeers(null);

    if (this.voiceProcessor) {
      this.voiceProcessor.cleanup();
      this.voiceProcessor = null;
    }

    if (this.localStream && this.localStream !== this.rawStream) {
      this._stopStream(this.localStream);
    }
    if (this.rawStream) {
      this._stopStream(this.rawStream);
    }

    this.localStream = null;
    this.rawStream = null;
    this.releasingMic = false;
    this.onMicReleased();
  }

  _stopStream(stream) {
    if (!stream || typeof stream.getTracks !== 'function') return;
    stream.getTracks().forEach((track) => {
      try {
        track.stop();
      } catch (_err) {
        // Ignora
      }
    });
  }

  async _replaceTrackOnAllPeers(track) {
    const tasks = [];
    for (const entry of this.peers.values()) {
      const sender = this._resolveAudioSender(entry);
      if (sender && typeof sender.replaceTrack === 'function') {
        tasks.push(
          sender.replaceTrack(track).catch((err) => {
            console.warn('[WebRTC] replaceTrack falhou:', err);
          })
        );
      }
    }
    await Promise.all(tasks);
  }

  _resolveAudioSender(entry) {
    if (entry.audioSender) return entry.audioSender;
    if (typeof entry.pc.getTransceivers === 'function') {
      const t = entry.pc.getTransceivers().find(
        (tr) =>
          (tr.receiver && tr.receiver.track && tr.receiver.track.kind === 'audio') ||
          (tr.sender && tr.sender.track && tr.sender.track.kind === 'audio')
      );
      if (t && t.sender) {
        entry.audioSender = t.sender;
        return t.sender;
      }
    }
    if (typeof entry.pc.getSenders === 'function') {
      const s = entry.pc.getSenders().find((sd) => !sd.track || sd.track.kind === 'audio');
      if (s) {
        entry.audioSender = s;
        return s;
      }
    }
    return null;
  }

  /** Alterna entre Modo Rádio (EQ + compressor) e Áudio Limpo (ao vivo ou para a próxima fala). */
  setRadioMode(enabled) {
    this.radioMode = Boolean(enabled);
    if (this.voiceProcessor) {
      this.voiceProcessor.setRadioMode(this.radioMode);
    }
    return typeof window !== 'undefined' && typeof window.createProcessedAudioStream === 'function';
  }

  /** Retoma o AudioContext se estiver ativo em uma transmissão. */
  resumeAudio() {
    if (this.voiceProcessor) {
      return this.voiceProcessor.resume();
    }
    return Promise.resolve(true);
  }

  /**
   * Cria (ou retorna existente) a conexão RTCPeerConnection para um colega.
   * Usa transceiver 'sendrecv' sem exigir microfone aberto na entrada.
   */
  async ensurePeerConnection(peerId, isInitiator = false) {
    if (!peerId || peerId === this.selfId) return null;

    if (this.peers.has(peerId)) {
      return this.peers.get(peerId);
    }

    const pc = new RTCPeerConnection({
      iceServers: this.iceServers,
      iceCandidatePoolSize: 4
    });

    const entry = {
      pc,
      audioSender: null,
      audioEl: null,
      pendingCandidates: [],
      restartTimer: null,
      restartAttempts: 0
    };

    this.peers.set(peerId, entry);
    this._emitPeerState(peerId, 'connecting');

    if (isInitiator) {
      const currentTrack = this.localStream ? this.localStream.getAudioTracks()[0] : null;
      if (typeof pc.addTransceiver === 'function') {
        const transceiver = currentTrack
          ? pc.addTransceiver(currentTrack, { direction: 'sendrecv', streams: [this.localStream] })
          : pc.addTransceiver('audio', { direction: 'sendrecv' });
        entry.audioSender = transceiver.sender;
      } else if (currentTrack) {
        entry.audioSender = pc.addTrack(currentTrack, this.localStream);
      }
    }

    pc.onicecandidate = (event) => {
      if (event.candidate) {
        this.onSignal('webrtc-ice-candidate', {
          targetId: peerId,
          candidate: event.candidate
        });
      }
    };

    pc.ontrack = (event) => {
      if (!event.track || event.track.kind !== 'audio') return;
      // Com addTransceiver('audio') sem MediaStream, event.streams pode vir vazio:
      // criamos MediaStream([event.track]) para garantir reprodução em 100% dos navegadores.
      const remoteStream =
        (event.streams && event.streams[0]) || new MediaStream([event.track]);
      this._attachRemoteAudio(peerId, entry, remoteStream);
    };

    pc.oniceconnectionstatechange = () => {
      this._handleConnectionState(peerId, entry);
    };

    pc.onconnectionstatechange = () => {
      this._handleConnectionState(peerId, entry);
    };

    if (isInitiator) {
      await this._createAndSendOffer(peerId, entry, false);
    }

    return entry;
  }

  async _createAndSendOffer(peerId, entry, iceRestart = false) {
    try {
      const offer = await entry.pc.createOffer({
        offerToReceiveAudio: true,
        iceRestart
      });

      const optimizedOffer = {
        type: offer.type,
        sdp: this._preferLowLatencyVoice(offer.sdp)
      };

      await entry.pc.setLocalDescription(optimizedOffer);
      this.onSignal('webrtc-offer', {
        targetId: peerId,
        sdp: entry.pc.localDescription
      });
    } catch (err) {
      console.warn(`[WebRTC] Falha ao criar offer para ${peerId}:`, err);
    }
  }

  _preferLowLatencyVoice(sdp) {
    if (!sdp || typeof sdp !== 'string') return sdp;
    return sdp.replace(
      /a=fmtp:(\d+) (.*minptime=\d+.*)/g,
      (_match, pt, params) => {
        let updated = params;
        if (!updated.includes('useinbandfec=')) updated += ';useinbandfec=1';
        if (!updated.includes('usedtx=')) updated += ';usedtx=0';
        if (!updated.includes('maxaveragebitrate=')) updated += ';maxaveragebitrate=32000';
        return `a=fmtp:${pt} ${updated}`;
      }
    );
  }

  async handleOffer(fromId, sdp) {
    if (!fromId || !sdp) return;

    const entry = await this.ensurePeerConnection(fromId, false);
    if (!entry) return;

    const { pc } = entry;

    try {
      if (pc.signalingState !== 'stable') {
        const isPolite = this.selfId && this.selfId > fromId;
        if (!isPolite) {
          return;
        }
        await Promise.all([
          pc.setLocalDescription({ type: 'rollback' }),
          pc.setRemoteDescription(new RTCSessionDescription(sdp))
        ]);
      } else {
        await pc.setRemoteDescription(new RTCSessionDescription(sdp));
      }

      // Garante direção sendrecv no transceiver criado pela offer recebida,
      // permitindo injetar voz depois via replaceTrack() sem renegociar SDP.
      if (typeof pc.getTransceivers === 'function') {
        const audioTransceiver =
          pc.getTransceivers().find(
            (t) =>
              (t.receiver && t.receiver.track && t.receiver.track.kind === 'audio') ||
              (t.sender && t.sender.track && t.sender.track.kind === 'audio')
          ) || pc.getTransceivers()[0];

        if (audioTransceiver) {
          audioTransceiver.direction = 'sendrecv';
          entry.audioSender = audioTransceiver.sender;
          const currentTrack = this.localStream ? this.localStream.getAudioTracks()[0] : null;
          if (currentTrack && typeof audioTransceiver.sender.replaceTrack === 'function') {
            await audioTransceiver.sender.replaceTrack(currentTrack);
          }
        }
      }

      await this._flushPendingCandidates(entry);

      const answer = await pc.createAnswer();
      await pc.setLocalDescription(answer);

      this.onSignal('webrtc-answer', {
        targetId: fromId,
        sdp: pc.localDescription
      });
    } catch (err) {
      console.warn(`[WebRTC] Falha ao processar offer de ${fromId}:`, err);
    }
  }

  async handleAnswer(fromId, sdp) {
    const entry = this.peers.get(fromId);
    if (!entry || !sdp) return;

    try {
      if (entry.pc.signalingState === 'have-local-offer') {
        await entry.pc.setRemoteDescription(new RTCSessionDescription(sdp));
        await this._flushPendingCandidates(entry);
      }
    } catch (err) {
      console.warn(`[WebRTC] Falha ao processar answer de ${fromId}:`, err);
    }
  }

  async handleIceCandidate(fromId, candidate) {
    if (!fromId || !candidate) return;

    const entry = await this.ensurePeerConnection(fromId, false);
    if (!entry) return;

    if (!entry.pc.remoteDescription || !entry.pc.remoteDescription.type) {
      entry.pendingCandidates.push(candidate);
      return;
    }

    try {
      await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
    } catch (err) {
      console.warn(`[WebRTC] Falha ao adicionar ICE candidate de ${fromId}:`, err);
    }
  }

  async _flushPendingCandidates(entry) {
    if (!entry.pendingCandidates.length) return;
    const queue = entry.pendingCandidates.splice(0, entry.pendingCandidates.length);
    for (const candidate of queue) {
      try {
        await entry.pc.addIceCandidate(new RTCIceCandidate(candidate));
      } catch (err) {
        console.warn('[WebRTC] Candidato enfileirado rejeitado:', err);
      }
    }
  }

  _attachRemoteAudio(peerId, entry, stream) {
    let audioEl = entry.audioEl;
    if (!audioEl) {
      audioEl = document.createElement('audio');
      audioEl.autoplay = true;
      audioEl.playsInline = true;
      audioEl.setAttribute('playsinline', '');
      audioEl.setAttribute('webkit-playsinline', '');
      audioEl.dataset.peerId = peerId;
      audioEl.volume = 1;
      entry.audioEl = audioEl;

      if (this.audioContainer) {
        this.audioContainer.appendChild(audioEl);
      }
    }

    if (audioEl.srcObject !== stream) {
      audioEl.srcObject = stream;
    }

    const playPromise = audioEl.play();
    if (playPromise && typeof playPromise.catch === 'function') {
      playPromise.catch((err) => {
        if (err && err.name === 'NotAllowedError') {
          if (typeof this.onAudioPlaybackBlocked === 'function') {
            this.onAudioPlaybackBlocked(true);
          }
        }
      });
    }
  }

  async retryAllAudioPlayback() {
    let blocked = false;
    for (const entry of this.peers.values()) {
      if (!entry.audioEl) continue;
      try {
        await entry.audioEl.play();
      } catch (_err) {
        blocked = true;
      }
    }
    if (typeof this.onAudioPlaybackBlocked === 'function') {
      this.onAudioPlaybackBlocked(blocked);
    }
    return !blocked;
  }

  _handleConnectionState(peerId, entry) {
    const iceState = entry.pc.iceConnectionState;
    const connState = entry.pc.connectionState;

    if (iceState === 'connected' || iceState === 'completed' || connState === 'connected') {
      this._clearRestartTimer(entry);
      entry.restartAttempts = 0;
      this._emitPeerState(peerId, 'connected');
      return;
    }

    if (iceState === 'checking' || iceState === 'new' || connState === 'connecting') {
      this._emitPeerState(peerId, 'connecting');
      return;
    }

    if (iceState === 'disconnected' || connState === 'disconnected') {
      this._emitPeerState(peerId, 'reconnecting');
      this._scheduleIceRestart(peerId, entry, 3000);
      return;
    }

    if (iceState === 'failed' || connState === 'failed') {
      this._emitPeerState(peerId, 'reconnecting');
      this._scheduleIceRestart(peerId, entry, 500);
      return;
    }

    if (iceState === 'closed' || connState === 'closed') {
      this._clearRestartTimer(entry);
    }
  }

  _scheduleIceRestart(peerId, entry, delayMs) {
    if (entry.restartTimer) return;
    if (!this.selfId || this.selfId > peerId) return;
    if (entry.restartAttempts >= this.maxRestartAttempts) {
      this._emitPeerState(peerId, 'failed');
      return;
    }

    entry.restartTimer = setTimeout(async () => {
      entry.restartTimer = null;
      if (!this.peers.has(peerId)) return;
      const state = entry.pc.iceConnectionState;
      if (state === 'connected' || state === 'completed') return;

      entry.restartAttempts += 1;
      await this._createAndSendOffer(peerId, entry, true);
    }, delayMs);
  }

  _clearRestartTimer(entry) {
    if (entry.restartTimer) {
      clearTimeout(entry.restartTimer);
      entry.restartTimer = null;
    }
  }

  _emitPeerState(peerId, state) {
    if (typeof this.onPeerStateChange === 'function') {
      this.onPeerStateChange(peerId, state);
    }
  }

  removePeer(peerId) {
    const entry = this.peers.get(peerId);
    if (!entry) return;

    this._clearRestartTimer(entry);
    try {
      entry.pc.onicecandidate = null;
      entry.pc.ontrack = null;
      entry.pc.oniceconnectionstatechange = null;
      entry.pc.onconnectionstatechange = null;
      entry.pc.close();
    } catch (_err) {
      // Ignora
    }

    if (entry.audioEl && entry.audioEl.parentNode) {
      entry.audioEl.srcObject = null;
      entry.audioEl.parentNode.removeChild(entry.audioEl);
    }

    this.peers.delete(peerId);
  }

  resetPeers() {
    for (const peerId of Array.from(this.peers.keys())) {
      this.removePeer(peerId);
    }
  }

  destroy() {
    this.wantTransmit = false;
    this.txSessionId += 1;
    this.transmitting = false;

    if (this.releaseTimer) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }

    this.resetPeers();

    if (this.voiceProcessor) {
      this.voiceProcessor.cleanup();
      this.voiceProcessor = null;
    }

    if (this.localStream && this.localStream !== this.rawStream) {
      this._stopStream(this.localStream);
    }
    if (this.rawStream) {
      this._stopStream(this.rawStream);
    }

    this.localStream = null;
    this.rawStream = null;
  }
}

if (typeof window !== 'undefined') {
  window.WebRTCMesh = WebRTCMesh;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { WebRTCMesh };
}
