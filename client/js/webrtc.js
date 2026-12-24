/**
 * Motor WebRTC P2P Mesh (Full-Duplex) — Backstage Intercom
 *
 * Responsabilidades:
 * - Capturar áudio otimizado para voz em ambientes barulhentos (echoCancellation,
 *   noiseSuppression, autoGainControl) mantendo o microfone MUTADO por padrão.
 * - Estabelecer conexões RTCPeerConnection diretas (malha) com todos os operadores da sala.
 * - Enfileirar ICE Candidates enquanto remoteDescription não está pronta.
 * - Tratar glare (colisão de offers) e disparar ICE restart automático em quedas de rede.
 * - Reproduzir áudio recebido nos fones via elementos <audio autoplay playsinline>,
 *   sinalizando se o navegador bloquear o autoplay.
 */
class WebRTCMesh {
  constructor({
    iceServers,
    audioContainer,
    onSignal,
    onPeerStateChange,
    onAudioPlaybackBlocked,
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

    this.selfId = null;
    this.transmitting = false;

    // rawStream = microfone cru (getUserMedia). Usado só como entrada da cadeia e no VU.
    // localStream = stream PROCESSADO (Modo Rádio) — é ESTE que vai para o RTCPeerConnection.
    this.rawStream = null;
    this.localStream = null;
    this.voiceProcessor = null;
    this.audioContext = audioContext;
    this.radioMode = radioMode !== false;

    /**
     * Map<peerId, {
     *   pc: RTCPeerConnection,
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

  setIceServers(iceServers) {
    if (Array.isArray(iceServers) && iceServers.length > 0) {
      this.iceServers = iceServers;
    }
  }

  /**
   * Captura o microfone com processamento de voz para ambientes ruidosos
   * e garante que todas as faixas iniciem mutadas (track.enabled = false).
   */
  async initLocalAudio() {
    if (this.localStream) {
      this.setTransmit(false);
      return this.rawStream;
    }

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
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
    this.rawStream = rawStream;
    this.transmitting = false;

    // ── PONTO DE TROCA: rawStream → processedStream ──
    // A cadeia EQ + compressor roda ANTES do WebRTC. ensurePeerConnection() adiciona
    // this.localStream ao RTCPeerConnection, então basta apontar localStream para a saída processada.
    try {
      if (typeof window.createProcessedAudioStream !== 'function') {
        throw new Error('voice-processor.js não carregado');
      }
      this.voiceProcessor = window.createProcessedAudioStream(rawStream, {
        audioContext: this.audioContext,
        radioMode: this.radioMode
      });
      this.localStream = this.voiceProcessor.stream; // ← vai para o RTCPeerConnection
    } catch (err) {
      // Fallback seguro: sem Web Audio, envia o áudio cru com mute por track.enabled
      console.warn('[Áudio] Modo Rádio indisponível, usando áudio cru:', err);
      this.voiceProcessor = null;
      rawStream.getAudioTracks().forEach((track) => {
        track.enabled = false;
      });
      this.localStream = rawStream;
    }

    // Retorna o stream cru apenas para o medidor de nível (VU) da interface
    return rawStream;
  }

  /**
   * Abre/fecha a voz. Com o processador ativo, usa o Ganho PTT com rampa de 15 ms
   * (sem estalos) e desativa a faixa processada após o fade-out.
   */
  setTransmit(enabled) {
    this.transmitting = Boolean(enabled);

    if (this.voiceProcessor) {
      this.voiceProcessor.setTransmit(this.transmitting);
      return;
    }

    if (!this.localStream) return;
    this.localStream.getAudioTracks().forEach((track) => {
      track.enabled = this.transmitting;
    });
  }

  /** Alterna entre Modo Rádio (EQ + compressor) e Áudio Limpo, ao vivo e sem estalos. */
  setRadioMode(enabled) {
    this.radioMode = Boolean(enabled);
    if (this.voiceProcessor) {
      this.voiceProcessor.setRadioMode(this.radioMode);
    }
    return Boolean(this.voiceProcessor);
  }

  /** Retoma o AudioContext se o celular o suspendeu (ex.: ligação, tela bloqueada). */
  resumeAudio() {
    if (this.voiceProcessor) {
      return this.voiceProcessor.resume();
    }
    return Promise.resolve(true);
  }

  /**
   * Cria (ou retorna existente) a conexão RTCPeerConnection para um colega.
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
      audioEl: null,
      pendingCandidates: [],
      restartTimer: null,
      restartAttempts: 0
    };

    this.peers.set(peerId, entry);
    this._emitPeerState(peerId, 'connecting');

    if (this.localStream) {
      this.localStream.getTracks().forEach((track) => {
        pc.addTrack(track, this.localStream);
      });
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
      const [remoteStream] = event.streams;
      if (!remoteStream) return;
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

      // Otimiza SDP para voz (Opus mono com DTX e baixa latência quando disponível)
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
    // Ajusta parâmetros Opus caso o codec esteja presente no SDP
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
      // Trata colisão de ofertas (glare) usando critério determinístico pelo ID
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

  /**
   * Re-tenta reproduzir todos os áudios remotos após um clique explícito do usuário.
   */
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
    // Apenas o peer com menor ID dispara o restart para evitar glare
    if (!this.selfId || this.selfId > peerId) return;
    if (entry.restartAttempts >= this.maxRestartAttempts) {
      this._emitPeerState(peerId, 'failed');
      return;
    }

    entry.restartTimer = window.setTimeout(async () => {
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
      window.clearTimeout(entry.restartTimer);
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

  /**
   * Fecha apenas conexões com colegas (mantendo o microfone capturado durante reconexão).
   */
  resetPeers() {
    for (const peerId of Array.from(this.peers.keys())) {
      this.removePeer(peerId);
    }
  }

  /**
   * Encerra tudo (usado ao sair da sala).
   */
  destroy() {
    this.resetPeers();
    this.transmitting = false;

    // Desconecta a cadeia de áudio (e fecha o contexto se ele pertencer ao processador)
    if (this.voiceProcessor) {
      this.voiceProcessor.cleanup();
      this.voiceProcessor = null;
    }

    // Para o microfone físico (some o indicador de microfone do celular)
    const streams = [this.localStream, this.rawStream].filter(Boolean);
    streams.forEach((stream) => {
      stream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch (_err) {
          // Ignora
        }
      });
    });
    this.localStream = null;
    this.rawStream = null;
  }
}

window.WebRTCMesh = WebRTCMesh;
