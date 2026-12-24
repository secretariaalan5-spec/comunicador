/**
 * Feedback Sonoro e Medidor de Voz — Web Audio API
 *
 * Gera bipes curtos e discretos (sem arquivos MP3 externos) para abrir/fechar
 * o microfone no escuro dos bastidores e analisa o nível de voz local (VU).
 */
class AudioCues {
  constructor() {
    this.ctx = null;
    this.analyser = null;
    this.sourceNode = null;
    this.frequencyData = null;
    this.timeDomainData = null;
    this.suspendTimer = null;
  }

  /**
   * Cria ou retoma o AudioContext durante um gesto explícito do usuário
   * (ex.: clique em "Entrar na Sala" ou toque no PTT), destravando áudio em Android e iOS.
   */
  async unlock() {
    this.cancelScheduledSuspend();
    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) return false;

    if (!this.ctx || this.ctx.state === 'closed') {
      this.ctx = new AudioCtx();
    }

    if (this.ctx.state === 'suspended') {
      try {
        await this.ctx.resume();
      } catch (_err) {
        return false;
      }
    }

    return this.ctx.state === 'running';
  }

  cancelScheduledSuspend() {
    if (this.suspendTimer) {
      clearTimeout(this.suspendTimer);
      this.suspendTimer = null;
    }
  }

  /**
   * Suspende o AudioContext quando o operador não está transmitindo.
   * No iOS Safari, manter um AudioContext rodando após getUserMedia prende o
   * AVAudioSession em modo .playAndRecord ("em ligação" / bolinha laranja do mic).
   */
  async suspend() {
    this.cancelScheduledSuspend();
    if (!this.ctx || this.ctx.state !== 'running') return;
    try {
      await this.ctx.suspend();
    } catch (_err) {
      // Ignora
    }
  }

  scheduleSuspend(delayMs = 240) {
    this.cancelScheduledSuspend();
    this.suspendTimer = setTimeout(() => {
      this.suspendTimer = null;
      this.suspend();
    }, delayMs);
  }

  /**
   * Conecta o MediaStream local a um AnalyserNode para medir energia de voz.
   */
  attachLocalStream(stream) {
    if (!this.ctx || !stream) return;

    this.detachLocalStream();

    try {
      this.sourceNode = this.ctx.createMediaStreamSource(stream);
      this.analyser = this.ctx.createAnalyser();
      this.analyser.fftSize = 256;
      this.analyser.smoothingTimeConstant = 0.65;
      this.sourceNode.connect(this.analyser);
      this.frequencyData = new Uint8Array(this.analyser.frequencyBinCount);
      this.timeDomainData = new Uint8Array(this.analyser.fftSize);
    } catch (_err) {
      this.detachLocalStream();
    }
  }

  detachLocalStream() {
    if (this.sourceNode) {
      try {
        this.sourceNode.disconnect();
      } catch (_err) {
        // Ignora erro caso já tenha sido desconectado
      }
      this.sourceNode = null;
    }
    this.analyser = null;
    this.frequencyData = null;
    this.timeDomainData = null;
  }

  /**
   * Retorna nível normalizado (0.0 a 1.0) da voz captada pelo microfone.
   */
  getVoiceLevel() {
    if (!this.analyser || !this.frequencyData) return 0;

    this.analyser.getByteFrequencyData(this.frequencyData);
    // Foca na faixa de frequência da voz humana para ignorar subgraves do PA
    let sum = 0;
    const startBin = 2;
    const endBin = Math.min(40, this.frequencyData.length);
    for (let i = startBin; i < endBin; i += 1) {
      sum += this.frequencyData[i];
    }
    const avg = sum / Math.max(1, endBin - startBin);
    return Math.min(1, Math.max(0, (avg - 14) / 145));
  }

  /**
   * Retorna nível RMS real no domínio do tempo (0.0 a 1.0) para detectar silêncio
   * quando o áudio vai direto para o WebRTC (sem voice-processor).
   */
  getRmsLevel() {
    if (!this.analyser || !this.timeDomainData) return 0;

    this.analyser.getByteTimeDomainData(this.timeDomainData);
    let sumSq = 0;
    for (let i = 0; i < this.timeDomainData.length; i += 1) {
      const normalized = (this.timeDomainData[i] - 128) / 128;
      sumSq += normalized * normalized;
    }
    return Math.sqrt(sumSq / this.timeDomainData.length);
  }

  hasRmsMeter() {
    return Boolean(this.analyser && this.timeDomainData);
  }

  /**
   * Bipe curto ascendente discreto ao abrir o microfone (início de TX).
   */
  playTxStart() {
    this._playTone({
      startFreq: 760,
      endFreq: 980,
      duration: 0.065,
      gain: 0.08,
      type: 'sine'
    });
  }

  /**
   * Roger beep curto descendente discreto ao fechar o microfone (fim de TX).
   */
  playTxEnd() {
    this._playTone({
      startFreq: 860,
      endFreq: 560,
      duration: 0.08,
      gain: 0.065,
      type: 'sine'
    });
  }

  /**
   * Tom sutil para indicar entrada de novo operador na sala.
   */
  playPeerJoin() {
    this._playTone({
      startFreq: 520,
      endFreq: 660,
      duration: 0.09,
      gain: 0.04,
      type: 'triangle'
    });
  }

  _playTone({ startFreq, endFreq, duration, gain, type }) {
    if (!this.ctx || this.ctx.state !== 'running') return;

    try {
      const now = this.ctx.currentTime;
      const osc = this.ctx.createOscillator();
      const amp = this.ctx.createGain();

      osc.type = type || 'sine';
      osc.frequency.setValueAtTime(startFreq, now);
      osc.frequency.exponentialRampToValueAtTime(endFreq, now + duration);

      amp.gain.setValueAtTime(0.0001, now);
      amp.gain.exponentialRampToValueAtTime(gain, now + 0.01);
      amp.gain.exponentialRampToValueAtTime(0.0001, now + duration);

      osc.connect(amp);
      amp.connect(this.ctx.destination);

      osc.start(now);
      osc.stop(now + duration + 0.02);
    } catch (_err) {
      // Silencioso em caso de restrição temporária do navegador
    }
  }

  destroy() {
    this.cancelScheduledSuspend();
    this.detachLocalStream();
    if (this.ctx) {
      try {
        this.ctx.close();
      } catch (_err) {
        // Ignora
      }
      this.ctx = null;
    }
  }
}

window.AudioCues = AudioCues;
