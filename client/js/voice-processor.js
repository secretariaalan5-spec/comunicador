/**
 * Processador de Voz "Modo Rádio" — Web Audio API
 *
 * Recebe o MediaStream cru do microfone e devolve um MediaStream processado,
 * pronto para ir ao RTCPeerConnection. Pensado para igreja com banda e coral:
 * corta graves dos instrumentos, limpa o "embolado" do ambiente, realça as
 * consoantes e nivela a dinâmica como um rádio comunicador profissional.
 *
 * Cadeia (em série, mono):
 *
 *   Mic ─► Source ─► Entrada(mono) ─┬─► HPF 280 Hz ─► Peak 500 Hz −4.5 dB ─► Peak 3 kHz +4.5 dB
 *                                   │      ─► LPF 6.5 kHz ─► Compressor ─► [Ganho Rádio] ─┐
 *                                   └──────────────────────────────────► [Ganho Limpo] ─┤
 *                                                                                       ▼
 *                                                       [Ganho PTT (anti-clique)] ─► Destination ─► WebRTC
 *
 * - "Ganho Rádio" e "Ganho Limpo" fazem crossfade entre Modo Rádio e Áudio Limpo (bypass)
 *   sem estalos, permitindo comparar ao vivo.
 * - "Ganho PTT" abre/fecha a voz com setTargetAtTime (constante de 15 ms), sem cliques.
 *   Depois do fade-out a faixa processada também é desativada (track.enabled = false),
 *   garantindo mute real na rede.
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

  /** Força um nó a trabalhar em mono (downmix de entradas estéreo). */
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

  /**
   * Cria a cadeia de processamento e retorna o stream processado + controles.
   *
   * @param {MediaStream} rawStream - Stream cru do getUserMedia.
   * @param {Object} [options]
   * @param {AudioContext} [options.audioContext] - Contexto já desbloqueado por gesto do usuário
   *        (recomendado no iOS). Se omitido, um contexto novo é criado e fechado no cleanup().
   * @param {boolean} [options.radioMode=true] - true = EQ + compressor; false = áudio limpo (bypass).
   * @param {boolean} [options.closeContextOnCleanup] - Força fechar o contexto no cleanup()
   *        mesmo quando ele foi fornecido de fora.
   * @returns {{
   *   stream: MediaStream,
   *   audioContext: AudioContext,
   *   setTransmit: (enabled: boolean) => void,
   *   setRadioMode: (enabled: boolean) => void,
   *   isRadioMode: () => boolean,
   *   isTransmitting: () => boolean,
   *   resume: () => Promise<boolean>,
   *   cleanup: () => void
   * }}
   */
  function createProcessedAudioStream(rawStream, options = {}) {
    if (!rawStream || typeof rawStream.getAudioTracks !== 'function' || rawStream.getAudioTracks().length === 0) {
      throw new Error('createProcessedAudioStream: MediaStream sem faixa de áudio.');
    }

    const AudioCtx = global.AudioContext || global.webkitAudioContext;
    if (!options.audioContext && !AudioCtx) {
      throw new Error('createProcessedAudioStream: Web Audio API indisponível neste navegador.');
    }

    const ownsContext = !options.audioContext;
    const ctx = options.audioContext || new AudioCtx({ latencyHint: 'interactive' });
    const shouldCloseContext = ownsContext || options.closeContextOnCleanup === true;

    let radioMode = options.radioMode !== false;
    let transmitting = false;
    let destroyed = false;
    let disableTimer = null;

    // A faixa crua precisa ficar ativa para alimentar o grafo.
    // O mute acontece no Ganho PTT + na faixa processada (a que vai para a rede).
    rawStream.getAudioTracks().forEach((track) => {
      track.enabled = true;
    });

    // 1. Entrada (mono)
    const source = ctx.createMediaStreamSource(rawStream);
    const input = forceMono(ctx.createGain());
    input.gain.value = 1;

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
    pttGain.gain.value = 0;

    // 7. Saída
    const destination = forceMono(ctx.createMediaStreamDestination());

    chain([source, input, highpass, mudCut, presence, lowpass, compressor, radioGain, pttGain]);
    chain([input, cleanGain, pttGain]);
    pttGain.connect(destination);

    const outputStream = destination.stream;
    const outputTrack = outputStream.getAudioTracks()[0];
    if (outputTrack) {
      outputTrack.enabled = false; // Requisito: microfone inicia mutado
      if ('contentHint' in outputTrack) {
        try {
          outputTrack.contentHint = 'speech';
        } catch (_err) {
          // Ignora
        }
      }
    }

    const allNodes = [source, input, highpass, mudCut, presence, lowpass, compressor, radioGain, cleanGain, pttGain, destination];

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
        rampTo(pttGain.gain, 1, ctx, PTT_TIME_CONSTANT);
      } else {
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
      setTransmit,
      setRadioMode,
      isRadioMode: () => radioMode,
      isTransmitting: () => transmitting,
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
