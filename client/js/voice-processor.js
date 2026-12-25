/**
 * Processador de Voz "Modo Rádio" — Web Audio API
 *
 * Recebe o MediaStream cru do microfone e devolve um MediaStream processado,
 * pronto para ir ao RTCPeerConnection. Pensado para igreja com banda e coral:
 * corta graves dos instrumentos, limpa o "embolado" do ambiente, realça as
 * consoantes e nivela a dinâmica como um rádio comunicador profissional.
 *
 * Proteções específicas para iOS Safari + Microfone USB-C:
 * - Um ÚNICO createMediaStreamSource(rawStream) com AnalyserNode integrado para
 *   VU e detecção de silêncio (RMS), evitando corrupção de áudio no WebKit.
 * - Verifica compatibilidade de sampleRate entre o AudioContext e o microfone
 *   USB-C; se divergir, cria um AudioContext alinhado ao hardware da faixa.
 * - NÃO altera channelCountMode no MediaStreamAudioDestinationNode (bug conhecido
 *   de canal/ruído no WebKit).
 *
 * Cadeia (em série, mono):
 *
 *   Mic ─► Source ─► Entrada(mono) ─┬─► AnalyserNode (VU + RMS silêncio)
 *                                   ├─► HPF 280 Hz ─► Peak 500 Hz −4.5 dB ─► Peak 3 kHz +4.5 dB
 *                                   │      ─► LPF 6.5 kHz ─► Compressor ─► [Ganho Rádio] ─┐
 *                                   └──────────────────────────────────► [Ganho Limpo] ─┤
 *                                                                                       ▼
 *                                                       [Ganho PTT (anti-clique)] ─► Destination ─► WebRTC
 */
(function (global) {
  'use strict';

  /** Parâmetros da cadeia — ajuste aqui se quiser outro "sabor" de rádio. */
  const RADIO_PRESET = Object.freeze({
    highpass: { frequency: 280, Q: 0.7 },
    mudCut: { frequency: 500, Q: 1.2, gain: -4.5 },
    presence: { frequency: 3000, Q: 1.0, gain: 4.5 },
    lowpass: { frequency: 6500, Q: 0.7 },
    compressor: { threshold: -24, knee: 12, ratio: 8, attack: 0.005, release: 0.15 }
  });

  const PTT_TIME_CONSTANT = 0.015; // 15 ms — rápido, mas sem clique
  const MODE_TIME_CONSTANT = 0.02; // 20 ms — crossfade Rádio <-> Limpo
  const TRACK_DISABLE_DELAY_MS = 90; // ~6 constantes de tempo: ganho já está em silêncio

  /** Força um nó intermediário a trabalhar em mono (downmix de entradas estéreo). */
  function forceMono(node) {
    try {
      node.channelCount = 1;
      node.channelCountMode = 'explicit';
      node.channelInterpretation = 'speakers';
    } catch (_err) {
      // Alguns navegadores não permitem alterar canais em certos nós; segue com o padrão
    }
    return node;
  }

  /** Liga uma lista de nós em série (compatível com Safari antigo, sem encadear .connect()). */
  function chain(nodes) {
    for (let i = 0; i < nodes.length - 1; i += 1) {
      nodes[i].connect(nodes[i + 1]);
    }
  }

  /** Move um AudioParam suavemente até o alvo, cancelando rampas anteriores. */
  function rampTo(param, target, ctx, timeConstant) {
    const now = ctx.currentTime;
    param.cancelScheduledValues(now);
    param.setValueAtTime(param.value, now);
    param.setTargetAtTime(target, now, timeConstant);
  }

  /** Converte ganho em dB (0 a +18 dB) para fator linear. */
  function clampGainDb(db) {
    const n = Number(db);
    if (!Number.isFinite(n)) return 0;
    return Math.max(0, Math.min(18, n));
  }

  function dbToLinearGain(db) {
    return Math.pow(10, clampGainDb(db) / 20);
  }

  /** Obtém o sampleRate reportado pela faixa do microfone, ou 0 se indisponível. */
  function readTrackSampleRate(track) {
    if (!track || typeof track.getSettings !== 'function') return 0;
    try {
      const settings = track.getSettings();
      const rate = settings && Number(settings.sampleRate);
      return Number.isFinite(rate) && rate > 0 ? rate : 0;
    } catch (_err) {
      return 0;
    }
  }

  /**
   * Cria a cadeia de processamento e retorna o stream processado + medidores + controles.
   *
   * @param {MediaStream} rawStream - Stream cru do getUserMedia.
   * @param {Object} [options]
   * @param {AudioContext} [options.audioContext] - Contexto já desbloqueado por gesto do usuário.
   *        Só é reutilizado se estiver aberto e com sampleRate compatível com o microfone.
   * @param {boolean} [options.radioMode=true] - true = EQ + compressor; false = áudio limpo.
   * @param {boolean} [options.startEnabled=false] - Se true, inicia a faixa processada habilitada.
   * @param {boolean} [options.closeContextOnCleanup] - Força fechar o contexto no cleanup().
   */
  function createProcessedAudioStream(rawStream, options = {}) {
    if (!rawStream || typeof rawStream.getAudioTracks !== 'function' || rawStream.getAudioTracks().length === 0) {
      throw new Error('createProcessedAudioStream: MediaStream sem faixa de áudio.');
    }

    const AudioCtx = global.AudioContext || global.webkitAudioContext;
    const rawTrack = rawStream.getAudioTracks()[0];
    const trackSampleRate = readTrackSampleRate(rawTrack);

    const providedCtx = options.audioContext;
    const canReuseProvided = Boolean(
      !options.forceNewContext &&
      providedCtx &&
      providedCtx.state !== 'closed' &&
      (!trackSampleRate || !providedCtx.sampleRate || providedCtx.sampleRate === trackSampleRate)
    );

    if (!canReuseProvided && !AudioCtx) {
      throw new Error('createProcessedAudioStream: Web Audio API indisponível neste navegador.');
    }

    let ctx;
    let ownsContext = false;
    if (canReuseProvided) {
      ctx = providedCtx;
    } else {
      ownsContext = true;
      const targetRate = trackSampleRate || 48000;
      try {
        ctx = new AudioCtx({ sampleRate: targetRate, latencyHint: 'interactive' });
      } catch (_err) {
        ctx = new AudioCtx({ latencyHint: 'interactive' });
      }
    }

    const shouldCloseContext = ownsContext || options.closeContextOnCleanup === true;

    let radioMode = options.radioMode !== false;
    let antiFeedback = options.antiFeedback !== false;
    let inputGainDb = clampGainDb(options.inputGainDb || 0);
    let transmitting = Boolean(options.startEnabled);
    let destroyed = false;
    let disableTimer = null;
    let antiFeedbackTimer = null;
    let silentTicks = 0;
    let howlTicks = 0;
    let calmTicks = 0;
    let lastPeakHz = 0;

    // A faixa crua precisa ficar ativa para alimentar o grafo.
    rawStream.getAudioTracks().forEach((track) => {
      track.enabled = true;
    });

    // 1. Entrada (mono) com pré-amp opcional (0 a +18 dB) — ÚNICO createMediaStreamSource
    const source = ctx.createMediaStreamSource(rawStream);
    const input = forceMono(ctx.createGain());
    input.gain.value = dbToLinearGain(inputGainDb);

    // 1b. Soft Noise Gate + Notch dinâmico anti-apito (Anti-Microfonia)
    const gateGain = forceMono(ctx.createGain());
    gateGain.gain.value = 1;

    const antiHowlNotch = forceMono(ctx.createBiquadFilter());
    antiHowlNotch.type = 'peaking';
    antiHowlNotch.frequency.value = 1800;
    antiHowlNotch.Q.value = 12;
    antiHowlNotch.gain.value = 0;

    // Medidor integrado (VU + RMS para detecção de silêncio) sem segundo MediaStreamSource
    let analyser = null;
    let frequencyData = null;
    let timeDomainData = null;
    if (typeof ctx.createAnalyser === 'function') {
      try {
        analyser = ctx.createAnalyser();
        analyser.fftSize = 256;
        analyser.smoothingTimeConstant = 0.65;
        input.connect(analyser);
        frequencyData = new Uint8Array(analyser.frequencyBinCount);
        timeDomainData = new Uint8Array(analyser.fftSize);
      } catch (_err) {
        analyser = null;
        frequencyData = null;
        timeDomainData = null;
      }
    }

    // 2–5. Equalização
    const createBiquad = (type, { frequency, Q, gain }) => {
      const filter = forceMono(ctx.createBiquadFilter());
      filter.type = type;
      filter.frequency.value = frequency;
      filter.Q.value = Q;
      if (typeof gain === 'number') filter.gain.value = gain;
      return filter;
    };

    const highpass = createBiquad('highpass', RADIO_PRESET.highpass);
    const mudCut = createBiquad('peaking', RADIO_PRESET.mudCut);
    const presence = createBiquad('peaking', RADIO_PRESET.presence);
    const lowpass = createBiquad('lowpass', RADIO_PRESET.lowpass);

    // 6. Compressor / Limiter
    const compressor = forceMono(ctx.createDynamicsCompressor());
    const c = RADIO_PRESET.compressor;
    compressor.threshold.value = c.threshold;
    compressor.knee.value = c.knee;
    compressor.ratio.value = c.ratio;
    compressor.attack.value = c.attack;
    compressor.release.value = c.release;

    // Crossfade Modo Rádio <-> Áudio Limpo
    const radioGain = forceMono(ctx.createGain());
    const cleanGain = forceMono(ctx.createGain());
    radioGain.gain.value = radioMode ? 1 : 0;
    cleanGain.gain.value = radioMode ? 0 : 1;

    // Portão do PTT (começa fechado = microfone mutado)
    const pttGain = forceMono(ctx.createGain());
    pttGain.gain.value = options.startEnabled ? 1 : 0;

    // 7. Saída — NÃO alteramos channelCountMode no MediaStreamAudioDestinationNode
    // para evitar bug conhecido de áudio corrompido/ruído no WebKit/iOS Safari.
    const destination = ctx.createMediaStreamDestination();

    chain([source, input, gateGain, antiHowlNotch, highpass, mudCut, presence, lowpass, compressor, radioGain, pttGain]);
    chain([antiHowlNotch, cleanGain, pttGain]);
    pttGain.connect(destination);

    const outputStream = destination.stream;
    const outputTrack = outputStream.getAudioTracks()[0];
    if (outputTrack) {
      outputTrack.enabled = Boolean(options.startEnabled);
      if ('contentHint' in outputTrack) {
        try {
          outputTrack.contentHint = 'speech';
        } catch (_err) {
          // Ignora
        }
      }
    }

    const allNodes = [
      source,
      input,
      gateGain,
      antiHowlNotch,
      analyser,
      highpass,
      mudCut,
      presence,
      lowpass,
      compressor,
      radioGain,
      cleanGain,
      pttGain,
      destination
    ].filter(Boolean);

    /** Retorna nível normalizado (0.0 a 1.0) focado na faixa de voz para o anel VU. */
    function getVoiceLevel() {
      if (destroyed || !analyser || !frequencyData) return 0;
      analyser.getByteFrequencyData(frequencyData);
      let sum = 0;
      const startBin = 2;
      const endBin = Math.min(40, frequencyData.length);
      for (let i = startBin; i < endBin; i += 1) {
        sum += frequencyData[i];
      }
      const avg = sum / Math.max(1, endBin - startBin);
      return Math.min(1, Math.max(0, (avg - 14) / 145));
    }

    /** Retorna nível RMS real no domínio do tempo (0.0 a 1.0) para detectar silêncio. */
    function getRmsLevel() {
      if (destroyed || !analyser || !timeDomainData) return 0;
      analyser.getByteTimeDomainData(timeDomainData);
      let sumSq = 0;
      for (let i = 0; i < timeDomainData.length; i += 1) {
        const normalized = (timeDomainData[i] - 128) / 128;
        sumSq += normalized * normalized;
      }
      return Math.sqrt(sumSq / timeDomainData.length);
    }

    /** Retoma o contexto se o celular o suspendeu (ligação, tela bloqueada, troca de fone). */
    async function resume() {
      if (destroyed) return false;
      if (ctx.state !== 'running') {
        try {
          await ctx.resume();
        } catch (_err) {
          return false;
        }
      }
      return ctx.state === 'running';
    }

    /**
     * Detector em tempo real de apito de microfonia (pico tonal estreito) + Noise Gate suave.
     * - Noise Gate atenua (-20 dB) ruído de caixa/colega distante nas pausas da fala para o
     *   compressor 8:1 não amplificar som de ambiente em loop.
     * - Notch dinâmico (Q=12, -18 dB) trava automaticamente na frequência do apito se surgir.
     */
    function startAntiFeedbackLoop() {
      if (antiFeedbackTimer || !analyser || !frequencyData || !timeDomainData) return;
      antiFeedbackTimer = setInterval(() => {
        if (destroyed || !transmitting || !antiFeedback || ctx.state !== 'running') {
          return;
        }

        // 1. Noise Gate suave baseado no RMS pré-gate
        const rms = getRmsLevel();
        let targetGate = 1;
        if (rms >= 0.011) {
          silentTicks = 0;
          targetGate = 1;
        } else if (rms < 0.007) {
          silentTicks += 1;
          if (silentTicks >= 4) {
            targetGate = 0.1;
          }
        }

        // 2. Detecção de pico tonal estreito de microfonia (400 Hz – 5500 Hz)
        analyser.getByteFrequencyData(frequencyData);
        const nyquist = (ctx.sampleRate || 48000) / 2;
        const binHz = nyquist / frequencyData.length;
        const minBin = Math.max(3, Math.floor(400 / binHz));
        const maxBin = Math.min(frequencyData.length - 4, Math.ceil(5500 / binHz));

        let peakBin = -1;
        let peakVal = 0;
        let peakProminence = 0;

        for (let i = minBin; i <= maxBin; i += 1) {
          const val = frequencyData[i];
          if (val < 145) continue;
          const neighbors =
            (frequencyData[i - 3] +
              frequencyData[i - 2] +
              frequencyData[i + 2] +
              frequencyData[i + 3]) /
            4;
          const prominence = val - neighbors;
          if (prominence > peakProminence && val > peakVal) {
            peakProminence = prominence;
            peakVal = val;
            peakBin = i;
          }
        }

        if (peakBin !== -1 && peakProminence >= 34) {
          const detectedHz = Math.max(350, Math.min(6000, peakBin * binHz));
          if (Math.abs(detectedHz - lastPeakHz) < binHz * 2.5) {
            howlTicks += 1;
          } else {
            howlTicks = 1;
            lastPeakHz = detectedHz;
          }
          calmTicks = 0;

          if (howlTicks >= 2) {
            rampTo(antiHowlNotch.frequency, detectedHz, ctx, 0.02);
            rampTo(antiHowlNotch.gain, -18, ctx, 0.025);
            targetGate = Math.min(targetGate, 0.55);
          }
        } else {
          howlTicks = 0;
          calmTicks += 1;
          if (calmTicks >= 8 && antiHowlNotch.gain.value < -0.5) {
            rampTo(antiHowlNotch.gain, 0, ctx, 0.12);
          }
        }

        rampTo(gateGain.gain, targetGate, ctx, targetGate < 1 ? 0.06 : 0.008);
      }, 75);
    }

    function stopAntiFeedbackLoop() {
      if (antiFeedbackTimer) {
        clearInterval(antiFeedbackTimer);
        antiFeedbackTimer = null;
      }
      silentTicks = 0;
      howlTicks = 0;
      calmTicks = 0;
    }

    function setAntiFeedback(enabled) {
      if (destroyed) return;
      antiFeedback = Boolean(enabled);
      if (!antiFeedback) {
        stopAntiFeedbackLoop();
        rampTo(gateGain.gain, 1, ctx, 0.02);
        rampTo(antiHowlNotch.gain, 0, ctx, 0.02);
      } else if (transmitting) {
        startAntiFeedbackLoop();
      }
    }

    function setTransmit(enabled) {
      if (destroyed) return;
      transmitting = Boolean(enabled);

      if (disableTimer) {
        clearTimeout(disableTimer);
        disableTimer = null;
      }

      if (ctx.state !== 'running') {
        resume();
      }

      if (transmitting) {
        if (outputTrack) outputTrack.enabled = true;
        rampTo(gateGain.gain, 1, ctx, 0.008);
        rampTo(pttGain.gain, 1, ctx, PTT_TIME_CONSTANT);
        if (antiFeedback) {
          startAntiFeedbackLoop();
        }
      } else {
        stopAntiFeedbackLoop();
        rampTo(pttGain.gain, 0, ctx, PTT_TIME_CONSTANT);
        // Após o fade-out, desativa a faixa: mute real na rede, sem clique audível
        disableTimer = setTimeout(() => {
          disableTimer = null;
          if (!transmitting && outputTrack) outputTrack.enabled = false;
        }, TRACK_DISABLE_DELAY_MS);
      }
    }

    function setRadioMode(enabled) {
      if (destroyed) return;
      radioMode = Boolean(enabled);
      rampTo(radioGain.gain, radioMode ? 1 : 0, ctx, MODE_TIME_CONSTANT);
      rampTo(cleanGain.gain, radioMode ? 0 : 1, ctx, MODE_TIME_CONSTANT);
    }

    function setInputGainDb(db) {
      if (destroyed) return;
      inputGainDb = clampGainDb(db);
      rampTo(input.gain, dbToLinearGain(inputGainDb), ctx, MODE_TIME_CONSTANT);
    }

    /**
     * Desconecta todos os nós, encerra a faixa processada e fecha o AudioContext
     * (se pertencer a este módulo). Não para a faixa crua: quem chamou getUserMedia
     * é responsável por ela.
     */
    function cleanup() {
      if (destroyed) return;
      destroyed = true;
      transmitting = false;

      if (disableTimer) {
        clearTimeout(disableTimer);
        disableTimer = null;
      }
      stopAntiFeedbackLoop();

      allNodes.forEach((node) => {
        try {
          node.disconnect();
        } catch (_err) {
          // Já desconectado
        }
      });

      outputStream.getTracks().forEach((track) => {
        try {
          track.stop();
        } catch (_err) {
          // Ignora
        }
      });

      if (shouldCloseContext && ctx.state !== 'closed') {
        ctx.close().catch(() => {});
      }
    }

    return {
      stream: outputStream,
      audioContext: ctx,
      ownsContext,
      setTransmit,
      setRadioMode,
      setAntiFeedback,
      setInputGainDb,
      getInputGainDb: () => inputGainDb,
      isRadioMode: () => radioMode,
      isAntiFeedback: () => antiFeedback,
      isTransmitting: () => transmitting,
      getVoiceLevel,
      getRmsLevel,
      hasRmsMeter: () => Boolean(analyser && timeDomainData),
      resume,
      cleanup
    };
  }

  global.createProcessedAudioStream = createProcessedAudioStream;
  global.VOICE_RADIO_PRESET = RADIO_PRESET;

  if (typeof module !== 'undefined' && module.exports) {
    module.exports = { createProcessedAudioStream, RADIO_PRESET };
  }
})(typeof window !== 'undefined' ? window : globalThis);
