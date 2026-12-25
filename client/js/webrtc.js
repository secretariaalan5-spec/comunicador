/**
 * Motor WebRTC P2P Mesh (Full-Duplex com Microfone Sob Demanda) — Backstage Intercom
 *
 * Recursos e proteções para iOS Safari + Microfone USB-C:
 * - Microfone sob demanda: negocia transceivers 'sendrecv' sem abrir getUserMedia na
 *   entrada, liberando totalmente câmera e WhatsApp enquanto o operador só ouve.
 * - Bypass REAL do Web Audio no modo Áudio Limpo (radioMode = false): envia a faixa
 *   nativa rawTrack direto ao RTCPeerConnection, evitando bugs de resampler ou
 *   MediaStreamAudioDestinationNode no iOS Safari com microfones USB-C.
 * - Ordem segura no WebKit: habilita outputTrack.enabled = true ANTES de replaceTrack().
 * - Seletor de dispositivo (deviceId) com fallback automático para o padrão se o USB
 *   for desconectado.
 * - Opção "Sem filtros do sistema" (echoCancellation/noiseSuppression/autoGainControl = false)
 *   sem forçar channelCount: 1 (evita quebrar interfaces USB-C estéreo no iOS).
 * - Monitor de silêncio (RMS) com tentativa automática sem filtros do sistema.
 * - Detecção de interrupção do sistema (evento 'ended' da faixa).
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
    onInputInfo,
    onSilenceDetected,
    onDirectPathChange,
    getExternalRms,
    hasExternalRms,
    audioContext = null,
    radioMode = true,
    selectedDeviceId = '',
    selectedOutputDeviceId = '',
    disableSystemFilters = false,
    inputGainDb = 0,
    preferBuiltInMic = false,
    antiFeedback = true
  }) {
    this.iceServers = Array.isArray(iceServers) && iceServers.length > 0
      ? iceServers
      : [{ urls: 'stun:stun.l.google.com:19302' }];
    this.audioContainer = audioContainer;
    this.onSignal = onSignal;
    this.onPeerStateChange = onPeerStateChange;
    this.onAudioPlaybackBlocked = onAudioPlaybackBlocked;
    this.onMicReleased = typeof onMicReleased === 'function' ? onMicReleased : () => {};
    this.onMicLost = typeof onMicLost === 'function' ? onMicLost : () => {};
    this.onInputInfo = typeof onInputInfo === 'function' ? onInputInfo : () => {};
    this.onSilenceDetected = typeof onSilenceDetected === 'function' ? onSilenceDetected : () => {};
    this.onDirectPathChange = typeof onDirectPathChange === 'function' ? onDirectPathChange : () => {};
    this.getExternalRms = typeof getExternalRms === 'function' ? getExternalRms : null;
    this.hasExternalRms = typeof hasExternalRms === 'function' ? hasExternalRms : null;

    this.selfId = null;
    this.wantTransmit = false;
    this.transmitting = false;
    this.releasingMic = false;
    this.releasePromise = null;
    this.txSessionId = 0;
    this.radioToggleId = 0;
    this.releaseTimer = null;
    this.silenceTimer = null;

    // Só existem enquanto o operador está falando (ou durante os ~110ms do fade-out).
    this.rawStream = null;
    this.localStream = null;
    this.voiceProcessor = null;
    this.audioContext = audioContext;
    this.radioMode = radioMode !== false;
    this.selectedDeviceId = typeof selectedDeviceId === 'string' ? selectedDeviceId : '';
    this.selectedOutputDeviceId = typeof selectedOutputDeviceId === 'string' ? selectedOutputDeviceId : '';
    this.disableSystemFilters = Boolean(disableSystemFilters);
    this.inputGainDb = Math.max(0, Math.min(18, Number(inputGainDb) || 0));
    this.preferBuiltInMic = Boolean(preferBuiltInMic);
    this.antiFeedback = antiFeedback !== false;
    this.autoRetriedRawFilters = false;
    this.autoFallbackDeviceId = '';
    this.autoFallbackLabel = '';
    this.autoTriedBuiltInFallback = false;
    this.lastInputInfo = null;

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

  setDeviceId(deviceId) {
    this.selectedDeviceId = typeof deviceId === 'string' ? deviceId : '';
    this.resetAutoFallback();
  }

  /**
   * Limpa o fallback automático da sessão (chamado quando um fone/mic é plugado ou desplugado
   * via devicechange, ou quando o operador muda manualmente o microfone).
   */
  resetAutoFallback() {
    this.autoFallbackDeviceId = '';
    this.autoFallbackLabel = '';
    this.autoTriedBuiltInFallback = false;
    this.autoRetriedRawFilters = false;
  }

  /**
   * Troca o microfone de entrada. Se estiver transmitindo agora (ex.: Mãos livres),
   * libera a faixa anterior e abre imediatamente o novo dispositivo — MAS aborta com
   * segurança se o usuário soltou o PTT durante a troca (evita mic travado aberto).
   */
  async switchInputDevice(deviceId) {
    this.setDeviceId(deviceId);
    if (!this.transmitting && !this.wantTransmit) {
      return { active: false };
    }
    const switchSessionId = ++this.txSessionId;
    await this._releaseMicNow();
    if (!this.wantTransmit || switchSessionId !== this.txSessionId) {
      return { active: false, canceled: true };
    }
    return this.setTransmit(true);
  }

  /**
   * Define o dispositivo de saída de áudio (fone/alto-falante) nos navegadores que
   * suportam setSinkId (Chrome/Edge no Windows/PC).
   */
  async setOutputDeviceId(deviceId) {
    this.selectedOutputDeviceId = typeof deviceId === 'string' ? deviceId : '';
    const tasks = [];
    for (const entry of this.peers.values()) {
      if (entry.audioEl && typeof entry.audioEl.setSinkId === 'function') {
        tasks.push(
          entry.audioEl.setSinkId(this.selectedOutputDeviceId).catch((err) => {
            console.warn('[WebRTC] setSinkId falhou:', err);
          })
        );
      }
    }
    await Promise.all(tasks);
  }

  /**
   * Verifica conexões que caíram enquanto o app estava em segundo plano
   * e dispara ICE restart quando necessário.
   */
  reconnectStalePeers() {
    for (const [peerId, entry] of this.peers.entries()) {
      const ice = entry.pc.iceConnectionState;
      const conn = entry.pc.connectionState;
      if (ice === 'disconnected' || ice === 'failed' || conn === 'disconnected' || conn === 'failed') {
        entry.restartAttempts = 0;
        this._scheduleIceRestart(peerId, entry, 200);
      }
    }
  }

  /**
   * Reaplica o roteamento de saída de áudio nos elementos <audio> remotos quando
   * um fone de ouvido é conectado/desconectado no celular ou PC.
   */
  async refreshAudioOutputRoute() {
    const tasks = [];
    for (const entry of this.peers.values()) {
      const audioEl = entry.audioEl;
      if (!audioEl) continue;

      tasks.push(
        (async () => {
          if (typeof audioEl.setSinkId === 'function') {
            try {
              await audioEl.setSinkId(this.selectedOutputDeviceId || '');
            } catch (_err) {
              // Se a saída anterior sumiu, volta para a saída padrão do aparelho
              if (this.selectedOutputDeviceId) {
                this.selectedOutputDeviceId = '';
                await audioEl.setSinkId('').catch(() => {});
              }
            }
          }
          if (audioEl.srcObject) {
            try {
              await audioEl.play();
            } catch (_err) {
              // Ignora se autoplay exigir toque
            }
          }
        })()
      );
    }
    await Promise.all(tasks);
  }

  setDisableSystemFilters(disabled) {
    this.disableSystemFilters = Boolean(disabled);
    if (!this.disableSystemFilters) {
      this.autoRetriedRawFilters = false;
    }
  }

  /**
   * Anti-Microfonia: quando ativo (padrão), silencia o retorno dos colegas enquanto
   * VOCÊ está transmitindo (quebra fisicamente o loop caixa <-> microfone mesmo lado a lado)
   * e ativa o Noise Gate + Notch anti-apito no processador de voz.
   */
  setAntiFeedback(enabled) {
    this.antiFeedback = Boolean(enabled);
    if (this.voiceProcessor && typeof this.voiceProcessor.setAntiFeedback === 'function') {
      this.voiceProcessor.setAntiFeedback(this.antiFeedback);
    }
    this._applyRemoteVolumeForTx();
  }

  _applyRemoteVolumeForTx() {
    const muteRemote = this.antiFeedback && (this.wantTransmit || this.transmitting);
    const targetVolume = muteRemote ? 0 : 1;
    for (const entry of this.peers.values()) {
      if (entry.audioEl) {
        entry.audioEl.volume = targetVolume;
      }
    }
  }

  /**
   * Ajusta o pré-amp / boost de ganho de entrada (0 a +18 dB) para headsets P3/P2
   * com sinal baixo. Se estiver transmitindo em caminho direto e db > 0, ativa o
   * processador em contexto isolado (sem duplo createMediaStreamSource).
   */
  setInputGainDb(db) {
    const parsed = Number(db);
    this.inputGainDb = Number.isFinite(parsed) ? Math.max(0, Math.min(18, parsed)) : 0;

    if (this.voiceProcessor && typeof this.voiceProcessor.setInputGainDb === 'function') {
      this.voiceProcessor.setInputGainDb(this.inputGainDb);
      if (this.lastInputInfo) {
        this.lastInputInfo = { ...this.lastInputInfo, inputGainDb: this.inputGainDb };
        this.onInputInfo(this.lastInputInfo);
      }
      return true;
    }

    if (this.transmitting && this.rawStream && this.inputGainDb > 0 && !this.voiceProcessor) {
      if (typeof window === 'undefined' || typeof window.createProcessedAudioStream !== 'function') {
        return false;
      }
      const toggleId = ++this.radioToggleId;
      this.onDirectPathChange(false, null);
      try {
        const processor = window.createProcessedAudioStream(this.rawStream, {
          audioContext: this.audioContext,
          forceNewContext: true,
          radioMode: this.radioMode,
          antiFeedback: this.antiFeedback,
          inputGainDb: this.inputGainDb,
          startEnabled: true
        });
        processor.resume().then((running) => {
          if (
            toggleId !== this.radioToggleId ||
            !this.transmitting ||
            !this.rawStream ||
            !running ||
            processor.audioContext.state !== 'running'
          ) {
            processor.cleanup();
            return;
          }
          this.voiceProcessor = processor;
          this.localStream = processor.stream;
          const procTrack = processor.stream.getAudioTracks()[0] || null;
          if (procTrack) procTrack.enabled = true;
          this._replaceTrackOnAllPeers(procTrack);
          if (this.lastInputInfo) {
            this.lastInputInfo = {
              ...this.lastInputInfo,
              directPath: false,
              inputGainDb: this.inputGainDb
            };
            this.onInputInfo(this.lastInputInfo);
          }
        }).catch(() => {
          processor.cleanup();
        });
      } catch (err) {
        console.warn('[Áudio] Não foi possível aplicar boost de ganho ao vivo:', err);
        return false;
      }
    }

    return true;
  }

  /**
   * Monta constraints de áudio respeitando o microfone escolhido e o modo de filtros.
   * Não força channelCount: 1 para não quebrar interfaces USB-C estéreo/2 canais no iOS.
   */
  _buildAudioConstraints(useSystemFilters, deviceId) {
    const audio = {
      echoCancellation: useSystemFilters,
      noiseSuppression: useSystemFilters,
      autoGainControl: useSystemFilters
    };
    if (deviceId) {
      audio.deviceId = { exact: deviceId };
    }
    return { audio, video: false };
  }

  /**
   * Captura o microfone sob demanda, escolhendo entre Modo Rádio (Web Audio) e
   * caminho direto (bypass REAL), e injeta a faixa nos peers ativos via replaceTrack.
   */
  async setTransmit(enabled) {
    const shouldTransmit = Boolean(enabled);

    if (shouldTransmit) {
      this.wantTransmit = true;
      this._applyRemoteVolumeForTx();

      if (this.releaseTimer) {
        clearTimeout(this.releaseTimer);
        this.releaseTimer = null;
      }

      if (this.releasePromise) {
        await this.releasePromise;
        if (!this.wantTransmit) {
          return { active: false, canceled: true };
        }
      }

      if (this.localStream && !this.releasingMic) {
        this.transmitting = true;
        const reuseTrack = this.localStream.getAudioTracks()[0] || null;
        if (this.voiceProcessor) {
          this.voiceProcessor.setTransmit(true);
        } else if (reuseTrack) {
          reuseTrack.enabled = true;
        }
        await this._replaceTrackOnAllPeers(reuseTrack);
        return {
          active: true,
          rawStream: this.rawStream,
          usesDirectRawTrack: !this.voiceProcessor,
          inputInfo: this.lastInputInfo
        };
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

      const useSystemFilters = !this.disableSystemFilters;
      // No iPhone/iPad (preferBuiltInMic = true) em modo Automático, prioriza o "Microfone do iPhone"
      // logo na primeira abertura para evitar fone USB-C sem microfone vir mudo.
      if (this.preferBuiltInMic && !this.selectedDeviceId && !this.autoFallbackDeviceId) {
        const builtIn = await this._findBuiltInMicCandidate('', '');
        if (!this.wantTransmit || sessionId !== this.txSessionId) {
          return { active: false, canceled: true };
        }
        if (builtIn && builtIn.deviceId && this._isBuiltInMicLabel(builtIn.label)) {
          this.autoFallbackDeviceId = builtIn.deviceId;
          this.autoFallbackLabel = builtIn.label;
          this.autoTriedBuiltInFallback = true;
        }
      }

      let requestedDeviceId = this.selectedDeviceId || this.autoFallbackDeviceId || '';
      let usingAutoFallback = !this.selectedDeviceId && Boolean(this.autoFallbackDeviceId);
      let fallbackToDefaultDevice = false;
      let rawStream;

      try {
        rawStream = await navigator.mediaDevices.getUserMedia(
          this._buildAudioConstraints(useSystemFilters, requestedDeviceId)
        );
      } catch (err) {
        // Se o microfone salvo (ou fallback automático) foi desconectado, cai automaticamente no padrão
        if (
          requestedDeviceId &&
          err &&
          (err.name === 'OverconstrainedError' || err.name === 'NotFoundError')
        ) {
          if (usingAutoFallback) {
            this.autoFallbackDeviceId = '';
            this.autoFallbackLabel = '';
          } else {
            this.selectedDeviceId = '';
            fallbackToDefaultDevice = true;
          }
          try {
            rawStream = await navigator.mediaDevices.getUserMedia(
              this._buildAudioConstraints(useSystemFilters, '')
            );
          } catch (retryErr) {
            this.wantTransmit = false;
            throw retryErr;
          }
        } else if (err && (err.name === 'NotReadableError' || err.name === 'AbortError')) {
          // No iOS Safari, reabrir o mic muito rápido após stop() pode dar NotReadableError
          // enquanto o AVFoundation libera o hardware; aguarda 350ms e tenta uma vez.
          await new Promise((resolve) => setTimeout(resolve, 350));
          if (!this.wantTransmit || sessionId !== this.txSessionId) {
            return { active: false, canceled: true, fallbackToDefaultDevice };
          }
          try {
            rawStream = await navigator.mediaDevices.getUserMedia(
              this._buildAudioConstraints(useSystemFilters, requestedDeviceId)
            );
          } catch (retryErr) {
            this.wantTransmit = false;
            throw retryErr;
          }
        } else {
          this.wantTransmit = false;
          throw err;
        }
      }

      const elapsedMs = Date.now() - startedAt;

      // Guarda anti-vazamento se o usuário soltou enquanto o pedido abria
      if (!this.wantTransmit || sessionId !== this.txSessionId) {
        this._stopStream(rawStream);
        return {
          active: false,
          canceled: true,
          permissionPrompted: elapsedMs > 650,
          fallbackToDefaultDevice
        };
      }

      // No iPhone/iPad, na 1ª permissão os nomes dos dispositivos só aparecem DEPOIS do 1º getUserMedia.
      // Se abriu um fone USB/externo em vez do Microfone do iPhone, troca imediatamente para o Microfone do iPhone!
      if (this.preferBuiltInMic && !this.selectedDeviceId && !this.autoFallbackDeviceId) {
        const openedTrack = rawStream.getAudioTracks()[0];
        const openedLabel = (openedTrack && openedTrack.label) || '';
        const openedSettings =
          openedTrack && typeof openedTrack.getSettings === 'function' ? openedTrack.getSettings() : {};
        if (!this._isBuiltInMicLabel(openedLabel)) {
          const builtIn = await this._findBuiltInMicCandidate(openedSettings.deviceId || '', openedLabel);
          if (!this.wantTransmit || sessionId !== this.txSessionId) {
            this._stopStream(rawStream);
            return { active: false, canceled: true, fallbackToDefaultDevice };
          }
          if (builtIn && builtIn.deviceId && this._isBuiltInMicLabel(builtIn.label)) {
            this._stopStream(rawStream);
            try {
              rawStream = await navigator.mediaDevices.getUserMedia(
                this._buildAudioConstraints(useSystemFilters, builtIn.deviceId)
              );
              this.autoFallbackDeviceId = builtIn.deviceId;
              this.autoFallbackLabel = builtIn.label;
              this.autoTriedBuiltInFallback = true;
              requestedDeviceId = builtIn.deviceId;
              usingAutoFallback = true;
            } catch (_err) {
              // Se falhar ao trocar, tenta reabrir o padrão
              rawStream = await navigator.mediaDevices.getUserMedia(
                this._buildAudioConstraints(useSystemFilters, '')
              );
            }
            if (!this.wantTransmit || sessionId !== this.txSessionId) {
              this._stopStream(rawStream);
              return { active: false, canceled: true, fallbackToDefaultDevice };
            }
          }
        }
      }

      this.rawStream = rawStream;

      // Monitora interrupção forçada do sistema (ligação, outro app, USB/Bluetooth desconectado)
      const onTrackEnded = () => {
        if (this.rawStream !== rawStream || this.releasingMic) return;
        this._handleMicLost();
      };
      rawStream.getAudioTracks().forEach((track) => {
        if (typeof track.addEventListener === 'function') {
          track.addEventListener('ended', onTrackEnded);
        }
      });

      // Configura o caminho de áudio:
      // - !radioMode && inputGainDb === 0: BYPASS REAL (rawTrack direto ao WebRTC, sem Web Audio).
      // - radioMode || inputGainDb > 0: cria cadeia Web Audio (EQ/comp. e/ou boost de ganho).
      let directPath = true;
      if (this.radioMode || this.inputGainDb > 0) {
        try {
          if (typeof window !== 'undefined' && typeof window.createProcessedAudioStream === 'function') {
            const processor = window.createProcessedAudioStream(rawStream, {
              audioContext: this.audioContext,
              radioMode: this.radioMode,
              antiFeedback: this.antiFeedback,
              inputGainDb: this.inputGainDb
            });
            const running = await processor.resume();
            if (running && processor.audioContext.state === 'running') {
              this.voiceProcessor = processor;
              this.localStream = processor.stream;
              directPath = false;
            } else {
              // Se o iOS/Android manteve o contexto suspenso, usa caminho direto em vez de silêncio
              processor.cleanup();
              this.voiceProcessor = null;
              this.localStream = rawStream;
              directPath = true;
            }
          } else {
            this.voiceProcessor = null;
            this.localStream = rawStream;
            directPath = true;
          }
        } catch (err) {
          console.warn('[Áudio] Modo Rádio indisponível, usando caminho direto:', err);
          this.voiceProcessor = null;
          this.localStream = rawStream;
          directPath = true;
        }
      } else {
        this.voiceProcessor = null;
        this.localStream = rawStream;
        directPath = true;
      }

      // Guarda após await processor.resume()
      if (!this.wantTransmit || sessionId !== this.txSessionId) {
        await this._releaseMicNow();
        return { active: false, canceled: true, fallbackToDefaultDevice };
      }

      const activeTrack = this.localStream.getAudioTracks()[0] || null;

      // Ordem segura no Safari/WebKit: habilita a faixa ANTES de sender.replaceTrack()
      if (this.voiceProcessor) {
        this.voiceProcessor.setTransmit(true);
      } else if (activeTrack) {
        activeTrack.enabled = true;
      }

      await this._replaceTrackOnAllPeers(activeTrack);

      if (!this.wantTransmit || sessionId !== this.txSessionId) {
        await this._releaseMicNow();
        return { active: false, canceled: true, fallbackToDefaultDevice };
      }

      this.transmitting = true;

      // Coleta diagnóstico do microfone real aberto
      const rawTrack = rawStream.getAudioTracks()[0];
      const settings = rawTrack && typeof rawTrack.getSettings === 'function' ? rawTrack.getSettings() : {};
      this.lastInputInfo = {
        label: (rawTrack && rawTrack.label) || 'Microfone padrão',
        deviceId: settings.deviceId || requestedDeviceId || '',
        sampleRate: settings.sampleRate || 0,
        systemFilters: useSystemFilters,
        inputGainDb: this.inputGainDb,
        directPath,
        fallbackToDefaultDevice,
        autoFallback: usingAutoFallback
      };
      this.onInputInfo(this.lastInputInfo);

      // Inicia monitor de silêncio RMS (se ainda não está tentando sem filtros)
      this._startSilenceMonitor(sessionId);

      return {
        active: true,
        rawStream: this.rawStream,
        usesDirectRawTrack: directPath,
        inputInfo: this.lastInputInfo,
        fallbackToDefaultDevice
      };
    }

    // ---- Fechamento de transmissão (libera hardware do microfone) ----
    this.wantTransmit = false;
    this.txSessionId += 1;
    this.radioToggleId += 1;
    this.transmitting = false;
    this._applyRemoteVolumeForTx();
    this._stopSilenceMonitor();

    if (this.voiceProcessor) {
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
   * Identifica se um rótulo de dispositivo parece ser o microfone embutido do celular/PC.
   */
  _isBuiltInMicLabel(label) {
    if (!label) return false;
    return /iphone\s*mic|microfone\s*do\s*iphone|ipad\s*mic|built[- ]?in|interno|internal|integrado|integrated|notebook|laptop|array|realtek|macbook/i.test(
      label
    );
  }

  /**
   * Procura um microfone alternativo (priorizando o microfone embutido do celular/PC)
   * quando o dispositivo padrão (ex.: fone USB-C sem mic no iPhone) vem mudo.
   */
  async _findBuiltInMicCandidate(currentDeviceId, currentLabel) {
    if (!navigator.mediaDevices || typeof navigator.mediaDevices.enumerateDevices !== 'function') {
      return null;
    }
    let devices = [];
    try {
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch (_err) {
      return null;
    }

    const normalizedCurrentLabel = (currentLabel || '').trim().toLowerCase();
    const candidates = devices.filter((d) => {
      if (!d || d.kind !== 'audioinput' || !d.deviceId) return false;
      if (d.deviceId === 'default' || d.deviceId === 'communications') return false;
      if (currentDeviceId && d.deviceId === currentDeviceId) return false;
      const lbl = (d.label || '').trim().toLowerCase();
      if (normalizedCurrentLabel && lbl && lbl === normalizedCurrentLabel) return false;
      return true;
    });

    if (candidates.length === 0) return null;

    const scoreDevice = (dev) => {
      const label = dev.label || '';
      let score = 0;
      if (this._isBuiltInMicLabel(label)) score += 100;
      if (/usb|headset|airpods|bluetooth|earpods|hands[- ]?free|external|externo|dongle|dac|adapter|adaptador/i.test(label)) {
        score -= 40;
      }
      return score;
    };

    candidates.sort((a, b) => scoreDevice(b) - scoreDevice(a));
    return candidates[0];
  }

  /**
   * Monitora o nível RMS real por ~1,05 s após abrir o microfone.
   * Se permanecer em silêncio absoluto (maxRms < 0.0025):
   * 1. Em modo Automático (selectedDeviceId === ''), se existir o microfone embutido do
   *    celular/PC disponível (ex.: fone USB-C sem mic no iPhone), troca automaticamente em tempo real.
   * 2. Caso contrário, se filtros do sistema estavam ligados (1ª vez), desliga os filtros e reabre.
   * 3. Se continuar mudo, notifica a UI para avisar o operador.
   */
  _startSilenceMonitor(sessionId) {
    this._stopSilenceMonitor();
    const SILENCE_THRESHOLD = 0.0025;
    const SAMPLE_INTERVAL_MS = 150;
    const MAX_SAMPLES = 7; // ~1,05s (troca rápida em tempo real)

    let samples = 0;
    let maxRms = 0;

    this.silenceTimer = setInterval(() => {
      if (!this.wantTransmit || !this.transmitting || sessionId !== this.txSessionId) {
        this._stopSilenceMonitor();
        return;
      }

      const hasMeter = this.voiceProcessor
        ? (typeof this.voiceProcessor.hasRmsMeter === 'function' ? this.voiceProcessor.hasRmsMeter() : true)
        : (this.hasExternalRms ? this.hasExternalRms() : Boolean(this.getExternalRms));

      if (!hasMeter) {
        this._stopSilenceMonitor();
        return;
      }

      const rms = this.getRmsLevel();
      if (rms > maxRms) maxRms = rms;
      samples += 1;

      if (maxRms >= SILENCE_THRESHOLD) {
        this._stopSilenceMonitor();
        return;
      }

      if (samples >= MAX_SAMPLES) {
        this._stopSilenceMonitor();
        const label = (this.lastInputInfo && this.lastInputInfo.label) || 'Microfone atual';
        const deviceId = (this.lastInputInfo && this.lastInputInfo.deviceId) || '';
        this._handleSilentMic(label, deviceId, sessionId);
      }
    }, SAMPLE_INTERVAL_MS);
  }

  async _handleSilentMic(label, deviceId, originSessionId) {
    if (!this.wantTransmit || originSessionId !== this.txSessionId) return;

    // 1. Modo Automático: tenta trocar para o microfone embutido do celular/PC (ex.: fone USB sem mic)
    if (!this.selectedDeviceId && !this.autoTriedBuiltInFallback && !this._isBuiltInMicLabel(label)) {
      const candidate = await this._findBuiltInMicCandidate(deviceId, label);
      if (!this.wantTransmit || originSessionId !== this.txSessionId) return;
      if (candidate && candidate.deviceId) {
        this.autoTriedBuiltInFallback = true;
        this.autoFallbackDeviceId = candidate.deviceId;
        this.autoFallbackLabel = candidate.label || 'Microfone do aparelho';
        await this._switchToBuiltInFallback(label, candidate, originSessionId);
        return;
      }
    }

    // 2. Fallback sem filtros do sistema (1x)
    if (!this.disableSystemFilters && !this.autoRetriedRawFilters) {
      this.autoRetriedRawFilters = true;
      this.disableSystemFilters = true;
      await this._retryWithoutSystemFilters(label, originSessionId);
      return;
    }

    // 3. Ainda mudo: avisa a UI
    this.onSilenceDetected({ action: 'still-silent', label });
  }

  async _switchToBuiltInFallback(previousLabel, candidate, originSessionId) {
    if (!this.wantTransmit || originSessionId !== this.txSessionId) return;
    await this._releaseMicNow();
    if (!this.wantTransmit || originSessionId !== this.txSessionId) return;
    try {
      const res = await this.setTransmit(true);
      if (res && res.active) {
        this.onSilenceDetected({
          action: 'switched-to-builtin',
          previousLabel,
          label: (res.inputInfo && res.inputInfo.label) || candidate.label || 'Microfone do aparelho',
          deviceId: candidate.deviceId,
          usesDirectRawTrack: res.usesDirectRawTrack,
          rawStream: res.rawStream
        });
      }
    } catch (err) {
      console.warn('[Áudio] Troca automática para mic do aparelho falhou:', err);
      this.autoFallbackDeviceId = '';
      this.autoFallbackLabel = '';
      this.onSilenceDetected({ action: 'still-silent', label: previousLabel });
    }
  }

  async _retryWithoutSystemFilters(label, originSessionId) {
    if (!this.wantTransmit || originSessionId !== this.txSessionId) return;
    await this._releaseMicNow();
    // Revalida DEPOIS de liberar o mic: se o usuário soltou o PTT durante o await, aborta!
    if (!this.wantTransmit || originSessionId !== this.txSessionId) return;
    try {
      const res = await this.setTransmit(true);
      if (res && res.active) {
        this.onSilenceDetected({
          action: 'retried-without-filters',
          label: (res.inputInfo && res.inputInfo.label) || label,
          usesDirectRawTrack: res.usesDirectRawTrack,
          rawStream: res.rawStream
        });
      }
    } catch (err) {
      console.warn('[Áudio] Fallback sem filtros falhou:', err);
      this.onSilenceDetected({ action: 'still-silent', label });
    }
  }

  _stopSilenceMonitor() {
    if (this.silenceTimer) {
      clearInterval(this.silenceTimer);
      this.silenceTimer = null;
    }
  }

  getVoiceLevel() {
    if (this.voiceProcessor && typeof this.voiceProcessor.getVoiceLevel === 'function') {
      return this.voiceProcessor.getVoiceLevel();
    }
    return 0;
  }

  getRmsLevel() {
    if (this.voiceProcessor && typeof this.voiceProcessor.getRmsLevel === 'function') {
      return this.voiceProcessor.getRmsLevel();
    }
    if (this.getExternalRms) {
      return this.getExternalRms();
    }
    return 0;
  }

  async _handleMicLost() {
    this.wantTransmit = false;
    this.txSessionId += 1;
    this.transmitting = false;
    this._applyRemoteVolumeForTx();
    this._stopSilenceMonitor();
    await this._releaseMicNow();
    this.onMicLost();
  }

  _releaseMicNow() {
    if (this.releasePromise) return this.releasePromise;
    this.releasingMic = true;
    this._stopSilenceMonitor();
    if (this.releaseTimer) {
      clearTimeout(this.releaseTimer);
      this.releaseTimer = null;
    }

    this.transmitting = false;

    const run = async () => {
      try {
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
      } finally {
        this.releasingMic = false;
        this.releasePromise = null;
        this.onMicReleased();
      }
    };

    this.releasePromise = run();
    return this.releasePromise;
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

  /**
   * Alterna entre Modo Rádio (Web Audio) e Áudio Limpo (bypass direto real).
   * - Se já existe voiceProcessor ativo na fala atual, usa crossfade de 20 ms sem
   *   destruir/recriar MediaStreamSource (evita bug de duplo source no WebKit/iOS).
   * - Se começou em Áudio Limpo (direto) e o usuário liga Modo Rádio ao vivo,
   *   primeiro avisa onDirectPathChange(false, null) para desconectar audioCues
   *   e cria o processador em um novo AudioContext isolado (forceNewContext: true).
   *   Ao soltar o PTT, tudo é liberado e a próxima fala abre no modo escolhido.
   */
  setRadioMode(enabled) {
    this.radioMode = Boolean(enabled);
    const toggleId = ++this.radioToggleId;

    if (this.transmitting && this.rawStream) {
      if (this.voiceProcessor) {
        this.voiceProcessor.setRadioMode(this.radioMode);
        if (this.lastInputInfo) {
          this.lastInputInfo = { ...this.lastInputInfo, directPath: false };
          this.onInputInfo(this.lastInputInfo);
        }
        return true;
      }

      if (this.radioMode && !this.voiceProcessor) {
        if (typeof window === 'undefined' || typeof window.createProcessedAudioStream !== 'function') {
          this.radioMode = false;
          return false;
        }
        // Libera eventual AnalyserNode externo ANTES de criar o source do processador
        this.onDirectPathChange(false, null);
        try {
          const processor = window.createProcessedAudioStream(this.rawStream, {
            audioContext: this.audioContext,
            forceNewContext: true,
            radioMode: true,
            antiFeedback: this.antiFeedback,
            inputGainDb: this.inputGainDb,
            startEnabled: true
          });
          processor.resume().then((running) => {
            if (
              toggleId !== this.radioToggleId ||
              !this.transmitting ||
              !this.rawStream ||
              !running ||
              processor.audioContext.state !== 'running'
            ) {
              processor.cleanup();
              if (this.transmitting && this.rawStream && !this.voiceProcessor && !this.radioMode) {
                this.onDirectPathChange(true, this.rawStream);
              }
              return;
            }
            this.voiceProcessor = processor;
            this.localStream = processor.stream;
            const procTrack = processor.stream.getAudioTracks()[0] || null;
            if (procTrack) procTrack.enabled = true;
            this._replaceTrackOnAllPeers(procTrack);
            if (this.lastInputInfo) {
              this.lastInputInfo = { ...this.lastInputInfo, directPath: false };
              this.onInputInfo(this.lastInputInfo);
            }
          }).catch(() => {
            processor.cleanup();
            if (this.transmitting && this.rawStream && !this.voiceProcessor) {
              this.onDirectPathChange(true, this.rawStream);
            }
          });
        } catch (err) {
          console.warn('[Áudio] Não foi possível ativar Modo Rádio ao vivo:', err);
          if (this.transmitting && this.rawStream && !this.voiceProcessor) {
            this.onDirectPathChange(true, this.rawStream);
          }
          return false;
        }
      }
    }

    return typeof window !== 'undefined' && typeof window.createProcessedAudioStream === 'function';
  }

  resumeAudio() {
    if (this.voiceProcessor) {
      return this.voiceProcessor.resume();
    }
    return Promise.resolve(true);
  }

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
      audioEl.volume = this.antiFeedback && (this.wantTransmit || this.transmitting) ? 0 : 1;
      // Se outro app (WhatsApp) pausar a saída de áudio, tenta retomar automaticamente
      audioEl.addEventListener('pause', () => {
        if (!this.peers.has(peerId) || !audioEl.srcObject) return;
        let attempts = 0;
        const retry = () => {
          if (!this.peers.has(peerId) || !audioEl.paused || !audioEl.srcObject) return;
          attempts += 1;
          audioEl.play().catch(() => {
            if (attempts < 4) {
              setTimeout(retry, 1500);
            }
          });
        };
        setTimeout(retry, 1200);
      });
      entry.audioEl = audioEl;

      if (this.audioContainer) {
        this.audioContainer.appendChild(audioEl);
      }
    }

    if (audioEl.srcObject !== stream) {
      audioEl.srcObject = stream;
    }

    if (this.selectedOutputDeviceId && typeof audioEl.setSinkId === 'function') {
      audioEl.setSinkId(this.selectedOutputDeviceId).catch((err) => {
        console.warn('[WebRTC] setSinkId falhou ao anexar áudio remoto:', err);
      });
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
    this._stopSilenceMonitor();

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
    this.releasingMic = false;
    this.releasePromise = null;
    this.resetAutoFallback();
    this.onMicReleased();
  }
}

if (typeof window !== 'undefined') {
  window.WebRTCMesh = WebRTCMesh;
}
if (typeof module !== 'undefined' && module.exports) {
  module.exports = { WebRTCMesh };
}
