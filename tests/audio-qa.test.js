#!/usr/bin/env node
/**
 * Suíte permanente de QA de Áudio — Backstage Intercom
 *
 * Executa sem dependências externas:
 *   node tests/audio-qa.test.js
 *
 * Cobre os 10 itens obrigatórios de auditoria para iOS Safari/WebKit,
 * microfones USB-C e headsets Bluetooth, com mock estrito de AudioContext
 * que LANÇA erro explícito se createMediaStreamSource(stream) for chamado
 * duas vezes para o mesmo MediaStream no mesmo AudioContext.
 */
'use strict';

const assert = require('node:assert/strict');
const fs = require('node:fs');
const path = require('node:path');
const vm = require('node:vm');

const CLIENT_JS_DIR = path.resolve(__dirname, '..', 'client', 'js');
const VOICE_PROCESSOR_PATH = path.join(CLIENT_JS_DIR, 'voice-processor.js');
const AUDIO_CUES_PATH = path.join(CLIENT_JS_DIR, 'audio-cues.js');
const WEBRTC_PATH = path.join(CLIENT_JS_DIR, 'webrtc.js');
const APP_PATH = path.join(CLIENT_JS_DIR, 'app.js');

const VOICE_PROCESSOR_CODE = fs.readFileSync(VOICE_PROCESSOR_PATH, 'utf8');
const AUDIO_CUES_CODE = fs.readFileSync(AUDIO_CUES_PATH, 'utf8');
const WEBRTC_CODE = fs.readFileSync(WEBRTC_PATH, 'utf8');
const APP_CODE = fs.readFileSync(APP_PATH, 'utf8');

// ============================================================================
// Utilitários e Mocks Estritos (Web Audio API + MediaStream + WebRTC)
// ============================================================================

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function createFakeTrack({
  id = `track-${Math.random().toString(36).slice(2, 8)}`,
  kind = 'audio',
  label = 'USB-C Mic',
  sampleRate = 48000,
  deviceId = 'usb-mic-1',
  enabled = true
} = {}) {
  const listeners = new Map();
  const track = {
    id,
    kind,
    label,
    enabled,
    readyState: 'live',
    contentHint: '',
    stopCalls: 0,
    getSettings() {
      return { sampleRate, deviceId };
    },
    stop() {
      this.stopCalls += 1;
      this.readyState = 'ended';
    },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      if (listeners.has(type)) listeners.get(type).delete(fn);
    },
    dispatchEvent(type) {
      const set = listeners.get(type);
      if (!set) return;
      for (const fn of Array.from(set)) {
        fn({ type, target: track });
      }
    }
  };
  return track;
}

function createFakeStream(tracks = [createFakeTrack()]) {
  return {
    id: `stream-${Math.random().toString(36).slice(2, 8)}`,
    getTracks: () => tracks.slice(),
    getAudioTracks: () => tracks.filter((t) => t.kind === 'audio')
  };
}

function createFakeAudioParam(initialValue = 0) {
  return {
    value: initialValue,
    scheduled: [],
    cancelScheduledValues(t) {
      this.scheduled.push({ op: 'cancel', t });
    },
    setValueAtTime(v, t) {
      this.value = v;
      this.scheduled.push({ op: 'set', v, t });
    },
    setTargetAtTime(v, t, tc) {
      this.value = v;
      this.scheduled.push({ op: 'target', v, t, tc });
    },
    exponentialRampToValueAtTime(v, t) {
      this.value = v;
      this.scheduled.push({ op: 'exp', v, t });
    }
  };
}

function createFakeNode(kind, extra = {}) {
  const mutatedChannelProps = [];
  const state = {
    channelCount: extra.defaultChannelCount ?? 2,
    channelCountMode: extra.defaultChannelCountMode ?? 'max',
    channelInterpretation: extra.defaultChannelInterpretation ?? 'speakers'
  };
  const node = {
    kind,
    connectedTo: [],
    disconnected: false,
    mutatedChannelProps,
    connect(target) {
      this.connectedTo.push(target);
      return target;
    },
    disconnect() {
      this.disconnected = true;
      this.connectedTo = [];
      if (typeof extra.onDisconnect === 'function') extra.onDisconnect();
    },
    ...extra
  };
  delete node.onDisconnect;
  delete node.defaultChannelCount;
  delete node.defaultChannelCountMode;
  delete node.defaultChannelInterpretation;

  for (const prop of ['channelCount', 'channelCountMode', 'channelInterpretation']) {
    Object.defineProperty(node, prop, {
      enumerable: true,
      configurable: true,
      get() {
        return state[prop];
      },
      set(v) {
        mutatedChannelProps.push({ prop, value: v });
        state[prop] = v;
      }
    });
  }
  return node;
}

/**
 * Cria uma classe mock de AudioContext que:
 * - LANÇA erro explícito se createMediaStreamSource(stream) for chamado 2x
 *   para o mesmo MediaStream no mesmo AudioContext (tanto simultâneo quanto
 *   após disconnect(), simulando o comportamento estrito do WebKit/iOS Safari).
 * - Registra todas as instâncias criadas, chamadas a close() e nós criados.
 */
function createStrictAudioContextClass({
  defaultSampleRate = 48000,
  initialState = 'running',
  resumeBehavior = 'resolve-running', // 'resolve-running' | 'stay-suspended' | 'reject' | 'custom'
  onResume = null,
  getRmsFillByte = () => 128, // 128 = silêncio absoluto
  getFreqFill = null
} = {}) {
  const instances = [];

  class StrictAudioContext {
    constructor(opts = {}) {
      this.sampleRate = opts.sampleRate || defaultSampleRate;
      this.latencyHint = opts.latencyHint;
      this.state = initialState;
      this.currentTime = 0;
      this.closedCount = 0;
      this.resumeCount = 0;
      this.sourceCalls = [];
      this.destinations = [];
      this.analysers = [];
      this.nodes = [];
      this.destination = createFakeNode('AudioDestinationNode');
      // WeakMap<MediaStream, { count: number, active: boolean }>
      this._streamSources = new WeakMap();
      instances.push(this);
    }

    async resume() {
      this.resumeCount += 1;
      if (typeof onResume === 'function') {
        return onResume(this);
      }
      if (resumeBehavior === 'reject') {
        throw new Error('AudioContext.resume() rejected');
      }
      if (resumeBehavior === 'stay-suspended') {
        this.state = 'suspended';
        return;
      }
      this.state = 'running';
    }

    async suspend() {
      if (this.state === 'running') {
        this.state = 'suspended';
      }
    }

    async close() {
      this.closedCount += 1;
      this.state = 'closed';
    }

    createMediaStreamSource(stream) {
      const existing = this._streamSources.get(stream);
      if (existing) {
        const mode = existing.active ? 'SIMULTÂNEO (ativo)' : 'SEQUENCIAL (após disconnect)';
        const err = new Error(
          `DOUBLE_MEDIA_STREAM_SOURCE [${mode}]: createMediaStreamSource() chamado novamente para o mesmo MediaStream (${stream.id}) no mesmo AudioContext (rate=${this.sampleRate}).`
        );
        err.code = 'DOUBLE_MEDIA_STREAM_SOURCE';
        err.mode = existing.active ? 'simultaneous' : 'sequential';
        existing.count += 1;
        this.sourceCalls.push({ stream, duplicate: true, mode: err.mode });
        throw err;
      }
      const record = { count: 1, active: true };
      this._streamSources.set(stream, record);
      this.sourceCalls.push({ stream, duplicate: false });

      const node = createFakeNode('MediaStreamAudioSourceNode', {
        onDisconnect: () => {
          record.active = false;
        }
      });
      this.nodes.push(node);
      return node;
    }

    createGain() {
      const node = createFakeNode('GainNode', { gain: createFakeAudioParam(1) });
      this.nodes.push(node);
      return node;
    }

    createBiquadFilter() {
      const node = createFakeNode('BiquadFilterNode', {
        type: 'allpass',
        frequency: createFakeAudioParam(350),
        Q: createFakeAudioParam(1),
        gain: createFakeAudioParam(0)
      });
      this.nodes.push(node);
      return node;
    }

    createDynamicsCompressor() {
      const node = createFakeNode('DynamicsCompressorNode', {
        threshold: createFakeAudioParam(-24),
        knee: createFakeAudioParam(30),
        ratio: createFakeAudioParam(12),
        attack: createFakeAudioParam(0.003),
        release: createFakeAudioParam(0.25)
      });
      this.nodes.push(node);
      return node;
    }

    createAnalyser() {
      const node = createFakeNode('AnalyserNode', {
        fftSize: 256,
        smoothingTimeConstant: 0.8,
        get frequencyBinCount() {
          return this.fftSize / 2;
        },
        getByteFrequencyData(arr) {
          if (typeof getFreqFill === 'function') {
            getFreqFill(arr);
          } else {
            arr.fill(0);
          }
        },
        getByteTimeDomainData(arr) {
          const byte = getRmsFillByte();
          if (typeof byte === 'function') {
            byte(arr);
          } else {
            arr.fill(byte);
          }
        }
      });
      this.analysers.push(node);
      this.nodes.push(node);
      return node;
    }

    createMediaStreamDestination() {
      const outTrack = createFakeTrack({
        label: 'Processed Output',
        sampleRate: this.sampleRate,
        deviceId: 'processed'
      });
      const outStream = createFakeStream([outTrack]);
      const node = createFakeNode('MediaStreamAudioDestinationNode', {
        stream: outStream,
        defaultChannelCount: 2,
        defaultChannelCountMode: 'explicit',
        defaultChannelInterpretation: 'speakers'
      });
      this.destinations.push(node);
      this.nodes.push(node);
      return node;
    }

    createOscillator() {
      return createFakeNode('OscillatorNode', {
        type: 'sine',
        frequency: createFakeAudioParam(440),
        start() {},
        stop() {}
      });
    }
  }

  StrictAudioContext.instances = instances;
  return StrictAudioContext;
}

function createFakePeerConnection(label = 'peer-1') {
  const replaceLog = [];
  let senderTrack = null;
  const sender = {
    get track() {
      return senderTrack;
    },
    async replaceTrack(nextTrack) {
      replaceLog.push({
        label,
        track: nextTrack,
        trackId: nextTrack ? nextTrack.id : null,
        trackEnabledAtCall: nextTrack ? nextTrack.enabled : null,
        at: Date.now()
      });
      senderTrack = nextTrack;
    }
  };
  const receiver = { track: { kind: 'audio' } };
  const transceiver = { sender, receiver, direction: 'sendrecv' };
  const pc = {
    iceConnectionState: 'connected',
    connectionState: 'connected',
    signalingState: 'stable',
    replaceLog,
    addTransceiver() {
      return transceiver;
    },
    getTransceivers() {
      return [transceiver];
    },
    getSenders() {
      return [sender];
    },
    close() {
      this.iceConnectionState = 'closed';
      this.connectionState = 'closed';
    }
  };
  return { pc, sender, transceiver, replaceLog };
}

function createHarness({
  audioCtxOptions = {},
  getUserMediaImpl = null,
  enumerateDevicesImpl = null,
  wrapCreateProcessor = null
} = {}) {
  const StrictAudioContext = createStrictAudioContextClass(audioCtxOptions);
  const gUMCalls = [];
  const processorCalls = [];

  const navigatorMock = {
    mediaDevices: {
      async getUserMedia(constraints) {
        gUMCalls.push(JSON.parse(JSON.stringify(constraints)));
        if (getUserMediaImpl) return getUserMediaImpl(constraints, gUMCalls.length);
        return createFakeStream([createFakeTrack()]);
      },
      async enumerateDevices() {
        if (enumerateDevicesImpl) return enumerateDevicesImpl();
        return [];
      },
      addEventListener() {}
    }
  };

  const windowObj = {
    AudioContext: StrictAudioContext,
    webkitAudioContext: StrictAudioContext,
    navigator: navigatorMock,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval
  };

  const sandbox = {
    window: windowObj,
    globalThis: windowObj,
    navigator: navigatorMock,
    AudioContext: StrictAudioContext,
    webkitAudioContext: StrictAudioContext,
    console,
    setTimeout,
    clearTimeout,
    setInterval,
    clearInterval,
    RTCPeerConnection: function MockPC() {
      return createFakePeerConnection().pc;
    },
    RTCSessionDescription: function MockDesc(d) {
      return d;
    },
    RTCIceCandidate: function MockCand(c) {
      return c;
    },
    MediaStream: function MockMS(tracks) {
      return createFakeStream(tracks);
    }
  };

  vm.createContext(sandbox);
  vm.runInContext(VOICE_PROCESSOR_CODE, sandbox, { filename: 'voice-processor.js' });
  vm.runInContext(AUDIO_CUES_CODE, sandbox, { filename: 'audio-cues.js' });
  vm.runInContext(WEBRTC_CODE, sandbox, { filename: 'webrtc.js' });

  const rawCreateProcessor = windowObj.createProcessedAudioStream;
  windowObj.createProcessedAudioStream = function trackedCreate(rawStream, opts) {
    const proc = wrapCreateProcessor
      ? wrapCreateProcessor(rawCreateProcessor, rawStream, opts)
      : rawCreateProcessor(rawStream, opts);
    let cleaned = false;
    const origCleanup = proc.cleanup;
    proc.cleanup = function trackedCleanup() {
      cleaned = true;
      return origCleanup.call(this);
    };
    const record = {
      proc,
      rawStream,
      opts,
      get cleaned() {
        return cleaned;
      }
    };
    processorCalls.push(record);
    return proc;
  };

  function addConnectedPeer(mesh, peerId = 'peer-b') {
    const peerMock = createFakePeerConnection(peerId);
    mesh.peers.set(peerId, {
      pc: peerMock.pc,
      audioSender: peerMock.sender,
      audioEl: null,
      pendingCandidates: [],
      restartTimer: null,
      restartAttempts: 0
    });
    return peerMock;
  }

  return {
    window: windowObj,
    StrictAudioContext,
    createProcessedAudioStream: windowObj.createProcessedAudioStream,
    AudioCues: windowObj.AudioCues,
    WebRTCMesh: windowObj.WebRTCMesh,
    gUMCalls,
    processorCalls,
    addConnectedPeer
  };
}

// ============================================================================
// Execução dos 10 itens do checklist obrigatório
// ============================================================================

const results = [];

async function runCheck(id, title, fn) {
  try {
    const detail = await fn();
    results.push({ id, title, passed: true, detail: detail || 'OK' });
    console.log(`[PASS] #${id} ${title}${detail ? ` — ${detail}` : ''}`);
  } catch (err) {
    results.push({ id, title, passed: false, error: err && err.message ? err.message : String(err) });
    console.log(`[FAIL] #${id} ${title}\n       -> ${err && err.message ? err.message : err}`);
  }
}

async function main() {
  console.log('=== QA de Áudio — Backstage Intercom ===\n');

  // --------------------------------------------------------------------------
  // #1: Nunca ocorrer duplo createMediaStreamSource(rawStream) no mesmo AudioContext
  // --------------------------------------------------------------------------
  await runCheck(
    1,
    'Único createMediaStreamSource(rawStream) por AudioContext (incl. app.js)',
    async () => {
      // 1a. voice-processor.js usa apenas 1 createMediaStreamSource (VU + RMS + DSP compartilham).
      const h1 = createHarness();
      const sharedCtx = new h1.StrictAudioContext({ sampleRate: 48000 });
      const rawStream = createFakeStream([createFakeTrack({ sampleRate: 48000 })]);
      const proc = h1.createProcessedAudioStream(rawStream, { audioContext: sharedCtx, radioMode: true });
      assert.equal(sharedCtx.sourceCalls.length, 1, 'voice-processor deve chamar createMediaStreamSource apenas 1x');
      assert.equal(sharedCtx.analysers.length, 1, 'voice-processor deve criar 1 AnalyserNode integrado');
      proc.cleanup();

      // 1b. Simula fluxo do app.js: Áudio Limpo -> toggleRadioMode(true) ao vivo
      // Verifica se app.js faz detachLocalStream() antes de setRadioMode(true).
      const toggleFnMatch = APP_CODE.match(/function toggleRadioMode\(\)\s*\{[\s\S]*?\n\s*\}/);
      assert.ok(toggleFnMatch, 'toggleRadioMode() não encontrado em app.js');
      const toggleBody = toggleFnMatch[0];
      const detachesBeforeEnable = /detachLocalStream\s*\(/.test(toggleBody);

      const h2 = createHarness();
      const audioCues = new h2.AudioCues();
      await audioCues.unlock();
      const rawStream2 = createFakeStream([createFakeTrack({ sampleRate: 48000 })]);
      const mesh = new h2.WebRTCMesh({
        audioContext: audioCues.ctx,
        radioMode: false,
        getExternalRms: () => audioCues.getRmsLevel()
      });
      h2.addConnectedPeer(mesh, 'peer-1');
      h2.window.navigator.mediaDevices.getUserMedia = async () => rawStream2;
      const startRes = await mesh.setTransmit(true);
      assert.equal(startRes.usesDirectRawTrack, true);

      // Como app.js:720 faz no caminho direto:
      audioCues.attachLocalStream(startRes.rawStream);
      assert.equal(audioCues.ctx.sourceCalls.length, 1);

      // Como app.js:992 faz ao clicar "Modo Rádio" ao vivo:
      if (detachesBeforeEnable) {
        audioCues.detachLocalStream();
      }
      const modeOk = mesh.setRadioMode(true);
      await sleep(30);

      // Verifica se houve erro de duplo createMediaStreamSource capturado pelo catch interno
      const allDupes = h2.StrictAudioContext.instances.flatMap((c) => c.sourceCalls.filter((s) => s.duplicate));
      const procRec = h2.processorCalls[0];
      assert.equal(modeOk, true);
      assert.ok(procRec, 'Modo Rádio ao vivo deve criar voiceProcessor');
      assert.equal(procRec.opts.forceNewContext, true, 'Clean -> Radio ao vivo deve usar forceNewContext: true');
      assert.notEqual(
        procRec.proc.audioContext,
        audioCues.ctx,
        'Clean -> Radio ao vivo deve isolar o processador em novo AudioContext'
      );
      assert.equal(
        procRec.proc.isTransmitting(),
        true,
        'Processor criado com startEnabled: true deve reportar isTransmitting() === true'
      );
      assert.equal(audioCues.sourceNode, null, 'audioCues deve estar desconectado no Modo Rádio');

      await mesh.destroy();
      assert.equal(procRec.proc.audioContext.closedCount, 1, 'Novo AudioContext do live toggle deve fechar no destroy()');
      assert.equal(audioCues.ctx.closedCount, 0, 'AudioContext compartilhado do AudioCues não deve ser fechado pelo WebRTCMesh');
      audioCues.destroy();

      assert.equal(
        allDupes.length,
        0,
        `Duplo createMediaStreamSource (${allDupes.map((d) => d.mode).join(', ')}) ao alternar Áudio Limpo -> Modo Rádio ao vivo!`
      );
      assert.ok(
        detachesBeforeEnable,
        'app.js toggleRadioMode() precisa chamar state.audioCues.detachLocalStream() ao ativar Modo Rádio ao vivo.'
      );
      return '1 createMediaStreamSource por AudioContext (forceNewContext: true no Clean -> Radio ao vivo)';
    }
  );

  // --------------------------------------------------------------------------
  // #2: Proteção contra descasamento de sampleRate (48 kHz vs 44.1 kHz USB-C)
  // --------------------------------------------------------------------------
  await runCheck(
    2,
    'Descasamento de sampleRate (48 kHz vs 44.1 kHz) cria e fecha novo AudioContext',
    async () => {
      const h = createHarness({ audioCtxOptions: { defaultSampleRate: 48000 } });
      const ctx48 = new h.StrictAudioContext({ sampleRate: 48000 });
      const usbTrack44 = createFakeTrack({ label: 'USB-C 44.1k', sampleRate: 44100 });
      const usbStream = createFakeStream([usbTrack44]);

      const procMismatch = h.createProcessedAudioStream(usbStream, {
        audioContext: ctx48,
        radioMode: true
      });
      assert.equal(procMismatch.ownsContext, true, 'Deveria criar AudioContext próprio quando sampleRate diverge');
      assert.notEqual(procMismatch.audioContext, ctx48, 'Não pode reusar ctx 48 kHz para faixa 44.1 kHz');
      assert.equal(procMismatch.audioContext.sampleRate, 44100, 'Novo ctx deve estar alinhado em 44100 Hz');
      assert.equal(ctx48.sourceCalls.length, 0, 'ctx 48 kHz não deve receber createMediaStreamSource');

      procMismatch.cleanup();
      assert.equal(procMismatch.audioContext.closedCount, 1, 'Novo ctx 44.1 kHz deve ser fechado no cleanup()');
      assert.equal(ctx48.closedCount, 0, 'ctx externo 48 kHz NÃO deve ser fechado no cleanup()');

      // Caso oposto: taxas iguais (48 kHz == 48 kHz) devem reusar sem fechar
      const track48 = createFakeTrack({ sampleRate: 48000 });
      const stream48 = createFakeStream([track48]);
      const procMatch = h.createProcessedAudioStream(stream48, { audioContext: ctx48, radioMode: true });
      assert.equal(procMatch.ownsContext, false, 'Deve reusar ctx quando sampleRate coincide');
      assert.equal(procMatch.audioContext, ctx48);
      procMatch.cleanup();
      assert.equal(ctx48.closedCount, 0, 'ctx compartilhado não deve ser fechado no cleanup()');

      return '48 kHz vs 44.1 kHz alinhado para 44100 Hz e fechado no cleanup()';
    }
  );

  // --------------------------------------------------------------------------
  // #3: MediaStreamAudioDestinationNode NÃO tem channelCountMode alterado
  // --------------------------------------------------------------------------
  await runCheck(
    3,
    'MediaStreamAudioDestinationNode não tem channelCountMode alterado por forceMono()',
    async () => {
      const h = createHarness();
      const ctx = new h.StrictAudioContext({ sampleRate: 48000 });
      const rawStream = createFakeStream([createFakeTrack({ sampleRate: 48000 })]);
      const proc = h.createProcessedAudioStream(rawStream, { audioContext: ctx, radioMode: true });

      assert.equal(ctx.destinations.length, 1);
      const dest = ctx.destinations[0];
      assert.equal(
        dest.mutatedChannelProps.length,
        0,
        `Propriedades de canal alteradas no destination: ${JSON.stringify(dest.mutatedChannelProps)}`
      );

      // Garante que os nós intermediários (ex.: GainNode) continuam sendo forçados para mono
      const gainNodes = ctx.nodes.filter((n) => n.kind === 'GainNode');
      assert.ok(
        gainNodes.some((n) => n.channelCount === 1 && n.channelCountMode === 'explicit'),
        'Nós intermediários devem continuar recebendo forceMono()'
      );
      proc.cleanup();
      return 'destination intacto; nós intermediários em mono';
    }
  );

  // --------------------------------------------------------------------------
  // #4: Modo Áudio Limpo (radioMode = false) envia rawTrack direto sem Web Audio
  // --------------------------------------------------------------------------
  await runCheck(
    4,
    'Modo Áudio Limpo (radioMode = false) envia rawTrack direto sem createProcessedAudioStream',
    async () => {
      const rawTrack = createFakeTrack({ id: 'raw-clean-1', sampleRate: 48000 });
      const rawStream = createFakeStream([rawTrack]);
      const h = createHarness({ getUserMediaImpl: async () => rawStream });
      const ctx = new h.StrictAudioContext({ sampleRate: 48000 });
      const mesh = new h.WebRTCMesh({ audioContext: ctx, radioMode: false });
      const peer = h.addConnectedPeer(mesh, 'peer-clean');

      const res = await mesh.setTransmit(true);
      assert.equal(res.active, true);
      assert.equal(res.usesDirectRawTrack, true);
      assert.equal(res.inputInfo.directPath, true);
      assert.equal(h.processorCalls.length, 0, 'createProcessedAudioStream NÃO deve ser chamado em radioMode=false');
      assert.equal(mesh.voiceProcessor, null);
      assert.equal(peer.replaceLog.length, 1);
      assert.equal(peer.replaceLog[0].track, rawTrack, 'replaceTrack deve receber exatamente rawTrack');
      assert.equal(peer.replaceLog[0].trackEnabledAtCall, true, 'rawTrack deve estar enabled=true');

      await mesh.setTransmit(false);
      mesh.destroy();
      return 'bypass REAL confirmado (0 chamadas a createProcessedAudioStream)';
    }
  );

  // --------------------------------------------------------------------------
  // #5: Modo Rádio (radioMode = true): outputTrack.enabled = true ANTES de replaceTrack
  // --------------------------------------------------------------------------
  await runCheck(
    5,
    'Modo Rádio: outputTrack.enabled = true ocorre ANTES de sender.replaceTrack(outputTrack)',
    async () => {
      const rawTrack = createFakeTrack({ id: 'raw-radio-1', sampleRate: 48000 });
      const rawStream = createFakeStream([rawTrack]);
      const h = createHarness({ getUserMediaImpl: async () => rawStream });
      const ctx = new h.StrictAudioContext({ sampleRate: 48000 });
      const mesh = new h.WebRTCMesh({ audioContext: ctx, radioMode: true });
      const peer = h.addConnectedPeer(mesh, 'peer-radio');

      const res = await mesh.setTransmit(true);
      assert.equal(res.active, true);
      assert.equal(res.usesDirectRawTrack, false);
      assert.equal(h.processorCalls.length, 1);

      const outputTrack = h.processorCalls[0].proc.stream.getAudioTracks()[0];
      assert.equal(peer.replaceLog.length, 1);
      assert.equal(peer.replaceLog[0].track, outputTrack, 'replaceTrack deve receber outputTrack processada');
      assert.equal(
        peer.replaceLog[0].trackEnabledAtCall,
        true,
        'outputTrack.enabled precisa já ser true NO MOMENTO da chamada sender.replaceTrack()'
      );

      mesh.destroy();
      return 'outputTrack.enabled=true confirmado antes de replaceTrack()';
    }
  );

  // --------------------------------------------------------------------------
  // #6: Fallback automático para rawTrack se processor.resume() não atingir 'running'
  // --------------------------------------------------------------------------
  await runCheck(
    6,
    'Fallback automático para rawTrack quando processor.resume() não coloca AudioContext em running',
    async () => {
      // Caso 6a: resume() mantém estado 'suspended'
      const rawTrackA = createFakeTrack({ id: 'raw-fallback-a', sampleRate: 48000 });
      const hA = createHarness({
        audioCtxOptions: { initialState: 'suspended', resumeBehavior: 'stay-suspended' },
        getUserMediaImpl: async () => createFakeStream([rawTrackA])
      });
      const ctxA = new hA.StrictAudioContext({ sampleRate: 48000 });
      const meshA = new hA.WebRTCMesh({ audioContext: ctxA, radioMode: true });
      const peerA = hA.addConnectedPeer(meshA, 'peer-fb-a');

      const resA = await meshA.setTransmit(true);
      assert.equal(resA.active, true);
      assert.equal(resA.usesDirectRawTrack, true, 'Deve cair para caminho direto se resume() ficar suspended');
      assert.equal(resA.inputInfo.directPath, true);
      assert.equal(meshA.voiceProcessor, null);
      assert.equal(hA.processorCalls[0].cleaned, true, 'processor deve sofrer cleanup() no fallback');
      assert.equal(peerA.replaceLog[0].track, rawTrackA);
      assert.equal(peerA.replaceLog[0].trackEnabledAtCall, true);
      meshA.destroy();

      // Caso 6b: resume() lança exceção
      const rawTrackB = createFakeTrack({ id: 'raw-fallback-b', sampleRate: 48000 });
      const hB = createHarness({
        audioCtxOptions: { initialState: 'suspended', resumeBehavior: 'reject' },
        getUserMediaImpl: async () => createFakeStream([rawTrackB])
      });
      const ctxB = new hB.StrictAudioContext({ sampleRate: 48000 });
      const meshB = new hB.WebRTCMesh({ audioContext: ctxB, radioMode: true });
      const peerB = hB.addConnectedPeer(meshB, 'peer-fb-b');

      const resB = await meshB.setTransmit(true);
      assert.equal(resB.active, true);
      assert.equal(resB.usesDirectRawTrack, true, 'Deve cair para caminho direto se resume() rejeitar');
      assert.equal(hB.processorCalls[0].cleaned, true);
      assert.equal(peerB.replaceLog[0].track, rawTrackB);
      meshB.destroy();

      // Caso 6c: resume() retorna true mentirosamente enquanto state !== 'running'
      const rawTrackC = createFakeTrack({ id: 'raw-fallback-c', sampleRate: 48000 });
      const hC = createHarness({
        getUserMediaImpl: async () => createFakeStream([rawTrackC]),
        wrapCreateProcessor: (orig, s, o) => {
          const p = orig(s, o);
          p.audioContext.state = 'interrupted';
          p.resume = async () => true;
          return p;
        }
      });
      const ctxC = new hC.StrictAudioContext({ sampleRate: 48000 });
      const meshC = new hC.WebRTCMesh({ audioContext: ctxC, radioMode: true });
      const peerC = hC.addConnectedPeer(meshC, 'peer-fb-c');

      const resC = await meshC.setTransmit(true);
      assert.equal(resC.usesDirectRawTrack, true, 'Deve validar processor.audioContext.state === "running"');
      assert.equal(hC.processorCalls[0].cleaned, true);
      assert.equal(peerC.replaceLog[0].track, rawTrackC);
      meshC.destroy();

      return 'fallback OK para suspended, reject e state=interrupted';
    }
  );

  // --------------------------------------------------------------------------
  // #7: Constraints não forçam channelCount: 1 + fallback OverconstrainedError / NotFoundError
  // --------------------------------------------------------------------------
  await runCheck(
    7,
    'Constraints sem channelCount: 1 e fallback OverconstrainedError/NotFoundError limpa deviceId',
    async () => {
      for (const errName of ['OverconstrainedError', 'NotFoundError']) {
        const fallbackTrack = createFakeTrack({ label: 'Built-in Mic', deviceId: 'default' });
        const h = createHarness({
          getUserMediaImpl: async (_constraints, attempt) => {
            if (attempt === 1) {
              const e = new Error(errName);
              e.name = errName;
              throw e;
            }
            return createFakeStream([fallbackTrack]);
          }
        });
        const mesh = new h.WebRTCMesh({
          radioMode: false,
          selectedDeviceId: 'usb-removed-123'
        });
        h.addConnectedPeer(mesh, 'peer-7');

        const res = await mesh.setTransmit(true);
        assert.equal(h.gUMCalls.length, 2, `Esperava 2 chamadas gUM para ${errName}`);

        const first = h.gUMCalls[0].audio;
        const second = h.gUMCalls[1].audio;
        assert.equal('channelCount' in first, false, '1ª chamada NÃO deve forçar channelCount');
        assert.equal('channelCount' in second, false, '2ª chamada NÃO deve forçar channelCount');
        assert.deepEqual(first.deviceId, { exact: 'usb-removed-123' });
        assert.equal('deviceId' in second, false, 'Fallback deve remover deviceId');
        assert.equal(mesh.selectedDeviceId, '', 'selectedDeviceId deve ser limpo');
        assert.equal(res.fallbackToDefaultDevice, true);
        mesh.destroy();
      }

      // Se o fallback sem deviceId TAMBÉM falhar, wantTransmit precisa voltar a false
      const hFail = createHarness({
        getUserMediaImpl: async () => {
          const e = new Error('NotFoundError');
          e.name = 'NotFoundError';
          throw e;
        }
      });
      const meshFail = new hFail.WebRTCMesh({
        radioMode: false,
        selectedDeviceId: 'usb-removed-999'
      });
      await assert.rejects(() => meshFail.setTransmit(true), { name: 'NotFoundError' });
      assert.equal(meshFail.wantTransmit, false, 'wantTransmit deve ser resetado se o fallback também falhar');
      assert.equal(meshFail.selectedDeviceId, '');
      meshFail.destroy();

      return 'sem channelCount: 1, fallback limpo e wantTransmit resetado em falha dupla';
    }
  );

  // --------------------------------------------------------------------------
  // #8: Monitor de silêncio RMS: retried-without-filters (1x) e still-silent
  // --------------------------------------------------------------------------
  await runCheck(
    8,
    'Monitor de silêncio RMS tenta 1x sem filtros (retried-without-filters) e emite still-silent',
    async () => {
      const events = [];
      let rmsByte = 128; // silêncio real (RMS = 0)
      const h = createHarness({
        audioCtxOptions: { getRmsFillByte: () => rmsByte },
        getUserMediaImpl: async (_c, attempt) =>
          createFakeStream([createFakeTrack({ id: `rms-raw-${attempt}`, sampleRate: 48000 })])
      });
      const ctx = new h.StrictAudioContext({ sampleRate: 48000 });
      const mesh = new h.WebRTCMesh({
        audioContext: ctx,
        radioMode: true,
        disableSystemFilters: false,
        onSilenceDetected: (ev) => events.push(ev)
      });
      h.addConnectedPeer(mesh, 'peer-8');

      await mesh.setTransmit(true);
      assert.equal(h.gUMCalls[0].audio.echoCancellation, true);
      assert.equal(h.gUMCalls[0].audio.noiseSuppression, true);
      assert.equal(h.gUMCalls[0].audio.autoGainControl, true);

      // Espera 1ª janela de silêncio (~1.65s -> folga para 2.1s)
      await sleep(2100);
      assert.equal(events.length, 1, `Esperava evento retried-without-filters, obteve ${JSON.stringify(events)}`);
      assert.equal(events[0].action, 'retried-without-filters');
      assert.equal(mesh.disableSystemFilters, true);
      assert.equal(h.gUMCalls.length, 2, 'Deve reabrir microfone uma vez sem filtros');
      assert.equal(h.gUMCalls[1].audio.echoCancellation, false);
      assert.equal(h.gUMCalls[1].audio.noiseSuppression, false);
      assert.equal(h.gUMCalls[1].audio.autoGainControl, false);

      // Espera 2ª janela de silêncio (~1.65s -> folga para 2.1s)
      await sleep(2100);
      assert.equal(events.length, 2, `Esperava evento still-silent, obteve ${JSON.stringify(events)}`);
      assert.equal(events[1].action, 'still-silent');
      assert.equal(h.gUMCalls.length, 2, 'Não deve tentar reabrir mais de uma vez');

      mesh.destroy();
      return 'retried-without-filters (1x sem filtros) -> still-silent OK';
    }
  );

  // --------------------------------------------------------------------------
  // #9: Liberação total do hardware ao soltar PTT, cancelar gUM e evento ended
  // --------------------------------------------------------------------------
  await runCheck(
    9,
    'Liberação total (rawTrack.stop, replaceTrack(null), cleanup) no PTT, cancel gUM e onMicLost',
    async () => {
      // 9a. Soltar PTT (Modo Rádio -> aguarda fade-out de 110ms)
      const trackA = createFakeTrack({ id: 'raw-9a', sampleRate: 48000 });
      const hA = createHarness({ getUserMediaImpl: async () => createFakeStream([trackA]) });
      const ctxA = new hA.StrictAudioContext({ sampleRate: 48000 });
      const meshA = new hA.WebRTCMesh({ audioContext: ctxA, radioMode: true });
      const peerA = hA.addConnectedPeer(meshA, 'peer-9a');
      await meshA.setTransmit(true);
      await meshA.setTransmit(false);
      await sleep(180);
      assert.equal(trackA.stopCalls, 1, '9a: rawTrack.stop() deve ser chamado após soltar PTT');
      assert.equal(peerA.replaceLog.at(-1).track, null, '9a: replaceTrack(null) deve ser chamado');
      assert.equal(hA.processorCalls[0].cleaned, true, '9a: voiceProcessor.cleanup() deve ser chamado');
      meshA.destroy();

      // 9b. Cancelar durante getUserMedia pendente
      let resolveGum;
      const trackB = createFakeTrack({ id: 'raw-9b', sampleRate: 48000 });
      const hB = createHarness({
        getUserMediaImpl: () =>
          new Promise((resolve) => {
            resolveGum = () => resolve(createFakeStream([trackB]));
          })
      });
      const meshB = new hB.WebRTCMesh({ radioMode: true });
      const peerB = hB.addConnectedPeer(meshB, 'peer-9b');
      const openPromise = meshB.setTransmit(true);
      await meshB.setTransmit(false);
      resolveGum();
      const cancelRes = await openPromise;
      assert.equal(cancelRes.canceled, true, '9b: deve retornar canceled=true');
      assert.equal(trackB.stopCalls, 1, '9b: rawTrack.stop() deve ser chamado ao cancelar gUM');
      assert.equal(hB.processorCalls.length, 0, '9b: não deve criar voiceProcessor se cancelou no gUM');
      assert.equal(peerB.replaceLog.length, 0, '9b: não deve injetar track no peer se cancelou no gUM');
      meshB.destroy();

      // 9c. Evento 'ended' do sistema (onMicLost)
      let micLostCount = 0;
      const trackC = createFakeTrack({ id: 'raw-9c', sampleRate: 48000 });
      const hC = createHarness({ getUserMediaImpl: async () => createFakeStream([trackC]) });
      const ctxC = new hC.StrictAudioContext({ sampleRate: 48000 });
      const meshC = new hC.WebRTCMesh({
        audioContext: ctxC,
        radioMode: true,
        onMicLost: () => {
          micLostCount += 1;
        }
      });
      const peerC = hC.addConnectedPeer(meshC, 'peer-9c');
      await meshC.setTransmit(true);
      trackC.dispatchEvent('ended');
      await sleep(30);
      assert.equal(micLostCount, 1, '9c: onMicLost deve ser disparado 1x');
      assert.equal(trackC.stopCalls, 1, '9c: rawTrack.stop() deve ser chamado em onMicLost');
      assert.equal(peerC.replaceLog.at(-1).track, null, '9c: replaceTrack(null) deve ser chamado em onMicLost');
      assert.equal(hC.processorCalls[0].cleaned, true, '9c: voiceProcessor.cleanup() deve ser chamado em onMicLost');
      meshC.destroy();

      return 'PTT, cancel gUM e onMicLost liberam hardware integralmente';
    }
  );

  // --------------------------------------------------------------------------
  // #10: Alternar setRadioMode ao vivo (ON -> OFF -> ON) durante transmissão
  // --------------------------------------------------------------------------
  await runCheck(
    10,
    'Alternar setRadioMode ao vivo (ON -> OFF -> ON) sem duplo createMediaStreamSource nem processor órfão',
    async () => {
      const rawTrack = createFakeTrack({ id: 'raw-toggle-1', sampleRate: 48000 });
      const rawStream = createFakeStream([rawTrack]);
      const h = createHarness({ getUserMediaImpl: async () => rawStream });
      const ctx = new h.StrictAudioContext({ sampleRate: 48000 });
      const mesh = new h.WebRTCMesh({ audioContext: ctx, radioMode: true });
      const peer = h.addConnectedPeer(mesh, 'peer-10');

      // 1. Inicia em Modo Rádio (ON)
      const startRes = await mesh.setTransmit(true);
      assert.equal(startRes.usesDirectRawTrack, false);
      const firstProcTrack = h.processorCalls[0].proc.stream.getAudioTracks()[0];
      assert.equal(peer.replaceLog.at(-1).track, firstProcTrack);

      // 2. Desliga ao vivo (OFF -> crossfade interno para Áudio Limpo sem destruir o grafo)
      mesh.setRadioMode(false);
      await sleep(30);
      assert.equal(mesh.voiceProcessor.isRadioMode(), false, 'Ao desligar, voiceProcessor deve ir para modo limpo (crossfade)');
      assert.equal(peer.replaceLog.at(-1).track, firstProcTrack, 'Crossfade mantém track estável no peer sem glitch');
      assert.equal(h.processorCalls.length, 1, 'Não deve recriar voiceProcessor no toggle OFF');

      // 3. Religa ao vivo (ON -> crossfade de volta para Modo Rádio)
      mesh.setRadioMode(true);
      await sleep(30);
      assert.equal(mesh.voiceProcessor.isRadioMode(), true, 'Ao religar, voiceProcessor deve voltar para modo rádio');

      const dupes = h.StrictAudioContext.instances.flatMap((c) => c.sourceCalls.filter((s) => s.duplicate));
      const activeProcessors = h.processorCalls.filter((r) => !r.cleaned);

      mesh.destroy();

      assert.equal(
        dupes.length,
        0,
        `Duplo createMediaStreamSource (${dupes.map((d) => d.mode).join(', ')}) no toggle ON -> OFF -> ON ao vivo!`
      );
      assert.equal(
        activeProcessors.length,
        1,
        `Esperava exatamente 1 voiceProcessor reutilizado por crossfade antes do destroy(), encontrou ${activeProcessors.length}`
      );
      assert.equal(h.processorCalls[0].cleaned, true, 'voiceProcessor deve receber cleanup() ao encerrar');

      // 10b. Anti-corrida no Clean -> Radio ao vivo (ON -> OFF enquanto resume() pendente)
      let resolveResume;
      const rawTrack2 = createFakeTrack({ id: 'raw-toggle-race', sampleRate: 48000 });
      const hRace = createHarness({
        getUserMediaImpl: async () => createFakeStream([rawTrack2]),
        wrapCreateProcessor: (orig, s, o) => {
          const p = orig(s, o);
          p.resume = () =>
            new Promise((resolve) => {
              resolveResume = () => {
                p.audioContext.state = 'running';
                resolve(true);
              };
            });
          return p;
        }
      });
      const ctxRace = new hRace.StrictAudioContext({ sampleRate: 48000 });
      const meshRace = new hRace.WebRTCMesh({ audioContext: ctxRace, radioMode: false });
      const peerRace = hRace.addConnectedPeer(meshRace, 'peer-10-race');
      await meshRace.setTransmit(true);
      meshRace.setRadioMode(true); // cria processor com resume pendente
      meshRace.setRadioMode(false); // cancela enquanto resume ainda não resolveu
      resolveResume();
      await sleep(30);
      assert.equal(hRace.processorCalls[0].cleaned, true, 'Processor cancelado por toggle OFF rápido deve ser limpo');
      assert.equal(meshRace.voiceProcessor, null, 'Não pode adotar processor após toggle OFF');
      assert.equal(peerRace.replaceLog.at(-1).track, rawTrack2, 'Peer deve continuar recebendo rawTrack');
      meshRace.destroy();

      return 'ON -> OFF -> ON via crossfade sem duplo source/órfão + anti-corrida radioToggleId OK';
    }
  );

  // --------------------------------------------------------------------------
  // #11 (Regressão): _retryWithoutSystemFilters aborta se PTT soltar no _releaseMicNow()
  // --------------------------------------------------------------------------
  await runCheck(
    11,
    '[Regressão] _retryWithoutSystemFilters aborta se PTT for solto durante _releaseMicNow()',
    async () => {
      let releaseReplace;
      const h = createHarness({
        getUserMediaImpl: async (_c, attempt) =>
          createFakeStream([createFakeTrack({ id: `raw-11-${attempt}`, sampleRate: 48000 })])
      });
      const mesh = new h.WebRTCMesh({ radioMode: false });
      const peer = h.addConnectedPeer(mesh, 'peer-11');
      await mesh.setTransmit(true);

      // Torna replaceTrack(null) lento durante o _releaseMicNow() do retry
      const origReplace = peer.sender.replaceTrack.bind(peer.sender);
      peer.sender.replaceTrack = (track) => {
        if (track === null) {
          return new Promise((resolve) => {
            releaseReplace = async () => {
              await origReplace(null);
              resolve();
            };
          });
        }
        return origReplace(track);
      };

      const retryPromise = mesh._retryWithoutSystemFilters('USB-C Mic', mesh.txSessionId);
      await sleep(10);
      // Usuário solta o PTT enquanto _releaseMicNow() ainda está em await
      const stopPromise = mesh.setTransmit(false);
      releaseReplace();
      await Promise.all([retryPromise, stopPromise]);

      assert.equal(h.gUMCalls.length, 1, 'NÃO deve reabrir getUserMedia se usuário soltou o PTT durante o retry');
      assert.equal(mesh.wantTransmit, false);
      assert.equal(mesh.rawStream, null);
      mesh.destroy();
      return 'retry abortado com segurança sem reabrir microfone';
    }
  );

  // --------------------------------------------------------------------------
  // #12 (Regressão): releasePromise evita reuso de stream sendo encerrado
  // --------------------------------------------------------------------------
  await runCheck(
    12,
    '[Regressão] setTransmit(true) aguarda releasePromise antes de reabrir o microfone',
    async () => {
      let releaseNull;
      const h = createHarness({
        getUserMediaImpl: async (_c, attempt) =>
          createFakeStream([createFakeTrack({ id: `raw-12-${attempt}`, sampleRate: 48000 })])
      });
      const mesh = new h.WebRTCMesh({ radioMode: false });
      const peer = h.addConnectedPeer(mesh, 'peer-12');
      await mesh.setTransmit(true);
      const firstTrack = mesh.rawStream.getAudioTracks()[0];

      const origReplace = peer.sender.replaceTrack.bind(peer.sender);
      peer.sender.replaceTrack = (track) => {
        if (track === null) {
          return new Promise((resolve) => {
            releaseNull = async () => {
              await origReplace(null);
              resolve();
            };
          });
        }
        return origReplace(track);
      };

      const offPromise = mesh.setTransmit(false);
      await sleep(10);
      const onPromise = mesh.setTransmit(true);
      await sleep(10);
      assert.equal(h.gUMCalls.length, 1, 'Novo setTransmit(true) deve aguardar releasePromise');
      releaseNull();
      await offPromise;
      const res = await onPromise;

      assert.equal(res.active, true);
      assert.equal(firstTrack.stopCalls, 1, 'Track antigo deve ser encerrado normalmente');
      assert.equal(h.gUMCalls.length, 2, 'Deve abrir um NOVO stream após releasePromise');
      assert.notEqual(mesh.rawStream.getAudioTracks()[0], firstTrack);
      mesh.destroy();
      return 'releasePromise serializou fechamento e reabertura sem colisão';
    }
  );

  // --------------------------------------------------------------------------
  // #13 (Regressão): AudioCues.unlock() após closed + hasRmsMeter() evita falso silêncio
  // --------------------------------------------------------------------------
  await runCheck(
    13,
    '[Regressão] AudioCues.unlock() recria ctx fechado e hasRmsMeter() evita falso silêncio',
    async () => {
      const h = createHarness();
      const cues = new h.AudioCues();
      await cues.unlock();
      const firstCtx = cues.ctx;
      await firstCtx.close();
      assert.equal(firstCtx.state, 'closed');

      const unlocked = await cues.unlock();
      assert.equal(unlocked, true);
      assert.notEqual(cues.ctx, firstCtx, 'Deve criar novo AudioContext se o anterior estiver closed');
      assert.equal(cues.hasRmsMeter(), false);
      cues.destroy();

      // Sem analyser (hasRmsMeter = false), monitor de silêncio não deve disparar falso alerta
      const events = [];
      const hNoMeter = createHarness({
        getUserMediaImpl: async () => createFakeStream([createFakeTrack({ sampleRate: 48000 })]),
        wrapCreateProcessor: (orig, s, o) => {
          const p = orig(s, o);
          p.hasRmsMeter = () => false;
          p.getRmsLevel = () => 0;
          return p;
        }
      });
      const ctxNM = new hNoMeter.StrictAudioContext({ sampleRate: 48000 });
      const meshNM = new hNoMeter.WebRTCMesh({
        audioContext: ctxNM,
        radioMode: true,
        onSilenceDetected: (ev) => events.push(ev)
      });
      hNoMeter.addConnectedPeer(meshNM, 'peer-13');
      await meshNM.setTransmit(true);
      await sleep(300);
      assert.equal(meshNM.silenceTimer, null, 'Monitor de silêncio deve parar se hasRmsMeter() === false');
      assert.equal(events.length, 0);
      meshNM.destroy();

      return 'unlock() recria ctx fechado e hasRmsMeter() bloqueia falso silêncio';
    }
  );

  // --------------------------------------------------------------------------
  // #14: Headset P3 no PC — setOutputDeviceId (setSinkId) e switchInputDevice
  // --------------------------------------------------------------------------
  await runCheck(
    14,
    'Headset P3/PC: setOutputDeviceId aplica setSinkId e switchInputDevice troca mic sem vazamento',
    async () => {
      const sinkCalls = [];
      const h = createHarness({
        getUserMediaImpl: async (constraints) => {
          const deviceId = constraints && constraints.audio && constraints.audio.deviceId
            ? constraints.audio.deviceId.exact
            : 'default';
          return createFakeStream([
            createFakeTrack({ sampleRate: 48000, deviceId, label: `Mic-${deviceId}` })
          ]);
        }
      });

      const ctx = new h.StrictAudioContext({ sampleRate: 48000 });
      const mesh = new h.WebRTCMesh({
        audioContext: ctx,
        radioMode: true,
        selectedDeviceId: 'mic-interno',
        selectedOutputDeviceId: 'out-headset'
      });

      h.addConnectedPeer(mesh, 'peer-14');
      const entry = mesh.peers.get('peer-14');
      entry.audioEl = {
        srcObject: null,
        volume: 1,
        setAttribute() {},
        dataset: {},
        parentNode: null,
        play: () => Promise.resolve(),
        setSinkId: async (id) => {
          sinkCalls.push(id);
        }
      };

      // Novo stream remoto recebe sinkId salvo
      mesh._attachRemoteAudio('peer-14', entry, createFakeStream([createFakeTrack()]));
      await sleep(10);
      assert.deepEqual(sinkCalls, ['out-headset'], 'audioEl deve aplicar output selecionado ao anexar');

      // Troca de saída em tempo real
      await mesh.setOutputDeviceId('out-caixa');
      assert.deepEqual(sinkCalls, ['out-headset', 'out-caixa'], 'setOutputDeviceId deve atualizar peers ativos');

      // Hot-swap de microfone durante transmissão ativa
      const r1 = await mesh.setTransmit(true);
      assert.equal(r1.active, true);
      const oldTrack = mesh.rawStream.getAudioTracks()[0];
      assert.equal(oldTrack.label, 'Mic-mic-interno');

      const r2 = await mesh.switchInputDevice('mic-headset-p3');
      assert.equal(r2.active, true);
      assert.equal(oldTrack.stopCalls, 1, 'Track antiga deve ser parada no hot-swap');
      assert.equal(mesh.rawStream.getAudioTracks()[0].label, 'Mic-mic-headset-p3');

      mesh.destroy();
      return 'setSinkId aplicado em novos/ativos peers e switchInputDevice sem vazamento';
    }
  );

  // --------------------------------------------------------------------------
  // #15: Boost de ganho P3/P2 (inputGainDb) preserva bypass direto em 0 dB
  // --------------------------------------------------------------------------
  await runCheck(
    15,
    'Ganho P3/P2: 0 dB mantém bypass direto e +12 dB / +6 dB ajustam input.gain ao vivo',
    async () => {
      let procCalls = 0;
      const h = createHarness({
        getUserMediaImpl: async () => createFakeStream([createFakeTrack({ sampleRate: 48000 })]),
        wrapCreateProcessor: (orig, s, o) => {
          procCalls += 1;
          return orig(s, o);
        }
      });

      const ctx = new h.StrictAudioContext({ sampleRate: 48000 });
      const meshDirect = new h.WebRTCMesh({
        audioContext: ctx,
        radioMode: false,
        inputGainDb: 0
      });
      h.addConnectedPeer(meshDirect, 'peer-15a');
      const rDirect = await meshDirect.setTransmit(true);
      assert.equal(rDirect.usesDirectRawTrack, true);
      assert.equal(procCalls, 0, 'radioMode=false + inputGainDb=0 deve manter bypass direto (0 Web Audio)');
      meshDirect.destroy();

      // Com +12 dB deve criar voiceProcessor e ajustar input.gain para ~3.981
      const ctx2 = new h.StrictAudioContext({ sampleRate: 48000 });
      const meshBoost = new h.WebRTCMesh({
        audioContext: ctx2,
        radioMode: false,
        inputGainDb: 12
      });
      h.addConnectedPeer(meshBoost, 'peer-15b');
      const rBoost = await meshBoost.setTransmit(true);
      assert.equal(rBoost.usesDirectRawTrack, false);
      assert.equal(procCalls, 1);
      assert.equal(meshBoost.voiceProcessor.getInputGainDb(), 12);
      const inputGainNode = ctx2.nodes.find((n) => n.kind === 'GainNode');
      assert.ok(Math.abs(inputGainNode.gain.value - Math.pow(10, 12 / 20)) < 0.01, 'input.gain deve ser ~3.98 em +12 dB');

      // Troca ao vivo para +6 dB sem recriar MediaStreamSource
      meshBoost.setInputGainDb(6);
      assert.equal(meshBoost.voiceProcessor.getInputGainDb(), 6);
      assert.equal(procCalls, 1, 'setInputGainDb ao vivo não deve recriar processor');
      assert.ok(Math.abs(inputGainNode.gain.value - Math.pow(10, 6 / 20)) < 0.01, 'input.gain deve ser ~1.995 em +6 dB');

      meshBoost.destroy();
      return '0 dB mantém bypass direto; +12 dB / +6 dB ajustam ganho ao vivo sem duplo source';
    }
  );

  // --------------------------------------------------------------------------
  // #16: Modo Automático: fone USB-C sem mic (silêncio) troca em tempo real
  //      para "Microfone do iPhone", mantém na sessão e reseta no devicechange
  // --------------------------------------------------------------------------
  await runCheck(
    16,
    'Modo Automático: fone USB-C mudo troca em ~1s para Microfone do iPhone e reseta no devicechange',
    async () => {
      const events = [];
      let activeDevice = 'usb-c-no-mic';
      const h = createHarness({
        audioCtxOptions: {
          // Fone USB-C devolve silêncio (128); Microfone do iPhone devolve voz (190)
          getRmsFillByte: () => (activeDevice === 'iphone-builtin' ? 190 : 128)
        },
        enumerateDevicesImpl: async () => [
          { kind: 'audioinput', deviceId: 'usb-c-no-mic', label: 'USB-C Audio Adapter' },
          { kind: 'audioinput', deviceId: 'iphone-builtin', label: 'Microfone do iPhone' }
        ],
        getUserMediaImpl: async (constraints) => {
          const reqId = constraints.audio && constraints.audio.deviceId && constraints.audio.deviceId.exact;
          if (reqId === 'iphone-builtin') {
            activeDevice = 'iphone-builtin';
            return createFakeStream([
              createFakeTrack({
                id: 'track-iphone',
                label: 'Microfone do iPhone',
                deviceId: 'iphone-builtin',
                sampleRate: 48000
              })
            ]);
          }
          activeDevice = 'usb-c-no-mic';
          return createFakeStream([
            createFakeTrack({
              id: 'track-usb-silent',
              label: 'USB-C Audio Adapter',
              deviceId: 'usb-c-no-mic',
              sampleRate: 48000
            })
          ]);
        }
      });

      const ctx = new h.StrictAudioContext({ sampleRate: 48000 });
      const mesh = new h.WebRTCMesh({
        audioContext: ctx,
        radioMode: true,
        selectedDeviceId: '',
        onSilenceDetected: (ev) => events.push(ev)
      });
      h.addConnectedPeer(mesh, 'peer-16');

      await mesh.setTransmit(true);
      assert.equal(h.gUMCalls.length, 1);

      // Aguarda ~1.4s: deve detectar silêncio no USB-C (~1.05s) e trocar automaticamente para o Microfone do iPhone
      await sleep(1450);
      assert.equal(events.length, 1, `Esperava evento switched-to-builtin, obteve ${JSON.stringify(events)}`);
      assert.equal(events[0].action, 'switched-to-builtin');
      assert.equal(events[0].label, 'Microfone do iPhone');
      assert.equal(mesh.autoFallbackDeviceId, 'iphone-builtin');
      assert.equal(mesh.selectedDeviceId, '', 'Preferência do usuário deve continuar em Automático');
      assert.equal(h.gUMCalls.length, 2);
      assert.deepEqual(h.gUMCalls[1].audio.deviceId, { exact: 'iphone-builtin' });

      // Solta PTT e aperta novamente na mesma sala: deve ir direto para o Microfone do iPhone sem silêncio inicial
      await mesh.setTransmit(false);
      await sleep(160);
      await mesh.setTransmit(true);
      assert.equal(h.gUMCalls.length, 3);
      assert.deepEqual(h.gUMCalls[2].audio.deviceId, { exact: 'iphone-builtin' });

      // Simula plugar/desplugar fone (devicechange -> resetAutoFallback): próxima fala volta a testar o padrão
      await mesh.setTransmit(false);
      await sleep(160);
      mesh.resetAutoFallback();
      assert.equal(mesh.autoFallbackDeviceId, '');
      await mesh.setTransmit(true);
      assert.equal(h.gUMCalls.length, 4);
      assert.equal('deviceId' in h.gUMCalls[3].audio, false, 'Após resetAutoFallback deve voltar a testar padrão');

      mesh.destroy();
      return 'troca automática em ~1s para Microfone do iPhone, mantida na sessão e resetada no devicechange';
    }
  );

  // --------------------------------------------------------------------------
  // #17: [Regressão] switchInputDevice aborta se PTT for solto durante a troca
  //      (evita bug do microfone ficar aberto 100% do tempo!)
  // --------------------------------------------------------------------------
  await runCheck(
    17,
    '[Regressão] switchInputDevice aborta se o PTT for solto durante a troca (zero mic travado aberto)',
    async () => {
      const createdTracks = [];
      const h = createHarness({
        getUserMediaImpl: async () => {
          const t = createFakeTrack({ sampleRate: 48000 });
          createdTracks.push(t);
          return createFakeStream([t]);
        }
      });
      const ctx = new h.StrictAudioContext({ sampleRate: 48000 });
      const mesh = new h.WebRTCMesh({ audioContext: ctx, radioMode: true });
      const peerMock = h.addConnectedPeer(mesh, 'peer-17');

      await mesh.setTransmit(true);
      assert.equal(h.gUMCalls.length, 1);

      // Atrasa replaceTrack(null) para simular usuário soltando PTT no meio do switchInputDevice
      const origReplace = peerMock.sender.replaceTrack;
      peerMock.sender.replaceTrack = async (track) => {
        if (track === null) {
          await sleep(60);
        }
        return origReplace.call(peerMock.sender, track);
      };

      const switchPromise = mesh.switchInputDevice('novo-mic');
      await sleep(15);
      // Usuário solta PTT enquanto _releaseMicNow está em andamento
      mesh.setTransmit(false);

      const switchRes = await switchPromise;
      assert.equal(switchRes.active, false, 'switchInputDevice NÃO pode reabrir mic após PTT solto');
      assert.equal(h.gUMCalls.length, 1, 'Não deve chamar getUserMedia novamente');
      assert.equal(mesh.transmitting, false);
      assert.equal(mesh.rawStream, null);
      assert.equal(createdTracks.every((t) => t.readyState === 'ended'), true, 'Todas as faixas devem estar paradas');

      mesh.destroy();
      return 'switchInputDevice abortado ao soltar PTT; 0 microfones vazados';
    }
  );

  // --------------------------------------------------------------------------
  // #18: AudioCues.scheduleSuspend() suspende AudioContext no ocioso (libera iOS AVAudioSession)
  // --------------------------------------------------------------------------
  await runCheck(
    18,
    'AudioCues.scheduleSuspend() suspende AudioContext após bipe e unlock() cancela/retoma',
    async () => {
      const h = createHarness();
      const cues = new h.AudioCues();
      await cues.unlock();
      assert.equal(cues.ctx.state, 'running');

      cues.scheduleSuspend(50);
      await sleep(90);
      assert.equal(cues.ctx.state, 'suspended', 'AudioContext deve suspender após o tempo ocioso');

      // Novo gesto PTT cancela suspend e retoma
      await cues.unlock();
      assert.equal(cues.ctx.state, 'running');
      cues.scheduleSuspend(80);
      await sleep(20);
      await cues.unlock();
      await sleep(90);
      assert.equal(cues.ctx.state, 'running', 'unlock() deve cancelar scheduleSuspend pendente');

      cues.destroy();
      return 'AudioContext suspende automaticamente no ocioso e retoma no próximo PTT';
    }
  );

  // --------------------------------------------------------------------------
  // #19: iOS NotReadableError (hardware lock) faz 1 retry após 350ms e respeita cancelamento
  // --------------------------------------------------------------------------
  await runCheck(
    19,
    'iOS NotReadableError tenta 1x após 350ms e aborta se o PTT for solto durante a espera',
    async () => {
      let attempt = 0;
      const h = createHarness({
        getUserMediaImpl: async () => {
          attempt += 1;
          if (attempt === 1) {
            const e = new Error('Hardware busy');
            e.name = 'NotReadableError';
            throw e;
          }
          return createFakeStream([createFakeTrack({ sampleRate: 48000 })]);
        }
      });
      const mesh = new h.WebRTCMesh({ radioMode: false });
      h.addConnectedPeer(mesh, 'peer-19');

      const res = await mesh.setTransmit(true);
      assert.equal(res.active, true, 'Retry após NotReadableError deve abrir o mic');
      assert.equal(h.gUMCalls.length, 2);
      await mesh.setTransmit(false);

      // Agora testa soltar o PTT durante o cooldown de 350ms
      let attempt2 = 0;
      const hCancel = createHarness({
        getUserMediaImpl: async () => {
          attempt2 += 1;
          const e = new Error('Hardware busy');
          e.name = 'NotReadableError';
          throw e;
        }
      });
      const meshCancel = new hCancel.WebRTCMesh({ radioMode: false });
      const txPromise = meshCancel.setTransmit(true);
      await sleep(60);
      await meshCancel.setTransmit(false);
      const cancelRes = await txPromise;
      assert.equal(cancelRes.active, false);
      assert.equal(attempt2, 1, 'Não deve fazer retry se PTT foi solto durante cooldown');

      mesh.destroy();
      meshCancel.destroy();
      return 'retry automático em NotReadableError e cancelamento limpo OK';
    }
  );

  // --------------------------------------------------------------------------
  // #20: Stress test humano: 0 mic na entrada, 3x PTT rápido e destroy() limpo
  // --------------------------------------------------------------------------
  await runCheck(
    20,
    'Stress test humano: 0 mic ao entrar na sala, 3 ciclos PTT rápidos e destroy() sem vazamento',
    async () => {
      const tracks = [];
      let micReleasedCount = 0;
      const h = createHarness({
        getUserMediaImpl: async () => {
          const t = createFakeTrack({ sampleRate: 48000 });
          tracks.push(t);
          return createFakeStream([t]);
        }
      });
      const ctx = new h.StrictAudioContext({ sampleRate: 48000 });
      const mesh = new h.WebRTCMesh({
        audioContext: ctx,
        radioMode: true,
        onMicReleased: () => {
          micReleasedCount += 1;
        }
      });
      h.addConnectedPeer(mesh, 'peer-20');

      // Ao entrar na sala (só ouvindo), 0 chamadas a getUserMedia!
      assert.equal(h.gUMCalls.length, 0, 'Entrar na sala NÃO pode abrir o microfone');

      // 3 ciclos PTT rápidos
      for (let i = 0; i < 3; i += 1) {
        const r = await mesh.setTransmit(true);
        assert.equal(r.active, true);
        await mesh.setTransmit(false);
        await sleep(140);
      }

      assert.equal(tracks.every((t) => t.readyState === 'ended'), true, 'Todos os tracks devem estar parados ao soltar PTT');
      assert.equal(mesh.rawStream, null);
      assert.equal(mesh.localStream, null);
      assert.equal(mesh.voiceProcessor, null);

      mesh.destroy();
      assert.ok(micReleasedCount >= 3, 'onMicReleased deve ser chamado em cada liberação');
      return '0 mic ao entrar na sala; 3 ciclos PTT e destroy() com 0 faixas vazadas';
    }
  );

  // --------------------------------------------------------------------------
  // #21: iPhone (preferBuiltInMic = true) prioriza "Microfone do iPhone" de imediato
  // --------------------------------------------------------------------------
  await runCheck(
    21,
    'iPhone (preferBuiltInMic): prioriza Microfone do iPhone imediatamente mesmo com fone USB-C plugado',
    async () => {
      // Caso A: labels já visíveis -> vai direto para Microfone do iPhone na 1ª chamada
      const hA = createHarness({
        enumerateDevicesImpl: async () => [
          { kind: 'audioinput', deviceId: 'usb-c-earphone', label: 'USB-C Audio Adapter' },
          { kind: 'audioinput', deviceId: 'iphone-mic-1', label: 'Microfone do iPhone' }
        ],
        getUserMediaImpl: async (constraints) => {
          const reqId = constraints.audio && constraints.audio.deviceId && constraints.audio.deviceId.exact;
          return createFakeStream([
            createFakeTrack({
              id: `track-${reqId || 'default'}`,
              label: reqId === 'iphone-mic-1' ? 'Microfone do iPhone' : 'USB-C Audio Adapter',
              deviceId: reqId || 'usb-c-earphone',
              sampleRate: 48000
            })
          ]);
        }
      });

      const ctxA = new hA.StrictAudioContext({ sampleRate: 48000 });
      const meshA = new hA.WebRTCMesh({
        audioContext: ctxA,
        radioMode: true,
        selectedDeviceId: '',
        preferBuiltInMic: true
      });
      hA.addConnectedPeer(meshA, 'peer-21a');

      const resA = await meshA.setTransmit(true);
      assert.equal(resA.active, true);
      assert.equal(hA.gUMCalls.length, 1, 'Com labels visíveis deve abrir Microfone do iPhone já na 1ª chamada');
      assert.deepEqual(hA.gUMCalls[0].audio.deviceId, { exact: 'iphone-mic-1' });
      assert.equal(meshA.lastInputInfo.label, 'Microfone do iPhone');
      meshA.destroy();

      // Caso B: 1ª permissão no iOS (labels ocultos antes do 1º gUM, revelados logo depois)
      let permissionGranted = false;
      const hB = createHarness({
        enumerateDevicesImpl: async () =>
          permissionGranted
            ? [
                { kind: 'audioinput', deviceId: 'usb-c-earphone', label: 'USB-C Audio Adapter' },
                { kind: 'audioinput', deviceId: 'iphone-mic-2', label: 'iPhone Microphone' }
              ]
            : [
                { kind: 'audioinput', deviceId: 'usb-c-earphone', label: '' },
                { kind: 'audioinput', deviceId: 'iphone-mic-2', label: '' }
              ],
        getUserMediaImpl: async (constraints) => {
          permissionGranted = true;
          const reqId = constraints.audio && constraints.audio.deviceId && constraints.audio.deviceId.exact;
          return createFakeStream([
            createFakeTrack({
              id: `track-${reqId || 'default'}`,
              label: reqId === 'iphone-mic-2' ? 'iPhone Microphone' : 'USB-C Audio Adapter',
              deviceId: reqId || 'usb-c-earphone',
              sampleRate: 48000
            })
          ]);
        }
      });

      const ctxB = new hB.StrictAudioContext({ sampleRate: 48000 });
      const meshB = new hB.WebRTCMesh({
        audioContext: ctxB,
        radioMode: true,
        selectedDeviceId: '',
        preferBuiltInMic: true
      });
      hB.addConnectedPeer(meshB, 'peer-21b');

      const resB = await meshB.setTransmit(true);
      assert.equal(resB.active, true);
      assert.equal(hB.gUMCalls.length, 2, 'Após 1ª permissão revelar labels, troca imediatamente para iPhone Microphone');
      assert.deepEqual(hB.gUMCalls[1].audio.deviceId, { exact: 'iphone-mic-2' });
      assert.equal(meshB.lastInputInfo.label, 'iPhone Microphone');
      meshB.destroy();

      return 'iPhone prioriza Microfone do iPhone já na 1ª abertura (com ou sem labels prévios)';
    }
  );

  // --------------------------------------------------------------------------
  // #22: Anti-Microfonia: TX mute nos áudios remotos + Notch anti-apito dinâmico
  // --------------------------------------------------------------------------
  await runCheck(
    22,
    'Anti-Microfonia: silencia retorno remoto ao transmitir e trava Notch dinâmico em pico de apito',
    async () => {
      const h = createHarness({
        audioCtxOptions: {
          getRmsFillByte: () => 180,
          // Simula pico tonal estreito de microfonia no bin 10 (~1875 Hz a 48 kHz / 256 FFT)
          getFreqFill: (arr) => {
            arr.fill(35);
            arr[10] = 225;
          }
        },
        getUserMediaImpl: async () => createFakeStream([createFakeTrack({ sampleRate: 48000 })])
      });

      const ctx = new h.StrictAudioContext({ sampleRate: 48000 });
      const mesh = new h.WebRTCMesh({
        audioContext: ctx,
        radioMode: true,
        antiFeedback: true
      });
      h.addConnectedPeer(mesh, 'peer-22');
      const fakeAudioEl = { volume: 1, play: async () => {} };
      mesh.peers.get('peer-22').audioEl = fakeAudioEl;

      assert.equal(fakeAudioEl.volume, 1);

      await mesh.setTransmit(true);
      assert.equal(fakeAudioEl.volume, 0, 'Retorno remoto deve ser silenciado durante TX com Anti-Microfonia');

      await sleep(230);
      const notchNode = ctx.nodes.find((n) => n.kind === 'BiquadFilterNode' && n.Q.value === 12);
      assert.ok(notchNode, 'Filtro antiHowlNotch deve existir na cadeia');
      const notchCut = notchNode.gain.scheduled.some((op) => op.op === 'target' && op.v === -18);
      assert.equal(notchCut, true, 'Notch anti-apito deve atenuar -18 dB quando detecta pico tonal');

      mesh.setAntiFeedback(false);
      assert.equal(fakeAudioEl.volume, 1, 'Desligar Anti-Microfonia deve restaurar volume 1');

      mesh.setAntiFeedback(true);
      assert.equal(fakeAudioEl.volume, 0);
      await mesh.setTransmit(false);
      assert.equal(fakeAudioEl.volume, 1, 'Soltar PTT deve restaurar volume remoto para 1');

      mesh.destroy();
      return 'TX speaker mute (volume 0 -> 1) + Notch anti-apito (-18 dB) validados';
    }
  );

  // ==========================================================================
  // Resumo
  // ==========================================================================
  const passed = results.filter((r) => r.passed).length;
  const failed = results.length - passed;
  console.log(`\nResumo: ${passed}/${results.length} aprovados, ${failed} falharam.`);
  if (failed > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error('Erro fatal na suíte audio-qa.test.js:', err);
  process.exit(1);
});
