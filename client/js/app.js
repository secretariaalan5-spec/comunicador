/**
 * Backstage Intercom — Controlador Principal da Interface e Sinalização
 */
(function () {
  'use strict';

  const STORAGE_KEYS = {
    name: 'intercom.name',
    pin: 'intercom.pin',
    serverUrl: 'intercom.serverUrl',
    radioMode: 'intercom.radioMode',
    micDeviceId: 'intercom.micDeviceId',
    outputDeviceId: 'intercom.outputDeviceId',
    disableSystemFilters: 'intercom.disableSystemFilters',
    micGainDb: 'intercom.micGainDb',
    autoPauseOnLeave: 'intercom.autoPauseOnLeave',
    antiFeedback: 'intercom.antiFeedback'
  };

  // Referências DOM
  const els = {
    joinScreen: document.getElementById('join-screen'),
    roomScreen: document.getElementById('room-screen'),
    joinForm: document.getElementById('join-form'),
    inputName: document.getElementById('input-name'),
    inputPin: document.getElementById('input-pin'),
    inputAccessCode: document.getElementById('input-access-code'),
    inputServerUrl: document.getElementById('input-server-url'),
    joinError: document.getElementById('join-error'),
    joinSubmit: document.getElementById('join-submit'),
    inviteReceivedBanner: document.getElementById('invite-received-banner'),
    presetChips: document.querySelectorAll('.preset-chip'),

    roomPinDisplay: document.getElementById('room-pin-display'),
    connectionStatus: document.getElementById('connection-status'),
    connectionStatusText: document.getElementById('connection-status-text'),
    inviteButton: document.getElementById('invite-button'),
    standbyButton: document.getElementById('standby-button'),
    standbyButtonLabel: document.getElementById('standby-button-label'),
    standbyBanner: document.getElementById('standby-banner'),
    audioSettingsButton: document.getElementById('audio-settings-button'),
    crewInviteButton: document.getElementById('crew-invite-button'),
    wakeLockIndicator: document.getElementById('wakelock-indicator'),
    leaveButton: document.getElementById('leave-button'),

    audioDialog: document.getElementById('audio-dialog'),
    audioCloseButton: document.getElementById('audio-close-button'),
    selectMic: document.getElementById('select-mic'),
    micCountLabel: document.getElementById('mic-count-label'),
    selectMicGain: document.getElementById('select-mic-gain'),
    refreshMicsButton: document.getElementById('refresh-mics-button'),
    testMicButton: document.getElementById('test-mic-button'),
    testMicMonitor: document.getElementById('test-mic-monitor'),
    testMicMeterFill: document.getElementById('test-mic-meter-fill'),
    testMicStatus: document.getElementById('test-mic-status'),
    outputDeviceField: document.getElementById('output-device-field'),
    selectOutput: document.getElementById('select-output'),
    rerouteAudioButton: document.getElementById('reroute-audio-button'),
    toggleAntiFeedback: document.getElementById('toggle-anti-feedback'),
    toggleAutoPauseLeave: document.getElementById('toggle-auto-pause-leave'),
    toggleSystemFilters: document.getElementById('toggle-system-filters'),
    audioDiagStatus: document.getElementById('audio-diag-status'),
    activeMicChip: document.getElementById('active-mic-chip'),
    activeMicChipText: document.getElementById('active-mic-chip-text'),

    inviteDialog: document.getElementById('invite-dialog'),
    inviteDialogPin: document.getElementById('invite-dialog-pin'),
    inviteCloseButton: document.getElementById('invite-close-button'),
    inviteQrContainer: document.getElementById('invite-qr-container'),
    inviteLocalhostWarning: document.getElementById('invite-localhost-warning'),
    inviteUrlText: document.getElementById('invite-url-text'),
    inviteWhatsappButton: document.getElementById('invite-whatsapp-button'),
    inviteCopyButton: document.getElementById('invite-copy-button'),
    inviteCopyLabel: document.getElementById('invite-copy-label'),
    inviteShareButton: document.getElementById('invite-share-button'),

    speakerBanner: document.getElementById('speaker-banner'),
    speakerBannerTitle: document.getElementById('speaker-banner-title'),
    speakerBannerDetail: document.getElementById('speaker-banner-detail'),

    audioUnlockBanner: document.getElementById('audio-unlock-banner'),
    roomAlert: document.getElementById('room-alert'),

    pttRingWrap: document.getElementById('ptt-ring-wrap'),
    pttButton: document.getElementById('ptt-button'),
    pttLabel: document.getElementById('ptt-label'),
    pttSublabel: document.getElementById('ptt-sublabel'),
    lockMicButton: document.getElementById('lock-mic-button'),
    lockMicLabel: document.getElementById('lock-mic-label'),
    radioModeButton: document.getElementById('radio-mode-button'),
    radioModeLabel: document.getElementById('radio-mode-label'),

    crewCount: document.getElementById('crew-count'),
    crewList: document.getElementById('crew-list'),
    remoteAudioContainer: document.getElementById('remote-audio-container')
  };

  const IS_IOS_DEVICE = /iPhone|iPad|iPod/i.test((navigator && navigator.userAgent) || '');
  const IS_MOBILE_DEVICE = IS_IOS_DEVICE || /Android/i.test((navigator && navigator.userAgent) || '');
  const SAVED_AUTO_PAUSE = localStorage.getItem('intercom.autoPauseOnLeave');

  // Estado da sessão
  const state = {
    inRoom: false,
    selfId: null,
    name: '',
    pin: '',
    accessCode: '',
    serverUrl: '',
    socket: null,
    webrtc: null,
    audioCues: new window.AudioCues(),
    wakeLock: null,

    // Map<peerId, { id, name, isSpeaking, connectionState }>
    users: new Map(),
    isHoldingPtt: false,
    isMicLocked: false,
    isOpeningMic: false,
    isTransmitting: false,
    isStandby: false,
    autoPausedByLeave: false,
    disconnectAlertTimer: null,
    touchActive: false,
    vuRafId: null,
    copyResetTimer: null,
    micPermissionHintTimer: null,
    micRetries: 0,
    micRetryWindowStart: 0,
    // Modo Rádio (EQ + compressor) ligado por padrão; lembra a escolha do operador
    radioMode: localStorage.getItem('intercom.radioMode') !== 'off',
    micDeviceId: localStorage.getItem('intercom.micDeviceId') || '',
    outputDeviceId: localStorage.getItem('intercom.outputDeviceId') || '',
    disableSystemFilters: localStorage.getItem('intercom.disableSystemFilters') === 'on',
    // No celular (iOS/Android), vem ATIVADO por padrão para liberar a Câmera sem erro "em ligação"
    autoPauseOnLeave: SAVED_AUTO_PAUSE !== null ? SAVED_AUTO_PAUSE === 'on' : IS_MOBILE_DEVICE,
    // Anti-microfonia (silencia retorno ao falar + Noise Gate + Notch anti-apito) ligado por padrão
    antiFeedback: localStorage.getItem('intercom.antiFeedback') !== 'off',
    micGainDb: Math.max(0, Math.min(18, Number(localStorage.getItem('intercom.micGainDb')) || 0)),
    lastInputInfo: null,
    selectedMicLabel: 'Automático',
    autoOutputDeviceId: '',
    autoOutputLabel: '',
    roomNoticeTimer: null,
    heartbeatTimer: null,
    keepAliveTimer: null,
    micTest: null,
    deviceChangeTimer: null
  };

  // Inicializa Wake Lock Manager (silencioso em segundo plano)
  state.wakeLock = new window.WakeLockManager(({ active }) => {
    if (!els.wakeLockIndicator) return;
    els.wakeLockIndicator.classList.toggle('is-active', active);
    els.wakeLockIndicator.title = active
      ? 'Tela mantida acesa automaticamente'
      : 'Bloqueio automático de tela desativado';
  });

  // ==========================================================================
  // Inicialização da página
  // ==========================================================================

  function resolveInitialServerUrl() {
    const params = new URLSearchParams(window.location.search);
    const fromQuery = params.get('server');
    if (fromQuery && isAllowedServerUrl(fromQuery)) return cleanUrl(fromQuery);

    const fromConfig =
      window.INTERCOM_CONFIG && typeof window.INTERCOM_CONFIG.serverUrl === 'string'
        ? window.INTERCOM_CONFIG.serverUrl
        : '';
    if (fromConfig.trim() && isAllowedServerUrl(fromConfig)) return cleanUrl(fromConfig);

    const fromStorage = localStorage.getItem(STORAGE_KEYS.serverUrl) || '';
    if (fromStorage.trim() && isAllowedServerUrl(fromStorage)) return cleanUrl(fromStorage);

    return window.location.origin;
  }

  function cleanUrl(url) {
    return url.trim().replace(/\/+$/, '');
  }

  /**
   * Valida se uma URL de servidor usa protocolo seguro (HTTPS) ou localhost em desenvolvimento.
   */
  function isAllowedServerUrl(rawUrl) {
    try {
      const parsed = new URL(rawUrl);
      if (parsed.protocol === 'https:') return true;
      if (
        parsed.protocol === 'http:' &&
        (parsed.hostname === 'localhost' || parsed.hostname === '127.0.0.1' || parsed.hostname === '::1')
      ) {
        return true;
      }
      return false;
    } catch (_err) {
      return false;
    }
  }

  function loadSavedPreferences() {
    const savedName = localStorage.getItem(STORAGE_KEYS.name) || '';
    const savedPin = localStorage.getItem(STORAGE_KEYS.pin) || '';
    const params = new URLSearchParams(window.location.search);
    const pinFromQuery = params.get('pin');

    if (savedName) {
      els.inputName.value = savedName;
      syncPresetChips(savedName);
    }

    if (pinFromQuery) {
      const normalizedPin = pinFromQuery.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
      els.inputPin.value = normalizedPin;
      if (normalizedPin && els.inviteReceivedBanner) {
        els.inviteReceivedBanner.textContent = `Convite para a sala ${normalizedPin}. Escolha sua função e toque em Entrar.`;
        els.inviteReceivedBanner.hidden = false;
      }
      window.setTimeout(() => {
        if (!els.inputName.value.trim()) {
          els.inputName.focus();
        } else {
          els.joinSubmit.focus();
        }
      }, 60);
    } else if (savedPin) {
      els.inputPin.value = savedPin;
    }

    const configuredServer =
      window.INTERCOM_CONFIG && window.INTERCOM_CONFIG.serverUrl
        ? cleanUrl(window.INTERCOM_CONFIG.serverUrl)
        : '';
    const storedServer = localStorage.getItem(STORAGE_KEYS.serverUrl) || '';
    if (storedServer && storedServer !== window.location.origin) {
      els.inputServerUrl.value = storedServer;
    } else if (configuredServer) {
      els.inputServerUrl.value = configuredServer;
    }
  }

  function registerServiceWorker() {
    if (!('serviceWorker' in navigator)) return;

    let reloadingForUpdate = false;
    const hadController = Boolean(navigator.serviceWorker.controller);

    // Quando um novo Service Worker assume o controle (app instalado atualizado),
    // recarrega automaticamente se o operador estiver na tela inicial (sem cortar áudio ao vivo).
    navigator.serviceWorker.addEventListener('controllerchange', () => {
      if (!hadController || reloadingForUpdate || state.inRoom) return;
      reloadingForUpdate = true;
      window.location.reload();
    });

    window.addEventListener('load', () => {
      navigator.serviceWorker
        .register('./sw.js', { updateViaCache: 'none' })
        .then((registration) => {
          // Força verificação de atualização sempre que o app instalado abre ou volta para frente
          registration.update().catch(() => {});
          document.addEventListener('visibilitychange', () => {
            if (document.visibilityState === 'visible' && !state.inRoom) {
              registration.update().catch(() => {});
            }
          });
        })
        .catch((err) => {
          console.warn('[PWA] Falha ao registrar Service Worker:', err);
        });
    });
  }

  // ==========================================================================
  // Utilitários de UI
  // ==========================================================================

  function showJoinError(message) {
    if (!message) {
      els.joinError.hidden = true;
      els.joinError.textContent = '';
      return;
    }
    els.joinError.textContent = message;
    els.joinError.hidden = false;
  }

  function showRoomAlert(message) {
    if (state.roomNoticeTimer) {
      window.clearTimeout(state.roomNoticeTimer);
      state.roomNoticeTimer = null;
    }
    els.roomAlert.className = 'inline-alert inline-alert--error';
    if (!message) {
      els.roomAlert.hidden = true;
      els.roomAlert.textContent = '';
      return;
    }
    els.roomAlert.textContent = message;
    els.roomAlert.hidden = false;
  }

  function showRoomNotice(message, durationMs = 5500) {
    if (!message) return;
    if (state.roomNoticeTimer) {
      window.clearTimeout(state.roomNoticeTimer);
      state.roomNoticeTimer = null;
    }
    els.roomAlert.className = 'inline-alert inline-alert--warning';
    els.roomAlert.textContent = message;
    els.roomAlert.hidden = false;
    state.roomNoticeTimer = window.setTimeout(() => {
      state.roomNoticeTimer = null;
      if (els.roomAlert.textContent === message) {
        els.roomAlert.hidden = true;
        els.roomAlert.textContent = '';
        els.roomAlert.className = 'inline-alert inline-alert--error';
      }
    }, durationMs);
  }

  function setJoinLoading(loading) {
    els.joinSubmit.disabled = loading;
    els.joinSubmit.classList.toggle('is-loading', loading);
    const label = els.joinSubmit.querySelector('.btn-primary__label');
    if (label) {
      label.textContent = loading ? 'Entrando...' : 'Entrar na Sala';
    }
  }

  function setConnectionStatus(kind, text) {
    els.connectionStatus.className = `status-pill status-pill--${kind}`;
    els.connectionStatusText.textContent = text;
  }

  function triggerHaptic(ms) {
    if (navigator && typeof navigator.vibrate === 'function') {
      try {
        navigator.vibrate(ms);
      } catch (_err) {
        // Ignora se bloqueado pelo sistema
      }
    }
  }

  function syncPresetChips(currentName) {
    const normalized = currentName.trim().toLowerCase();
    let matchedStandard = false;
    let otherChip = null;

    els.presetChips.forEach((chip) => {
      const role = chip.dataset.role || '';
      if (role === '__other__') {
        otherChip = chip;
        chip.classList.remove('is-selected');
        return;
      }
      const matches = role.toLowerCase() === normalized && normalized.length > 0;
      if (matches) matchedStandard = true;
      chip.classList.toggle('is-selected', matches);
    });

    if (otherChip && normalized.length > 0 && !matchedStandard) {
      otherChip.classList.add('is-selected');
    }
  }

  function switchScreen(toRoom) {
    els.joinScreen.hidden = toRoom;
    els.joinScreen.classList.toggle('screen--active', !toRoom);
    els.roomScreen.hidden = !toRoom;
    els.roomScreen.classList.toggle('screen--active', toRoom);
  }

  function connectionLabel(connState) {
    switch (connState) {
      case 'connected':
        return 'Conectado';
      case 'connecting':
        return 'Conectando...';
      case 'reconnecting':
        return 'Reconectando...';
      case 'failed':
        return 'Sem rota P2P';
      default:
        return 'Online';
    }
  }

  function renderSpeakerBanner() {
    const activeSpeakers = [];
    for (const user of state.users.values()) {
      if (user.isSpeaking && user.id !== state.selfId) {
        activeSpeakers.push(user.name);
      }
    }

    if (state.isTransmitting) {
      els.speakerBanner.className = 'speaker-banner speaker-banner--tx';
      els.speakerBannerTitle.textContent = state.isMicLocked
        ? 'NO AR — Mãos livres ativo'
        : 'NO AR — Você está falando';
      els.speakerBannerDetail.textContent =
        activeSpeakers.length > 0
          ? `Também falando: ${activeSpeakers.join(', ')}`
          : state.isMicLocked
            ? 'Toque no botão ou na trava para fechar o microfone.'
            : 'Solte o botão quando terminar de falar.';
      return;
    }

    if (activeSpeakers.length > 0) {
      els.speakerBanner.className = 'speaker-banner speaker-banner--rx';
      els.speakerBannerTitle.textContent =
        activeSpeakers.length === 1
          ? activeSpeakers[0]
          : `${activeSpeakers.length} operadores falando`;
      els.speakerBannerDetail.textContent =
        activeSpeakers.length === 1
          ? 'Falando agora'
          : activeSpeakers.join(' · ');
      return;
    }

    els.speakerBanner.className = 'speaker-banner speaker-banner--idle';
    els.speakerBannerTitle.textContent = 'Linha livre';
    const othersCount = Math.max(0, state.users.size - 1);
    els.speakerBannerDetail.textContent =
      othersCount === 0
        ? `Compartilhe o PIN ${state.pin} com a equipe para conectar.`
        : 'Segure o botão abaixo para falar com a equipe.';
  }

  function renderCrewList() {
    const users = Array.from(state.users.values()).sort((a, b) => {
      // Usuário atual primeiro; depois quem está falando; depois ordem alfabética
      if (a.id === state.selfId) return -1;
      if (b.id === state.selfId) return 1;
      if (a.isSpeaking !== b.isSpeaking) return a.isSpeaking ? -1 : 1;
      return a.name.localeCompare(b.name, 'pt-BR');
    });

    els.crewCount.textContent = String(users.length);
    els.crewList.textContent = '';

    if (users.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'crew-empty';
      empty.textContent = 'Aguardando operadores entrarem na sala.';
      els.crewList.appendChild(empty);
      return;
    }

    users.forEach((user) => {
      const isSelf = user.id === state.selfId;
      const li = document.createElement('li');
      li.className = 'crew-item';
      if (user.isSpeaking) {
        li.classList.add(isSelf ? 'is-self-speaking' : 'is-speaking');
      }

      const left = document.createElement('div');
      left.className = 'crew-item__left';

      const dot = document.createElement('span');
      dot.className = 'crew-item__dot';
      if (user.isSpeaking) {
        dot.classList.add(isSelf ? 'crew-item__dot--self-speaking' : 'crew-item__dot--speaking');
      } else if (isSelf) {
        dot.classList.add('crew-item__dot--connected');
      } else {
        dot.classList.add(`crew-item__dot--${user.connectionState || 'connecting'}`);
      }

      const nameEl = document.createElement('span');
      nameEl.className = 'crew-item__name';
      nameEl.textContent = user.name;

      left.appendChild(dot);
      left.appendChild(nameEl);

      if (isSelf) {
        const badge = document.createElement('span');
        badge.className = 'crew-self-badge';
        badge.textContent = 'Você';
        left.appendChild(badge);
      }

      const statusEl = document.createElement('span');
      statusEl.className = 'crew-item__status';
      if (user.isSpeaking) {
        statusEl.textContent = isSelf ? 'Transmitindo' : 'Falando';
      } else if (isSelf) {
        statusEl.textContent = state.isStandby ? 'Em pausa' : 'Mic livre';
      } else if (user.presence === 'background') {
        statusEl.textContent = 'Em outro app';
      } else if (user.presence === 'reconnecting') {
        statusEl.textContent = 'Reconectando...';
      } else if (user.presence === 'paused') {
        statusEl.textContent = 'Em pausa';
      } else {
        statusEl.textContent = connectionLabel(user.connectionState);
      }

      li.appendChild(left);
      li.appendChild(statusEl);
      els.crewList.appendChild(li);
    });

    if (users.length === 1) {
      const hint = document.createElement('li');
      hint.className = 'crew-empty';

      const msg = document.createElement('span');
      msg.textContent = `Só você na sala ${state.pin} por enquanto.`;

      const inviteAction = document.createElement('button');
      inviteAction.type = 'button';
      inviteAction.className = 'crew-empty-action';
      inviteAction.textContent = 'Mostrar QR Code / Convidar';
      inviteAction.addEventListener('click', openInviteDialog);

      hint.appendChild(msg);
      hint.appendChild(inviteAction);
      els.crewList.appendChild(hint);
    }
  }

  // ==========================================================================
  // Convite Rápido (QR Code, WhatsApp, Copiar Link e Compartilhar)
  // ==========================================================================

  function buildInviteUrl() {
    const url = new URL(window.location.href);
    url.search = '';
    url.hash = '';
    url.searchParams.set('pin', state.pin);

    const defaultConfigServer =
      window.INTERCOM_CONFIG && typeof window.INTERCOM_CONFIG.serverUrl === 'string'
        ? cleanUrl(window.INTERCOM_CONFIG.serverUrl)
        : '';

    if (
      state.serverUrl &&
      cleanUrl(state.serverUrl) !== cleanUrl(window.location.origin) &&
      cleanUrl(state.serverUrl) !== defaultConfigServer
    ) {
      url.searchParams.set('server', cleanUrl(state.serverUrl));
    }

    return url.toString();
  }

  function renderInviteQr(url) {
    els.inviteQrContainer.textContent = '';

    if (typeof window.qrcode !== 'function') {
      const fallback = document.createElement('span');
      fallback.className = 'qr-fallback';
      fallback.textContent = 'QR Code indisponível offline. Copie o link abaixo.';
      els.inviteQrContainer.appendChild(fallback);
      return;
    }

    try {
      const qr = window.qrcode(0, 'M');
      qr.addData(url, 'Byte');
      qr.make();
      const svgMarkup = qr.createSvgTag({ scalable: true, margin: 0 });
      const parsed = new DOMParser().parseFromString(svgMarkup, 'image/svg+xml');
      const svgEl = parsed.documentElement;
      if (svgEl && svgEl.nodeName.toLowerCase() === 'svg') {
        els.inviteQrContainer.appendChild(document.importNode(svgEl, true));
      } else {
        throw new Error('Invalid SVG');
      }
    } catch (_err) {
      const fallback = document.createElement('span');
      fallback.className = 'qr-fallback';
      fallback.textContent = 'Não foi possível gerar o QR Code. Use o botão Copiar link.';
      els.inviteQrContainer.appendChild(fallback);
    }
  }

  function openInviteDialog() {
    if (!state.inRoom || !els.inviteDialog) return;

    const url = buildInviteUrl();
    const isLocalhost = ['localhost', '127.0.0.1', '::1'].includes(window.location.hostname);

    els.inviteDialogPin.textContent = state.pin;
    els.inviteUrlText.textContent = url;
    els.inviteUrlText.title = url;
    els.inviteLocalhostWarning.hidden = !isLocalhost;
    els.inviteShareButton.hidden = typeof navigator.share !== 'function';

    renderInviteQr(url);
    resetCopyButton();

    if (!els.inviteDialog.open) {
      els.inviteDialog.showModal();
    }
  }

  function closeInviteDialog() {
    if (els.inviteDialog && els.inviteDialog.open) {
      els.inviteDialog.close();
    }
  }

  function resetCopyButton() {
    if (state.copyResetTimer) {
      window.clearTimeout(state.copyResetTimer);
      state.copyResetTimer = null;
    }
    els.inviteCopyButton.classList.remove('is-copied');
    els.inviteCopyLabel.textContent = 'Copiar link';
  }

  async function copyInviteLink() {
    const url = buildInviteUrl();
    let copied = false;

    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(url);
        copied = true;
      } catch (_err) {
        copied = false;
      }
    }

    if (!copied) {
      const temp = document.createElement('textarea');
      temp.value = url;
      temp.setAttribute('readonly', '');
      temp.style.position = 'fixed';
      temp.style.opacity = '0';
      document.body.appendChild(temp);
      temp.select();
      try {
        copied = document.execCommand('copy');
      } catch (_err) {
        copied = false;
      }
      document.body.removeChild(temp);
    }

    if (copied) {
      els.inviteCopyButton.classList.add('is-copied');
      els.inviteCopyLabel.textContent = 'Link copiado!';
      if (state.copyResetTimer) window.clearTimeout(state.copyResetTimer);
      state.copyResetTimer = window.setTimeout(resetCopyButton, 2500);
    }
  }

  function shareOnWhatsapp() {
    const url = buildInviteUrl();
    const message = `Entre no Intercom da equipe técnica (Sala ${state.pin}): ${url}`;
    const waUrl = `https://wa.me/?text=${encodeURIComponent(message)}`;
    window.open(waUrl, '_blank', 'noopener,noreferrer');
  }

  async function shareNative() {
    if (typeof navigator.share !== 'function') return;
    const url = buildInviteUrl();
    try {
      await navigator.share({
        title: `Backstage Intercom — Sala ${state.pin}`,
        text: `Entre no intercomunicador da equipe (Sala ${state.pin}):`,
        url
      });
    } catch (err) {
      if (err && err.name !== 'AbortError') {
        await copyInviteLink();
      }
    }
  }

  function refreshRoomUI() {
    renderSpeakerBanner();
    renderCrewList();
  }

  // ==========================================================================
  // Controle PTT (Push-to-Talk) e Mãos Livres
  // ==========================================================================

  function updateTransmitUI() {
    const active = state.isTransmitting;
    const warming = state.isOpeningMic && !active;

    els.pttRingWrap.classList.toggle('is-transmitting', active);
    els.pttButton.classList.toggle('is-transmitting', active);
    els.pttButton.classList.toggle('is-warming', warming);
    els.pttButton.setAttribute('aria-pressed', String(active));

    if (active && state.isMicLocked) {
      els.pttLabel.textContent = 'MIC TRAVADO (NO AR)';
      els.pttSublabel.textContent = 'Toque para liberar o mic';
    } else if (active) {
      els.pttLabel.textContent = 'TRANSMITINDO';
      els.pttSublabel.textContent = 'Solte para liberar o mic';
    } else if (warming) {
      els.pttLabel.textContent = 'ABRINDO MIC...';
      els.pttSublabel.textContent = 'Aguarde o bipe';
    } else {
      els.pttLabel.textContent = 'SEGURE PARA FALAR';
      els.pttSublabel.textContent = 'Microfone desligado';
    }

    els.lockMicButton.classList.toggle('is-locked', state.isMicLocked);
    els.lockMicButton.setAttribute('aria-pressed', String(state.isMicLocked));
    els.lockMicLabel.textContent = state.isMicLocked
      ? 'Mic travado'
      : 'Mãos livres';

    if (!active) {
      els.pttRingWrap.style.setProperty('--vu', '0');
    }
  }

  function startVuLoop() {
    if (state.vuRafId) return;
    const tick = () => {
      if (!state.isTransmitting) {
        els.pttRingWrap.style.setProperty('--vu', '0');
        state.vuRafId = null;
        return;
      }
      const level = state.webrtc
        ? Math.max(state.webrtc.getVoiceLevel(), state.audioCues.getVoiceLevel())
        : state.audioCues.getVoiceLevel();
      els.pttRingWrap.style.setProperty('--vu', level.toFixed(3));
      state.vuRafId = window.requestAnimationFrame(tick);
    };
    state.vuRafId = window.requestAnimationFrame(tick);
  }

  function stopVuLoop() {
    if (state.vuRafId) {
      window.cancelAnimationFrame(state.vuRafId);
      state.vuRafId = null;
    }
    els.pttRingWrap.style.setProperty('--vu', '0');
  }

  async function applyTransmitState(shouldTransmit, { silent = false } = {}) {
    if (!state.inRoom || !state.webrtc) return;

    if (shouldTransmit) {
      if (state.isTransmitting || state.isOpeningMic) return;

      showRoomAlert('');
      stopMicTest();
      state.isOpeningMic = true;
      updateTransmitUI();

      // Garante AudioContext ativo dentro do gesto do usuário (iOS/Android)
      await state.audioCues.unlock();
      // Se o usuário soltou o PTT enquanto o AudioContext retomava, aborta sem abrir o mic
      if (!state.inRoom || !state.isOpeningMic || (!state.isHoldingPtt && !state.isMicLocked)) {
        state.isOpeningMic = false;
        updateTransmitUI();
        return;
      }
      state.webrtc.setAudioContext(state.audioCues.ctx);

      let result;
      try {
        result = await state.webrtc.setTransmit(true);
      } catch (err) {
        state.isOpeningMic = false;
        state.isHoldingPtt = false;
        state.isMicLocked = false;
        state.isTransmitting = false;
        updateTransmitUI();
        refreshRoomUI();

        if (err && err.name === 'NotAllowedError') {
          showRoomAlert(
            'Permissão do microfone negada. Libere o microfone nas configurações do navegador para falar (você continua ouvindo a equipe).'
          );
        } else if (err && err.name === 'NotFoundError') {
          showRoomAlert('Nenhum microfone encontrado neste dispositivo. Conecte seu fone e tente novamente.');
        } else {
          showRoomAlert(
            (err && err.message) || 'Não foi possível abrir o microfone. Verifique se está acessando via HTTPS.'
          );
        }
        return;
      }

      if (!result || !result.active) {
        state.isOpeningMic = false;
        if (result && result.fallbackToDefaultDevice) {
          state.micDeviceId = '';
          state.selectedMicLabel = 'Automático';
          localStorage.removeItem(STORAGE_KEYS.micDeviceId);
          updateMicChipUI();
        }
        if (result && result.permissionPrompted && state.inRoom) {
          els.speakerBanner.className = 'speaker-banner speaker-banner--idle';
          els.speakerBannerTitle.textContent = 'Microfone permitido!';
          els.speakerBannerDetail.textContent = 'Segure o botão novamente para falar.';
          if (state.micPermissionHintTimer) window.clearTimeout(state.micPermissionHintTimer);
          state.micPermissionHintTimer = window.setTimeout(() => {
            state.micPermissionHintTimer = null;
            if (state.inRoom) refreshRoomUI();
          }, 3500);
        }
        updateTransmitUI();
        return;
      }

      state.isOpeningMic = false;
      state.isTransmitting = true;
      // IMPORTANTE (bug iOS Safari): nunca criar 2x createMediaStreamSource no mesmo rawStream!
      // Quando Modo Rádio está ativo, o AnalyserNode fica dentro do voice-processor.js.
      // Quando está no caminho direto (Áudio limpo), audioCues é o único consumidor.
      if (result.usesDirectRawTrack && result.rawStream) {
        state.audioCues.attachLocalStream(result.rawStream);
      } else {
        state.audioCues.detachLocalStream();
      }
      if (result.fallbackToDefaultDevice) {
        state.micDeviceId = '';
        state.selectedMicLabel = 'Automático';
        localStorage.removeItem(STORAGE_KEYS.micDeviceId);
        updateMicChipUI();
      }

      const selfUser = state.users.get(state.selfId);
      if (selfUser) {
        selfUser.isSpeaking = true;
      }

      if (state.socket && state.socket.connected) {
        state.socket.emit('speaking-state', { speaking: true });
      }

      if (!silent) {
        state.audioCues.playTxStart();
        triggerHaptic(22);
      }

      startVuLoop();
      updateTransmitUI();
      refreshRoomUI();
      return;
    }

    // Fechar microfone e liberar hardware (para câmera / WhatsApp)
    const wasLive = state.isTransmitting;
    if (!wasLive && !state.isOpeningMic) return;

    state.isOpeningMic = false;
    state.isTransmitting = false;

    state.webrtc.setTransmit(false);

    const selfUser = state.users.get(state.selfId);
    if (selfUser) {
      selfUser.isSpeaking = false;
    }

    stopVuLoop();
    updateTransmitUI();
    refreshRoomUI();

    if (wasLive) {
      if (state.socket && state.socket.connected) {
        state.socket.emit('speaking-state', { speaking: false });
      }
      if (!silent) {
        state.audioCues.playTxEnd();
        triggerHaptic(14);
      }
    }

    // Suspende o AudioContext logo após o roger beep para que o iOS Safari
    // saia do modo .playAndRecord ("em ligação") e libere a Câmera/WhatsApp.
    state.audioCues.scheduleSuspend(240);
  }

  /**
   * O sistema (ligação, outro app, fone Bluetooth reconectando) tirou o microfone do app.
   * Corrige a tela para não mostrar "TRANSMITINDO" sem áudio e tenta reabrir até 2 vezes
   * se o operador ainda estiver segurando o PTT ou com Mãos livres ativo.
   */
  async function handleMicLost() {
    if (!state.inRoom) return;

    const wasHolding = state.isHoldingPtt || state.isMicLocked;
    const wasLive = state.isTransmitting;

    state.isOpeningMic = false;
    state.isTransmitting = false;
    stopVuLoop();

    const selfUser = state.users.get(state.selfId);
    if (selfUser) selfUser.isSpeaking = false;
    if (wasLive && state.socket && state.socket.connected) {
      state.socket.emit('speaking-state', { speaking: false });
    }
    updateTransmitUI();
    refreshRoomUI();

    const now = Date.now();
    if (now - state.micRetryWindowStart > 15000) {
      state.micRetryWindowStart = now;
      state.micRetries = 0;
    }

    if (wasHolding && state.micRetries < 2) {
      state.micRetries += 1;
      showRoomAlert('Microfone interrompido pelo sistema. Reabrindo...');
      await new Promise((resolve) => window.setTimeout(resolve, 400));

      if (state.inRoom && (state.isHoldingPtt || state.isMicLocked)) {
        await applyTransmitState(true, { silent: true });
        if (state.isTransmitting) {
          showRoomAlert('');
          return;
        }
      }
    }

    state.isHoldingPtt = false;
    state.isMicLocked = false;
    updateTransmitUI();
    // Se a reabertura já mostrou um erro mais específico (ex.: permissão negada), mantém aquele
    if (els.roomAlert.hidden || /Reabrindo/.test(els.roomAlert.textContent)) {
      showRoomAlert(
        'Microfone interrompido (ligação, outro app ou fone). Segure o botão para falar de novo.'
      );
    }
    state.audioCues.playTxEnd();
  }

  function handlePttPress() {
    if (!state.inRoom) return;

    // Se o microfone estiver travado em Mãos Livres, tocar no PTT destrava com segurança
    if (state.isMicLocked) {
      state.isMicLocked = false;
      state.isHoldingPtt = false;
      applyTransmitState(false);
      return;
    }

    state.isHoldingPtt = true;
    applyTransmitState(true);
  }

  function handlePttRelease() {
    if (!state.inRoom) return;
    state.isHoldingPtt = false;
    if (!state.isMicLocked) {
      applyTransmitState(false);
    }
  }

  function toggleMicLock() {
    if (!state.inRoom) return;
    state.isMicLocked = !state.isMicLocked;
    if (state.isMicLocked) {
      applyTransmitState(true);
    } else {
      state.isHoldingPtt = false;
      applyTransmitState(false);
    }
  }

  function bindPttControls() {
    const btn = els.pttButton;

    // Bloqueia menu de contexto ao segurar o dedo no botão PTT (Android/iOS)
    btn.addEventListener('contextmenu', (e) => e.preventDefault());
    btn.addEventListener('dragstart', (e) => e.preventDefault());

    // Eventos de toque (Mobile)
    btn.addEventListener(
      'touchstart',
      (e) => {
        e.preventDefault();
        state.touchActive = true;
        handlePttPress();
      },
      { passive: false }
    );

    btn.addEventListener(
      'touchend',
      (e) => {
        e.preventDefault();
        handlePttRelease();
        window.setTimeout(() => {
          state.touchActive = false;
        }, 350);
      },
      { passive: false }
    );

    btn.addEventListener(
      'touchcancel',
      (e) => {
        e.preventDefault();
        handlePttRelease();
        state.touchActive = false;
      },
      { passive: false }
    );

    // Eventos de mouse (Desktop)
    btn.addEventListener('mousedown', (e) => {
      if (state.touchActive || e.button !== 0) return;
      handlePttPress();
    });

    window.addEventListener('mouseup', () => {
      if (state.isHoldingPtt && !state.touchActive) {
        handlePttRelease();
      }
    });

    btn.addEventListener('mouseleave', () => {
      if (state.isHoldingPtt && !state.touchActive) {
        handlePttRelease();
      }
    });

    // Atalhos rápidos no computador (Espaço = PTT, M = Mãos livres, R = Modo Rádio)
    window.addEventListener('keydown', (e) => {
      if (!state.inRoom || e.repeat || e.ctrlKey || e.metaKey || e.altKey) return;
      const tag = (e.target && e.target.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'BUTTON') return;

      if (e.code === 'Space') {
        e.preventDefault();
        handlePttPress();
      } else if (e.code === 'KeyM') {
        e.preventDefault();
        toggleMicLock();
      } else if (e.code === 'KeyR') {
        e.preventDefault();
        toggleRadioMode();
      }
    });

    window.addEventListener('keyup', (e) => {
      if (!state.inRoom || e.code !== 'Space') return;
      if (state.isHoldingPtt) {
        e.preventDefault();
        handlePttRelease();
      }
    });

    // Solta PTT se perder foco da janela (nunca deixa microfone aberto sem querer)
    window.addEventListener('blur', () => {
      if (state.isHoldingPtt && !state.isMicLocked) {
        handlePttRelease();
      }
    });

    document.addEventListener('visibilitychange', async () => {
      if (document.visibilityState !== 'visible') {
        stopMicTest();
        if (state.isHoldingPtt && !state.isMicLocked) {
          handlePttRelease();
        }
        if (state.inRoom) {
          if (state.autoPauseOnLeave && !state.isStandby) {
            await enterStandby({ auto: true });
          } else {
            if (!state.isStandby && state.socket && state.socket.connected) {
              state.socket.emit('presence-state', { status: 'background' });
            }
            if (!state.isTransmitting) {
              state.audioCues.suspend();
            }
          }
        }
        return;
      }

      if (!state.inRoom) return;

      // Se pausou automaticamente ao sair para filmar/usar outro app, retoma sozinho ao voltar
      if (state.autoPausedByLeave && state.isStandby) {
        await resumeFromStandby();
        return;
      }

      // Ao voltar para o app (ex.: após gravar áudio no WhatsApp), retoma áudio,
      // força reconexão se o SO congelou o WebSocket e re-ativa streams remotos.
      if (!state.isStandby) {
        state.wakeLock.enable();
        if (state.socket && state.socket.connected) {
          state.socket.emit('presence-state', { status: 'active' });
          sendHeartbeatNow();
        }
        if (state.webrtc) {
          await state.webrtc.resumeAudio();
          await state.webrtc.refreshAudioOutputRoute();
        }
        if (state.socket && !state.socket.connected) {
          setConnectionStatus('reconnecting', 'Reconectando...');
          state.socket.connect();
        } else if (state.webrtc) {
          state.webrtc.reconnectStalePeers();
        }
      }
    });

    // No iOS Safari, pagehide dispara de forma mais confiável que beforeunload ao trocar de app/aba
    window.addEventListener('pagehide', () => {
      stopMicTest();
      if (state.isHoldingPtt || state.isMicLocked || state.isTransmitting) {
        state.isHoldingPtt = false;
        state.isMicLocked = false;
        applyTransmitState(false, { silent: true });
      }
      state.audioCues.suspend();
    });

    // Trava Mãos Livres
    els.lockMicButton.addEventListener('click', toggleMicLock);

    // Modo Rádio vs Áudio Limpo (comparação ao vivo)
    els.radioModeButton.addEventListener('click', toggleRadioMode);
  }

  function updateRadioModeUI(available = true) {
    els.radioModeButton.classList.toggle('is-on', state.radioMode);
    els.radioModeButton.setAttribute('aria-pressed', String(state.radioMode));
    els.radioModeButton.disabled = !available;
    if (!available) {
      els.radioModeLabel.textContent = 'Modo Rádio: N/D';
      return;
    }
    els.radioModeLabel.textContent = state.radioMode
      ? 'Modo Rádio: ON'
      : 'Áudio limpo';
  }

  function toggleRadioMode() {
    const nextMode = !state.radioMode;
    state.radioMode = nextMode;
    localStorage.setItem(STORAGE_KEYS.radioMode, state.radioMode ? 'on' : 'off');
    if (nextMode && state.isTransmitting) {
      // Desconecta o AnalyserNode externo antes de criar o voice-processor (evita duplo source no iOS)
      state.audioCues.detachLocalStream();
    }
    const available = state.webrtc ? state.webrtc.setRadioMode(state.radioMode) : true;
    updateRadioModeUI(available);
  }

  // ==========================================================================
  // Fluxo de Conexão (Socket.io + WebRTC)
  // ==========================================================================

  function emitJoinRoom(socket) {
    return new Promise((resolve) => {
      const timeout = window.setTimeout(() => {
        resolve({ ok: false, error: 'Tempo esgotado ao conectar na sala. Tente novamente.' });
      }, 10000);

      socket.emit(
        'join-room',
        {
          name: state.name,
          pin: state.pin,
          accessCode: state.accessCode
        },
        (response) => {
          window.clearTimeout(timeout);
          resolve(response || { ok: false, error: 'Resposta inválida do servidor.' });
        }
      );
    });
  }

  function connectSocket(serverUrl) {
    return new Promise((resolve, reject) => {
      if (typeof window.io !== 'function') {
        reject(new Error('Biblioteca Socket.io não carregada. Verifique sua conexão e recarregue.'));
        return;
      }

      const socket = window.io(serverUrl, {
        transports: ['websocket', 'polling'],
        reconnection: true,
        reconnectionAttempts: Infinity,
        reconnectionDelay: 800,
        reconnectionDelayMax: 4000,
        randomizationFactor: 0.3,
        timeout: 10000
      });

      const onInitialConnect = () => {
        socket.off('connect_error', onInitialError);
        resolve(socket);
      };

      const onInitialError = (err) => {
        socket.off('connect', onInitialConnect);
        socket.disconnect();
        reject(
          new Error(
            `Não foi possível conectar ao servidor (${serverUrl}). ${err && err.message ? err.message : ''}`.trim()
          )
        );
      };

      socket.once('connect', onInitialConnect);
      socket.once('connect_error', onInitialError);
    });
  }

  function updateMediaSession(active) {
    if (!('mediaSession' in navigator)) return;
    try {
      if (!active) {
        navigator.mediaSession.metadata = null;
        navigator.mediaSession.playbackState = 'none';
        navigator.mediaSession.setActionHandler('play', null);
        return;
      }
      if (typeof window.MediaMetadata === 'function') {
        navigator.mediaSession.metadata = new window.MediaMetadata({
          title: 'Backstage Intercom',
          artist: `Sala ${state.pin}`,
          album: state.name
        });
      }
      navigator.mediaSession.playbackState = 'playing';
      navigator.mediaSession.setActionHandler('play', async () => {
        if (!state.inRoom || state.isStandby) return;
        await state.audioCues.unlock();
        if (state.webrtc) {
          await state.webrtc.resumeAudio();
          await state.webrtc.refreshAudioOutputRoute();
        }
      });
    } catch (_err) {
      // Ignora navegadores sem suporte completo a MediaSession
    }
  }

  function clearDisconnectAlertTimer() {
    if (state.disconnectAlertTimer) {
      window.clearTimeout(state.disconnectAlertTimer);
      state.disconnectAlertTimer = null;
    }
  }

  function stopRealtimeHeartbeat() {
    if (state.heartbeatTimer) {
      window.clearInterval(state.heartbeatTimer);
      state.heartbeatTimer = null;
    }
    if (state.keepAliveTimer) {
      window.clearInterval(state.keepAliveTimer);
      state.keepAliveTimer = null;
    }
  }

  async function rejoinCurrentRoomSilently(socket) {
    if (!state.inRoom || state.isStandby || !socket || !socket.connected) return;
    const res = await emitJoinRoom(socket);
    if (!res.ok) return;
    showRoomAlert('');
    state.selfId = res.selfId;
    state.webrtc.setSelfId(res.selfId);
    state.webrtc.setIceServers(res.iceServers);
    state.webrtc.resetPeers();
    syncUsersFromServer(res.users || []);
    setConnectionStatus('online', 'Online');
    if (state.isTransmitting) {
      socket.emit('speaking-state', { speaking: true });
    }
    for (const peer of res.existingPeers || []) {
      await state.webrtc.ensurePeerConnection(peer.id, true);
    }
    await state.webrtc.refreshAudioOutputRoute();
    refreshRoomUI();
  }

  function sendHeartbeatNow() {
    if (!state.inRoom || state.isStandby || !state.socket) return;

    if (!state.socket.connected) {
      state.socket.connect();
      return;
    }

    const isVisible = document.visibilityState === 'visible';
    let answered = false;
    let ackTimeout = null;

    // Só força reconexão por timeout quando o app está em primeiro plano.
    // Em segundo plano, navegadores móveis atrasam timers e o pingTimeout/recovery do servidor segura a sessão.
    if (isVisible) {
      ackTimeout = window.setTimeout(() => {
        if (!answered && state.inRoom && !state.isStandby && state.socket && document.visibilityState === 'visible') {
          setConnectionStatus('reconnecting', 'Reconectando...');
          state.socket.disconnect();
          state.socket.connect();
        }
      }, 6000);
    }

    state.socket.emit('heartbeat', {}, (res) => {
      answered = true;
      if (ackTimeout) window.clearTimeout(ackTimeout);
      if (!state.inRoom || state.isStandby) return;

      if (!res || res.inRoom === false) {
        rejoinCurrentRoomSilently(state.socket);
        return;
      }

      if (Array.isArray(res.users)) {
        syncUsersFromServer(res.users);
        refreshRoomUI();
      }
      if (state.webrtc) {
        state.webrtc.reconnectStalePeers();
      }
    });
  }

  /**
   * Mantém a sala sincronizada em tempo real (a cada 12s) e impede que o servidor
   * (ex.: Render) ou o firewall da operadora derrubem a conexão por inatividade.
   */
  function startRealtimeHeartbeat() {
    stopRealtimeHeartbeat();

    state.heartbeatTimer = window.setInterval(sendHeartbeatNow, 12000);

    // Ping leve em /health a cada 45s para manter o servidor Render sempre acordado durante o evento
    state.keepAliveTimer = window.setInterval(() => {
      if (!state.inRoom || state.isStandby || !state.serverUrl) return;
      if (typeof window.fetch === 'function') {
        window.fetch(`${state.serverUrl}/health`, { method: 'GET', cache: 'no-store' }).catch(() => {});
      }
    }, 45000);
  }

  function attachSocketHandlers(socket) {
    socket.on('disconnect', () => {
      if (!state.inRoom || state.isStandby) return;
      setConnectionStatus('reconnecting', 'Reconectando...');
      // Aguarda 4s antes de exibir alerta vermelho (quedas rápidas de Wi-Fi/4G recuperam em silêncio)
      clearDisconnectAlertTimer();
      state.disconnectAlertTimer = window.setTimeout(() => {
        state.disconnectAlertTimer = null;
        if (state.inRoom && !state.isStandby && state.socket && !state.socket.connected) {
          showRoomAlert('Conexão perdida com o servidor. Tentando reconectar automaticamente...');
        }
      }, 4000);
    });

    socket.on('connect', async () => {
      clearDisconnectAlertTimer();
      if (!state.inRoom || state.isStandby) return;

      // Se o Socket.io recuperou a sessão sem perder o socket.id, mantém toda a malha WebRTC intacta!
      if (socket.recovered) {
        showRoomAlert('');
        setConnectionStatus('online', 'Online');
        if (document.visibilityState === 'visible') {
          socket.emit('presence-state', { status: 'active' });
        }
        if (state.isTransmitting) {
          socket.emit('speaking-state', { speaking: true });
        }
        if (state.webrtc) {
          await state.webrtc.refreshAudioOutputRoute();
          state.webrtc.reconnectStalePeers();
        }
        refreshRoomUI();
        return;
      }

      // Reconexão completa (novo socket.id): reentra na sala e reconstrói malha P2P limpa
      setConnectionStatus('reconnecting', 'Restabelecendo...');
      const res = await emitJoinRoom(socket);
      if (!res.ok) {
        showRoomAlert(res.error || 'Falha ao reentrar na sala após reconexão.');
        setConnectionStatus('offline', 'Desconectado');
        return;
      }

      showRoomAlert('');
      state.selfId = res.selfId;
      state.webrtc.setSelfId(res.selfId);
      state.webrtc.setIceServers(res.iceServers);
      state.webrtc.resetPeers();

      syncUsersFromServer(res.users || []);
      setConnectionStatus('online', 'Online');

      // Se estava transmitindo em modo Mãos Livres, reenvia o estado
      if (state.isTransmitting) {
        socket.emit('speaking-state', { speaking: true });
      }

      // Cria offers para os colegas já presentes na sala
      for (const peer of res.existingPeers || []) {
        await state.webrtc.ensurePeerConnection(peer.id, true);
      }
      await state.webrtc.refreshAudioOutputRoute();
      refreshRoomUI();
    });

    socket.on('room-users', ({ users }) => {
      if (!state.inRoom || !Array.isArray(users)) return;
      syncUsersFromServer(users);
      refreshRoomUI();
    });

    socket.on('peer-joined', ({ peer }) => {
      if (!state.inRoom || !peer) return;
      state.audioCues.playPeerJoin();
      if (!state.users.has(peer.id)) {
        state.users.set(peer.id, {
          id: peer.id,
          name: peer.name,
          isSpeaking: Boolean(peer.isSpeaking),
          presence: peer.presence || 'active',
          connectionState: 'connecting'
        });
      }
      // O novo participante inicia a offer (evita duplicidade/glare)
      refreshRoomUI();
    });

    socket.on('peer-left', ({ peerId }) => {
      if (!state.inRoom || !peerId) return;
      state.webrtc.removePeer(peerId);
      state.users.delete(peerId);
      refreshRoomUI();
    });

    socket.on('peer-speaking', ({ peerId, name, speaking }) => {
      if (!state.inRoom || !peerId) return;
      const existing = state.users.get(peerId);
      if (existing) {
        existing.isSpeaking = Boolean(speaking);
      } else {
        state.users.set(peerId, {
          id: peerId,
          name: name || 'Operador',
          isSpeaking: Boolean(speaking),
          presence: 'active',
          connectionState: peerId === state.selfId ? 'connected' : 'connecting'
        });
      }
      refreshRoomUI();
    });

    socket.on('peer-presence', ({ peerId, presence }) => {
      if (!state.inRoom || !peerId) return;
      const existing = state.users.get(peerId);
      if (existing) {
        existing.presence = presence || 'active';
        renderCrewList();
      }
    });

    socket.on('webrtc-offer', async ({ fromId, sdp }) => {
      if (!state.inRoom || !state.webrtc) return;
      await state.webrtc.handleOffer(fromId, sdp);
    });

    socket.on('webrtc-answer', async ({ fromId, sdp }) => {
      if (!state.inRoom || !state.webrtc) return;
      await state.webrtc.handleAnswer(fromId, sdp);
    });

    socket.on('webrtc-ice-candidate', async ({ fromId, candidate }) => {
      if (!state.inRoom || !state.webrtc) return;
      await state.webrtc.handleIceCandidate(fromId, candidate);
    });
  }

  function syncUsersFromServer(serverUsers) {
    const nextMap = new Map();
    for (const user of serverUsers) {
      const prev = state.users.get(user.id);
      nextMap.set(user.id, {
        id: user.id,
        name: user.name,
        isSpeaking: Boolean(user.isSpeaking),
        presence: user.presence || (prev && prev.presence) || 'active',
        connectionState:
          user.id === state.selfId
            ? 'connected'
            : (prev && prev.connectionState) || 'connecting'
      });
    }
    state.users = nextMap;
  }

  async function handleJoinSubmit(e) {
    e.preventDefault();
    showJoinError('');

    const name = els.inputName.value.replace(/\s+/g, ' ').trim();
    const pin = els.inputPin.value.trim().toUpperCase().replace(/[^A-Z0-9_-]/g, '');
    const accessCode = els.inputAccessCode.value.trim();
    const rawServerInput = els.inputServerUrl.value.trim();
    const serverUrl = rawServerInput ? cleanUrl(rawServerInput) : resolveInitialServerUrl();

    if (name.length < 2) {
      showJoinError('Informe seu Nome ou Função (mínimo 2 caracteres).');
      els.inputName.focus();
      return;
    }

    if (pin.length < 3 || pin.length > 24) {
      showJoinError('O Código da Sala (PIN) deve ter entre 3 e 24 letras ou números.');
      els.inputPin.focus();
      return;
    }

    if (!isAllowedServerUrl(serverUrl)) {
      showJoinError('A URL do servidor precisa usar HTTPS (ou http://localhost em testes locais).');
      document.getElementById('advanced-options').open = true;
      els.inputServerUrl.focus();
      return;
    }

    els.inputPin.value = pin;
    setJoinLoading(true);

    // 1. Desbloqueia AudioContext dentro do gesto explícito do usuário
    await state.audioCues.unlock();

    // 2. Cria WebRTCMesh SEM capturar o microfone ainda (microfone sob demanda)
    //    Assim câmera e WhatsApp continuam funcionando normalmente enquanto só ouve.
    const defaultIce =
      (window.INTERCOM_CONFIG && window.INTERCOM_CONFIG.defaultIceServers) || [];

    const webrtc = new window.WebRTCMesh({
      iceServers: defaultIce,
      audioContainer: els.remoteAudioContainer,
      // Reaproveita o AudioContext desbloqueado no clique de "Entrar na Sala" (essencial no iOS)
      audioContext: state.audioCues.ctx,
      radioMode: state.radioMode,
      selectedDeviceId: state.micDeviceId,
      selectedOutputDeviceId: state.outputDeviceId || state.autoOutputDeviceId || '',
      disableSystemFilters: state.disableSystemFilters,
      inputGainDb: state.micGainDb,
      preferBuiltInMic: IS_IOS_DEVICE,
      antiFeedback: state.antiFeedback,
      getExternalRms: () => state.audioCues.getRmsLevel(),
      hasExternalRms: () => state.audioCues.hasRmsMeter(),
      onDirectPathChange: (isDirect, rawStream) => {
        if (isDirect && rawStream) {
          state.audioCues.attachLocalStream(rawStream);
        } else {
          state.audioCues.detachLocalStream();
        }
      },
      onSignal: (eventName, payload) => {
        if (state.socket && state.socket.connected) {
          state.socket.emit(eventName, payload);
        }
      },
      onPeerStateChange: (peerId, connState) => {
        const user = state.users.get(peerId);
        if (user) {
          user.connectionState = connState;
          renderCrewList();
        }
      },
      onAudioPlaybackBlocked: (blocked) => {
        els.audioUnlockBanner.hidden = !blocked;
      },
      onMicReleased: () => {
        state.audioCues.detachLocalStream();
      },
      onMicLost: () => {
        handleMicLost();
      },
      onInputInfo: (info) => {
        state.lastInputInfo = info;
        if (info && info.label) {
          state.selectedMicLabel = info.label;
        }
        updateMicChipUI();
        renderAudioDiag();
      },
      onSilenceDetected: (event) => {
        if (!state.inRoom || !event) return;
        if (event.action === 'switched-to-builtin') {
          if (event.label) {
            state.selectedMicLabel = event.label;
          }
          if (event.usesDirectRawTrack && event.rawStream) {
            state.audioCues.attachLocalStream(event.rawStream);
          } else {
            state.audioCues.detachLocalStream();
          }
          updateMicChipUI();
          renderAudioDiag();
          showRoomNotice(`Fone sem mic — usando ${event.label}`, 6000);
        } else if (event.action === 'retried-without-filters') {
          state.disableSystemFilters = true;
          localStorage.setItem(STORAGE_KEYS.disableSystemFilters, 'on');
          if (els.toggleSystemFilters) els.toggleSystemFilters.checked = true;
          if (event.usesDirectRawTrack && event.rawStream) {
            state.audioCues.attachLocalStream(event.rawStream);
          } else {
            state.audioCues.detachLocalStream();
          }
          updateMicChipUI();
          renderAudioDiag();
          showRoomNotice(
            `Detectado silêncio em "${event.label}". Filtros do sistema desligados automaticamente.`,
            5500
          );
        } else if (event.action === 'still-silent') {
          showRoomAlert(
            `Sem voz detectada em "${event.label}". Toque em "Áudio" para escolher outro microfone ou desative o Modo Rádio.`
          );
        }
      }
    });

    updateRadioModeUI(typeof window.createProcessedAudioStream === 'function');

    // 3. Conecta no servidor de sinalização
    let socket;
    try {
      socket = await connectSocket(serverUrl);
    } catch (err) {
      webrtc.destroy();
      setJoinLoading(false);
      showJoinError(err.message || 'Falha ao conectar no servidor de sinalização.');
      return;
    }

    state.name = name;
    state.pin = pin;
    state.accessCode = accessCode;
    state.serverUrl = serverUrl;
    state.socket = socket;
    state.webrtc = webrtc;

    // 4. Entra na sala via PIN
    const joinRes = await emitJoinRoom(socket);
    if (!joinRes.ok) {
      socket.disconnect();
      webrtc.destroy();
      state.socket = null;
      state.webrtc = null;
      setJoinLoading(false);
      if (joinRes.code === 'INVALID_ACCESS_PIN') {
        document.getElementById('advanced-options').open = true;
      }
      showJoinError(joinRes.error || 'Não foi possível entrar na sala.');
      return;
    }

    // Salva preferências para próximo evento
    localStorage.setItem(STORAGE_KEYS.name, name);
    localStorage.setItem(STORAGE_KEYS.pin, pin);
    if (rawServerInput) {
      localStorage.setItem(STORAGE_KEYS.serverUrl, serverUrl);
    }

    state.inRoom = true;
    state.isStandby = false;
    state.autoPausedByLeave = false;
    state.selfId = joinRes.selfId;
    state.isHoldingPtt = false;
    state.isMicLocked = false;
    state.isTransmitting = false;

    webrtc.setSelfId(joinRes.selfId);
    webrtc.setIceServers(joinRes.iceServers);
    attachSocketHandlers(socket);
    syncUsersFromServer(joinRes.users || []);

    els.roomPinDisplay.textContent = pin;
    els.audioUnlockBanner.hidden = true;
    if (els.standbyBanner) els.standbyBanner.hidden = true;
    if (els.standbyButtonLabel) els.standbyButtonLabel.textContent = 'Pausar';
    if (els.standbyButton) els.standbyButton.classList.remove('btn-ghost--accent');
    showRoomAlert('');
    setConnectionStatus('online', 'Online');
    updateTransmitUI();
    refreshRoomUI();
    switchScreen(true);
    setJoinLoading(false);

    // Ativa Screen Wake Lock, MediaSession e heartbeat real-time para manter a conexão estável
    state.wakeLock.enable();
    updateMediaSession(true);
    startRealtimeHeartbeat();

    // Toca bipe discreto confirmando entrada e cria offers para os colegas existentes
    state.audioCues.playPeerJoin();
    state.audioCues.scheduleSuspend(240);
    for (const peer of joinRes.existingPeers || []) {
      await webrtc.ensurePeerConnection(peer.id, true);
    }
  }

  async function leaveRoom() {
    if (!state.inRoom) return;

    // Fecha o microfone imediatamente
    state.isHoldingPtt = false;
    state.isMicLocked = false;
    state.isOpeningMic = false;
    state.isTransmitting = false;
    if (state.micPermissionHintTimer) {
      window.clearTimeout(state.micPermissionHintTimer);
      state.micPermissionHintTimer = null;
    }
    stopVuLoop();

    state.inRoom = false;
    state.isStandby = false;
    state.autoPausedByLeave = false;
    clearDisconnectAlertTimer();
    stopRealtimeHeartbeat();
    updateMediaSession(false);

    if (state.socket) {
      try {
        state.socket.emit('leave-room');
        state.socket.removeAllListeners();
        state.socket.disconnect();
      } catch (_err) {
        // Ignora
      }
      state.socket = null;
    }

    if (state.webrtc) {
      state.webrtc.destroy();
      state.webrtc = null;
    }

    // Fecha o AudioContext compartilhado (cadeia de voz + bipes) para liberar memória no celular.
    // Um novo contexto é criado no próximo clique em "Entrar na Sala".
    state.audioCues.destroy();
    state.users.clear();
    state.selfId = null;

    await state.wakeLock.disable();

    els.pttButton.disabled = false;
    els.lockMicButton.disabled = false;
    closeInviteDialog();
    closeAudioDialog();
    els.audioUnlockBanner.hidden = true;
    if (els.standbyBanner) els.standbyBanner.hidden = true;
    showRoomAlert('');
    updateTransmitUI();
    switchScreen(false);
  }

  // ==========================================================================
  // Configurações de Áudio (Seletor de Mic USB-C + Filtros do Sistema)
  // ==========================================================================

  function updateMicChipUI() {
    if (!els.activeMicChipText || !els.activeMicChip) return;
    const rawLabel = state.selectedMicLabel || 'Automático';
    const shortLabel = rawLabel.length > 26 ? `${rawLabel.slice(0, 24)}…` : rawLabel;
    const suffix = state.disableSystemFilters ? ' · Sem filtros' : '';
    els.activeMicChipText.textContent = `Mic: ${shortLabel}${suffix}`;
    els.activeMicChip.classList.toggle('is-external', Boolean(state.micDeviceId || state.disableSystemFilters));
  }

  /**
   * No PC/notebook (onde o navegador suporta setSinkId), escolhe automaticamente
   * um fone/headset/Bluetooth conectado em vez do alto-falante interno.
   */
  function resolveAutoOutputDevice(outputs) {
    if (!Array.isArray(outputs) || outputs.length === 0) return null;
    const physical = outputs.filter(
      (d) => d && d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications'
    );
    if (physical.length === 0) return null;

    const scoreOutput = (dev) => {
      const label = dev.label || '';
      let score = 0;
      if (/headset|headphone|fone|earphone|airpods|bluetooth|usb|earbuds|hands[- ]?free|p2|p3|jbl|sony|bose|hyperx|logitech|razer|corsair/i.test(label)) {
        score += 100;
      }
      if (/speaker|alto[- ]?falante|built[- ]?in|interno|hdmi|display|monitor|tv/i.test(label)) {
        score -= 40;
      }
      return score;
    };

    const sorted = [...physical].sort((a, b) => scoreOutput(b) - scoreOutput(a));
    return scoreOutput(sorted[0]) > 0 ? sorted[0] : null;
  }

  function renderAudioDiag() {
    if (!els.audioDiagStatus) return;
    const info = state.lastInputInfo;
    if (!info) {
      els.audioDiagStatus.textContent =
        'Segure falar para ver o diagnóstico do microfone.';
      return;
    }
    const sr = info.sampleRate ? `${Math.round(info.sampleRate / 1000)} kHz` : 'padrão';
    const pathText = info.directPath
      ? 'Direto (sem Web Audio)'
      : (info.inputGainDb > 0 && !state.radioMode ? 'Direto + Ganho' : 'Modo Rádio (EQ + comp.)');
    const gainText = info.inputGainDb > 0 ? ` · +${info.inputGainDb} dB` : '';
    const filterText = info.systemFilters ? 'Ligados' : 'Desligados';
    els.audioDiagStatus.textContent =
      `Último uso: ${info.label} · ${sr}${gainText} · Envio: ${pathText} · Filtros: ${filterText}`;
  }

  async function refreshMicList({ requestPermissionIfHidden = false } = {}) {
    if (!navigator.mediaDevices || !navigator.mediaDevices.enumerateDevices || !els.selectMic) {
      return;
    }

    let devices = [];
    try {
      devices = await navigator.mediaDevices.enumerateDevices();
    } catch (_err) {
      return;
    }

    let inputs = devices.filter((d) => d.kind === 'audioinput');
    const labelsHidden = inputs.length > 0 && inputs.every((d) => !d.label);

    if (requestPermissionIfHidden && labelsHidden && navigator.mediaDevices.getUserMedia) {
      try {
        const tempStream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
        tempStream.getTracks().forEach((t) => t.stop());
        devices = await navigator.mediaDevices.enumerateDevices();
        inputs = devices.filter((d) => d.kind === 'audioinput');
      } catch (_err) {
        // Segue sem revelar nomes se a permissão for negada
      }
    }

    els.selectMic.textContent = '';

    const defaultOpt = document.createElement('option');
    defaultOpt.value = '';
    defaultOpt.textContent = 'Automático (fone → aparelho)';
    els.selectMic.appendChild(defaultOpt);

    let matchedLabel =
      (state.webrtc && state.webrtc.autoFallbackLabel) ||
      (state.lastInputInfo && state.lastInputInfo.label) ||
      'Automático';
    let foundSelected = !state.micDeviceId;
    inputs.forEach((dev, index) => {
      if (!dev.deviceId) return;
      const opt = document.createElement('option');
      opt.value = dev.deviceId;
      let label = dev.label || `Microfone ${index + 1}`;
      if (dev.deviceId === 'default' && !/padrão|default/i.test(label)) {
        label = `Padrão do sistema — ${label}`;
      } else if (dev.deviceId === 'communications' && !/comunicaç|communication/i.test(label)) {
        label = `Comunicações — ${label}`;
      }
      opt.textContent = label;
      if (dev.deviceId === state.micDeviceId) {
        opt.selected = true;
        matchedLabel = opt.textContent;
        foundSelected = true;
      }
      els.selectMic.appendChild(opt);
    });

    if (!foundSelected) {
      state.micDeviceId = '';
      localStorage.removeItem(STORAGE_KEYS.micDeviceId);
    }
    if (!state.micDeviceId) {
      els.selectMic.value = '';
    }
    if (els.micCountLabel) {
      const physical = inputs.filter(
        (d) => d.deviceId && d.deviceId !== 'default' && d.deviceId !== 'communications'
      ).length;
      const count = physical > 0 ? physical : inputs.filter((d) => d.deviceId).length;
      els.micCountLabel.textContent = count > 0
        ? `(${count} ${count === 1 ? 'encontrado' : 'encontrados'})`
        : '';
    }
    state.selectedMicLabel = matchedLabel;
    updateMicChipUI();

    // Saída de áudio (apenas navegadores com setSinkId, ex.: Chrome/Edge no PC)
    const canSelectOutput =
      typeof HTMLMediaElement !== 'undefined' &&
      typeof HTMLMediaElement.prototype.setSinkId === 'function';
    const outputs = devices.filter((d) => d.kind === 'audiooutput' && d.deviceId);
    if (els.outputDeviceField && els.selectOutput && canSelectOutput && outputs.length > 0) {
      els.outputDeviceField.hidden = false;
      els.selectOutput.textContent = '';

      const defOut = document.createElement('option');
      defOut.value = '';
      defOut.textContent = 'Automático (prefere fone)';
      els.selectOutput.appendChild(defOut);

      let foundOut = !state.outputDeviceId;
      outputs.forEach((dev, idx) => {
        const opt = document.createElement('option');
        opt.value = dev.deviceId;
        opt.textContent = dev.label || `Saída de áudio ${idx + 1}`;
        if (dev.deviceId === state.outputDeviceId) {
          opt.selected = true;
          foundOut = true;
        }
        els.selectOutput.appendChild(opt);
      });
      if (!foundOut) {
        state.outputDeviceId = '';
        localStorage.removeItem(STORAGE_KEYS.outputDeviceId);
      }
      if (!state.outputDeviceId) {
        els.selectOutput.value = '';
        const bestOut = resolveAutoOutputDevice(outputs);
        const nextAutoOutId = bestOut ? bestOut.deviceId : '';
        const nextAutoOutLabel = bestOut ? bestOut.label : '';
        const autoOutChanged = nextAutoOutId !== state.autoOutputDeviceId;
        state.autoOutputDeviceId = nextAutoOutId;
        state.autoOutputLabel = nextAutoOutLabel;
        if (state.inRoom && state.webrtc && autoOutChanged) {
          state.webrtc.setOutputDeviceId(nextAutoOutId);
          if (bestOut && bestOut.label) {
            showRoomNotice(`Saída automática: ${bestOut.label}`, 4000);
          }
        }
      }
    } else if (els.outputDeviceField) {
      els.outputDeviceField.hidden = true;
    }
  }

  // ==========================================================================
  // Teste Ao Vivo de Microfone (AudioContext isolado, sem conflito WebKit)
  // ==========================================================================

  function setMicTestMeter(level) {
    if (!els.testMicMeterFill) return;
    const clamped = Math.max(0, Math.min(1, level));
    els.testMicMeterFill.style.transform = `scaleX(${clamped.toFixed(3)})`;
    const bar = els.testMicMeterFill.parentElement;
    if (bar) {
      bar.setAttribute('aria-valuenow', String(Math.round(clamped * 100)));
    }
  }

  function stopMicTest() {
    if (!state.micTest) return;
    const active = state.micTest;
    state.micTest = null;

    if (active.rafId) {
      window.cancelAnimationFrame(active.rafId);
    }
    try {
      active.source.disconnect();
    } catch (_err) {
      // Ignora
    }
    if (active.gainNode) {
      try {
        active.gainNode.disconnect();
      } catch (_err) {
        // Ignora
      }
    }
    if (active.monitorGain) {
      try {
        active.monitorGain.disconnect();
      } catch (_err) {
        // Ignora
      }
    }
    active.stream.getTracks().forEach((t) => {
      try {
        t.stop();
      } catch (_err) {
        // Ignora
      }
    });
    if (active.ctx && active.ctx.state !== 'closed') {
      active.ctx.close().catch(() => {});
    }

    setMicTestMeter(0);
    if (els.testMicButton) {
      els.testMicButton.textContent = 'Testar microfone';
      els.testMicButton.classList.remove('is-testing');
    }
  }

  async function startMicTest() {
    stopMicTest();
    if (!els.testMicButton || !els.testMicStatus) return;

    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
      els.testMicStatus.textContent = 'Microfone indisponível neste navegador (verifique HTTPS).';
      return;
    }

    const AudioCtx = window.AudioContext || window.webkitAudioContext;
    if (!AudioCtx) {
      els.testMicStatus.textContent = 'Web Audio não suportado para teste visual.';
      return;
    }

    els.testMicButton.textContent = 'Abrindo...';
    els.testMicStatus.textContent = 'Abrindo microfone selecionado...';

    const useFilters = !state.disableSystemFilters;
    const audioConstraints = {
      echoCancellation: useFilters,
      noiseSuppression: useFilters,
      autoGainControl: useFilters
    };
    if (state.micDeviceId) {
      audioConstraints.deviceId = { exact: state.micDeviceId };
    }

    let stream;
    try {
      stream = await navigator.mediaDevices.getUserMedia({ audio: audioConstraints, video: false });
    } catch (err) {
      els.testMicButton.textContent = 'Testar microfone';
      els.testMicStatus.textContent =
        err && err.name === 'NotAllowedError'
          ? 'Permissão de microfone negada. Libere no ícone de cadeado do navegador.'
          : 'Não foi possível abrir esse microfone. Escolha outro na lista acima.';
      return;
    }

    // Se o diálogo foi fechado durante o await, encerra na hora
    if (!els.audioDialog || !els.audioDialog.open) {
      stream.getTracks().forEach((t) => t.stop());
      els.testMicButton.textContent = 'Testar microfone';
      return;
    }

    const track = stream.getAudioTracks()[0];
    const trackLabel = (track && track.label) || state.selectedMicLabel || 'Microfone atual';
    const ctx = new AudioCtx({ latencyHint: 'interactive' });
    if (ctx.state === 'suspended') {
      await ctx.resume().catch(() => {});
    }

    const source = ctx.createMediaStreamSource(stream);
    const gainNode = ctx.createGain();
    gainNode.gain.value = Math.pow(10, state.micGainDb / 20);
    source.connect(gainNode);

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 256;
    gainNode.connect(analyser);

    const monitorGain = ctx.createGain();
    monitorGain.gain.value = els.testMicMonitor && els.testMicMonitor.checked ? 0.7 : 0;
    gainNode.connect(monitorGain);
    monitorGain.connect(ctx.destination);

    const data = new Uint8Array(analyser.fftSize);
    const startedAt = Date.now();
    let peak = 0;

    const testSession = { ctx, stream, source, gainNode, monitorGain, analyser, rafId: null };
    state.micTest = testSession;

    els.testMicButton.textContent = 'Parar teste';
    els.testMicButton.classList.add('is-testing');
    els.testMicStatus.textContent = `Testando: ${trackLabel} — fale ou dê batidinhas no mic do headset.`;

    const tick = () => {
      if (state.micTest !== testSession) return;
      analyser.getByteTimeDomainData(data);
      let sumSq = 0;
      for (let i = 0; i < data.length; i += 1) {
        const v = (data[i] - 128) / 128;
        sumSq += v * v;
      }
      const rms = Math.sqrt(sumSq / data.length);
      if (rms > peak) peak = rms;
      const barLevel = Math.min(1, rms * 5.2);
      setMicTestMeter(barLevel);

      if (peak > 0.015) {
        els.testMicStatus.textContent = `Sinal detectado em: ${trackLabel}`;
      } else if (Date.now() - startedAt > 2000 && peak < 0.005) {
        els.testMicStatus.textContent =
          `Sem sinal em "${trackLabel}". Ative "Sem filtros do sistema", aumente o Ganho ou teste outra entrada.`;
      }
      testSession.rafId = window.requestAnimationFrame(tick);
    };
    testSession.rafId = window.requestAnimationFrame(tick);

    // Atualiza nomes reais depois que a permissão acabou de ser dada
    refreshMicList({ requestPermissionIfHidden: false });
  }

  function openAudioDialog() {
    if (!els.audioDialog) return;
    if (els.toggleAntiFeedback) {
      els.toggleAntiFeedback.checked = state.antiFeedback;
    }
    if (els.toggleAutoPauseLeave) {
      els.toggleAutoPauseLeave.checked = state.autoPauseOnLeave;
    }
    if (els.toggleSystemFilters) {
      els.toggleSystemFilters.checked = state.disableSystemFilters;
    }
    if (els.selectMicGain) {
      els.selectMicGain.value = String(state.micGainDb);
    }
    renderAudioDiag();
    // Auto-revela nomes reais dos microfones no PC (Windows) e saídas de áudio
    refreshMicList({ requestPermissionIfHidden: true });
    if (!els.audioDialog.open) {
      els.audioDialog.showModal();
    }
  }

  function closeAudioDialog() {
    stopMicTest();
    if (els.audioDialog && els.audioDialog.open) {
      els.audioDialog.close();
    }
  }

  // ==========================================================================
  // Vínculo de Eventos
  // ==========================================================================

  /**
   * Coloca o intercomunicador em Pausa (encerra conexões WebRTC e AudioContext
   * temporariamente) para liberar o AVAudioSession no iPhone/Android — permitindo
   * filmar vídeo na câmera e gravar áudio no WhatsApp, voltando com 1 toque.
   */
  async function enterStandby({ auto = false } = {}) {
    if (!state.inRoom || state.isStandby) return;
    state.isStandby = true;
    state.autoPausedByLeave = Boolean(auto);
    state.isHoldingPtt = false;
    state.isMicLocked = false;
    state.isOpeningMic = false;
    state.isTransmitting = false;
    clearDisconnectAlertTimer();
    stopRealtimeHeartbeat();
    stopVuLoop();
    updateMediaSession(false);

    if (state.webrtc) {
      state.webrtc.destroy();
    }
    state.audioCues.destroy();

    if (state.socket) {
      try {
        if (state.socket.connected) state.socket.emit('leave-room');
        state.socket.disconnect();
      } catch (_err) {
        // Ignora
      }
    }

    els.pttButton.disabled = true;
    els.lockMicButton.disabled = true;
    if (els.standbyBanner) els.standbyBanner.hidden = false;
    if (els.standbyButtonLabel) els.standbyButtonLabel.textContent = 'Retomar';
    if (els.standbyButton) els.standbyButton.classList.add('btn-ghost--accent');
    setConnectionStatus('offline', 'Em pausa');
    showRoomAlert('');
    updateTransmitUI();
  }

  async function resumeFromStandby() {
    if (!state.inRoom || !state.isStandby || !state.webrtc || !state.socket) return;

    setConnectionStatus('connecting', 'Retomando...');
    await state.audioCues.unlock();
    state.webrtc.setAudioContext(state.audioCues.ctx);
    state.audioCues.scheduleSuspend(240);

    state.isStandby = false;
    state.autoPausedByLeave = false;
    state.wakeLock.enable();
    updateMediaSession(true);
    startRealtimeHeartbeat();
    els.pttButton.disabled = false;
    els.lockMicButton.disabled = false;
    if (els.standbyBanner) els.standbyBanner.hidden = true;
    if (els.standbyButtonLabel) els.standbyButtonLabel.textContent = 'Pausar';
    if (els.standbyButton) els.standbyButton.classList.remove('btn-ghost--accent');

    if (!state.socket.connected) {
      state.socket.connect();
      return;
    }

    // Se o socket já estava conectado, reentra na sala explicitamente para reconstruir os peers
    const res = await emitJoinRoom(state.socket);
    if (!res.ok) {
      showRoomAlert(res.error || 'Falha ao retomar a sala.');
      setConnectionStatus('offline', 'Desconectado');
      return;
    }
    state.selfId = res.selfId;
    state.webrtc.setSelfId(res.selfId);
    state.webrtc.setIceServers(res.iceServers);
    state.webrtc.resetPeers();
    syncUsersFromServer(res.users || []);
    setConnectionStatus('online', 'Online');
    for (const peer of res.existingPeers || []) {
      await state.webrtc.ensurePeerConnection(peer.id, true);
    }
    await state.webrtc.refreshAudioOutputRoute();
    refreshRoomUI();
  }

  els.joinForm.addEventListener('submit', handleJoinSubmit);
  els.leaveButton.addEventListener('click', leaveRoom);
  els.inviteButton.addEventListener('click', openInviteDialog);
  if (els.standbyButton) {
    els.standbyButton.addEventListener('click', () => {
      if (state.isStandby) {
        resumeFromStandby();
      } else {
        enterStandby();
      }
    });
  }
  if (els.standbyBanner) {
    els.standbyBanner.addEventListener('click', resumeFromStandby);
  }
  if (els.audioSettingsButton) {
    els.audioSettingsButton.addEventListener('click', openAudioDialog);
  }
  if (els.activeMicChip) {
    els.activeMicChip.addEventListener('click', openAudioDialog);
  }
  if (els.audioCloseButton) {
    els.audioCloseButton.addEventListener('click', closeAudioDialog);
  }
  if (els.audioDialog) {
    els.audioDialog.addEventListener('click', (e) => {
      if (e.target === els.audioDialog) {
        closeAudioDialog();
      }
    });
    // Garante parar o teste ao fechar também via tecla Esc
    els.audioDialog.addEventListener('close', () => {
      stopMicTest();
    });
  }
  if (els.testMicButton) {
    els.testMicButton.addEventListener('click', () => {
      if (state.micTest) {
        stopMicTest();
        if (els.testMicStatus) {
          els.testMicStatus.textContent = 'Teste parado. Toque em Testar para conferir novamente.';
        }
      } else {
        startMicTest();
      }
    });
  }
  if (els.testMicMonitor) {
    els.testMicMonitor.addEventListener('change', () => {
      if (state.micTest && state.micTest.monitorGain) {
        state.micTest.monitorGain.gain.value = els.testMicMonitor.checked ? 0.7 : 0;
      }
    });
  }
  if (els.refreshMicsButton) {
    els.refreshMicsButton.addEventListener('click', () => {
      refreshMicList({ requestPermissionIfHidden: true });
    });
  }
  if (els.selectMic) {
    els.selectMic.addEventListener('change', async () => {
      state.micDeviceId = els.selectMic.value || '';
      const selectedOpt = els.selectMic.options[els.selectMic.selectedIndex];
      state.selectedMicLabel = (selectedOpt && selectedOpt.textContent) || 'Padrão do aparelho';
      if (state.micDeviceId) {
        localStorage.setItem(STORAGE_KEYS.micDeviceId, state.micDeviceId);
      } else {
        localStorage.removeItem(STORAGE_KEYS.micDeviceId);
      }
      if (state.webrtc) {
        if (state.isTransmitting) {
          const res = await state.webrtc.switchInputDevice(state.micDeviceId);
          if (res && res.active) {
            if (res.usesDirectRawTrack && res.rawStream) {
              state.audioCues.attachLocalStream(res.rawStream);
            } else {
              state.audioCues.detachLocalStream();
            }
          }
        } else {
          state.webrtc.setDeviceId(state.micDeviceId);
        }
      }
      if (state.micTest) {
        startMicTest();
      }
      updateMicChipUI();
    });
  }
  if (els.selectOutput) {
    els.selectOutput.addEventListener('change', () => {
      state.outputDeviceId = els.selectOutput.value || '';
      if (state.outputDeviceId) {
        localStorage.setItem(STORAGE_KEYS.outputDeviceId, state.outputDeviceId);
      } else {
        localStorage.removeItem(STORAGE_KEYS.outputDeviceId);
      }
      if (state.webrtc) {
        state.webrtc.setOutputDeviceId(state.outputDeviceId || state.autoOutputDeviceId || '');
      }
    });
  }
  if (els.selectMicGain) {
    els.selectMicGain.value = String(state.micGainDb);
    els.selectMicGain.addEventListener('change', () => {
      state.micGainDb = Math.max(0, Math.min(18, Number(els.selectMicGain.value) || 0));
      localStorage.setItem(STORAGE_KEYS.micGainDb, String(state.micGainDb));
      if (state.webrtc) {
        state.webrtc.setInputGainDb(state.micGainDb);
      }
      if (state.micTest && state.micTest.gainNode) {
        state.micTest.gainNode.gain.value = Math.pow(10, state.micGainDb / 20);
      }
      renderAudioDiag();
    });
  }
  if (els.rerouteAudioButton) {
    els.rerouteAudioButton.addEventListener('click', async () => {
      await state.audioCues.unlock();
      if (state.webrtc) {
        await state.webrtc.refreshAudioOutputRoute();
      }
      const labelSpan = els.rerouteAudioButton.querySelector('span');
      if (labelSpan) {
        labelSpan.textContent = 'Saída atualizada!';
        window.setTimeout(() => {
          labelSpan.textContent = 'Atualizar saída para fone conectado';
        }, 2000);
      }
    });
  }
  if (els.toggleAntiFeedback) {
    els.toggleAntiFeedback.checked = state.antiFeedback;
    els.toggleAntiFeedback.addEventListener('change', () => {
      state.antiFeedback = Boolean(els.toggleAntiFeedback.checked);
      localStorage.setItem(STORAGE_KEYS.antiFeedback, state.antiFeedback ? 'on' : 'off');
      if (state.webrtc) {
        state.webrtc.setAntiFeedback(state.antiFeedback);
      }
    });
  }
  if (els.toggleAutoPauseLeave) {
    els.toggleAutoPauseLeave.checked = state.autoPauseOnLeave;
    els.toggleAutoPauseLeave.addEventListener('change', () => {
      state.autoPauseOnLeave = Boolean(els.toggleAutoPauseLeave.checked);
      localStorage.setItem(STORAGE_KEYS.autoPauseOnLeave, state.autoPauseOnLeave ? 'on' : 'off');
    });
  }
  if (els.toggleSystemFilters) {
    els.toggleSystemFilters.checked = state.disableSystemFilters;
    els.toggleSystemFilters.addEventListener('change', () => {
      state.disableSystemFilters = Boolean(els.toggleSystemFilters.checked);
      localStorage.setItem(STORAGE_KEYS.disableSystemFilters, state.disableSystemFilters ? 'on' : 'off');
      if (state.webrtc) {
        state.webrtc.setDisableSystemFilters(state.disableSystemFilters);
      }
      if (state.micTest) {
        startMicTest();
      }
      updateMicChipUI();
      renderAudioDiag();
    });
  }

  if (navigator.mediaDevices && typeof navigator.mediaDevices.addEventListener === 'function') {
    navigator.mediaDevices.addEventListener('devicechange', () => {
      if (state.deviceChangeTimer) {
        window.clearTimeout(state.deviceChangeTimer);
      }
      state.deviceChangeTimer = window.setTimeout(async () => {
        state.deviceChangeTimer = null;
        if (state.inRoom && state.webrtc) {
          // Novo fone/mic conectado ou desconectado: limpa fallback da sessão para reavaliar em tempo real
          state.webrtc.resetAutoFallback();
        }
        await refreshMicList({ requestPermissionIfHidden: false });
        if (state.inRoom && state.webrtc) {
          await state.webrtc.refreshAudioOutputRoute();
          // Se estiver transmitindo no modo Automático (e ainda segurando PTT / Mãos livres),
          // troca em tempo real para o novo dispositivo sem nunca reabrir mic solto
          if (
            state.isTransmitting &&
            !state.isOpeningMic &&
            !state.micDeviceId &&
            (state.isHoldingPtt || state.isMicLocked)
          ) {
            await state.audioCues.unlock();
            const res = await state.webrtc.switchInputDevice('');
            if (res && res.active) {
              if (res.usesDirectRawTrack && res.rawStream) {
                state.audioCues.attachLocalStream(res.rawStream);
              } else {
                state.audioCues.detachLocalStream();
              }
            }
          }
        }
      }, 180);
    });
  }
  if (els.crewInviteButton) {
    els.crewInviteButton.addEventListener('click', openInviteDialog);
  }
  els.inviteCloseButton.addEventListener('click', closeInviteDialog);
  els.inviteWhatsappButton.addEventListener('click', shareOnWhatsapp);
  els.inviteCopyButton.addEventListener('click', copyInviteLink);
  els.inviteShareButton.addEventListener('click', shareNative);

  // Fecha o diálogo ao tocar fora dele (backdrop)
  els.inviteDialog.addEventListener('click', (e) => {
    if (e.target === els.inviteDialog) {
      closeInviteDialog();
    }
  });

  els.inputName.addEventListener('input', () => {
    syncPresetChips(els.inputName.value);
  });

  els.presetChips.forEach((chip) => {
    chip.addEventListener('click', () => {
      const role = chip.dataset.role || '';
      if (role === '__other__') {
        const standardRoles = Array.from(els.presetChips)
          .map((c) => (c.dataset.role || '').toLowerCase())
          .filter((r) => r && r !== '__other__');
        if (standardRoles.includes(els.inputName.value.trim().toLowerCase())) {
          els.inputName.value = '';
        }
        els.inputName.placeholder = 'Digite seu nome ou função...';
        els.presetChips.forEach((c) => c.classList.toggle('is-selected', c === chip));
        els.inputName.focus();
        return;
      }
      els.inputName.placeholder = 'Ex.: Diretor, Mesa de Som';
      els.inputName.value = role;
      syncPresetChips(role);
      if (!els.inputPin.value.trim()) {
        els.inputPin.focus();
      }
    });
  });

  // Reconexão imediata em tempo real quando o celular troca entre Wi-Fi e 4G/5G
  window.addEventListener('online', () => {
    if (!state.inRoom || state.isStandby) return;
    if (state.socket && !state.socket.connected) {
      setConnectionStatus('reconnecting', 'Reconectando...');
      state.socket.connect();
    } else if (state.webrtc) {
      state.webrtc.reconnectStalePeers();
    }
  });

  els.audioUnlockBanner.addEventListener('click', async () => {
    await state.audioCues.unlock();
    if (state.webrtc) {
      await state.webrtc.retryAllAudioPlayback();
    }
  });

  window.addEventListener('beforeunload', () => {
    if (state.socket && state.inRoom) {
      try {
        state.socket.emit('leave-room');
      } catch (_err) {
        // Ignora
      }
    }
  });

  // Boot
  loadSavedPreferences();
  bindPttControls();
  updateRadioModeUI(typeof window.createProcessedAudioStream === 'function');
  updateMicChipUI();
  refreshMicList({ requestPermissionIfHidden: false });
  registerServiceWorker();
})();
