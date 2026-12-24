/**
 * Gerenciador de Screen Wake Lock API com fallback seguro.
 * Mantém a tela do celular acesa nos bastidores enquanto o operador está na sala.
 */
class WakeLockManager {
  constructor(onStatusChange) {
    this.onStatusChange = typeof onStatusChange === 'function' ? onStatusChange : () => {};
    this.sentinel = null;
    this.shouldHold = false;
    this.supported = typeof navigator !== 'undefined' && 'wakeLock' in navigator;

    this._handleVisibilityChange = this._handleVisibilityChange.bind(this);
    document.addEventListener('visibilitychange', this._handleVisibilityChange);
  }

  async enable() {
    this.shouldHold = true;
    if (!this.supported) {
      this.onStatusChange({ active: false, supported: false });
      return false;
    }
    return this._request();
  }

  async disable() {
    this.shouldHold = false;
    if (this.sentinel) {
      try {
        await this.sentinel.release();
      } catch (_err) {
        // Ignora erro caso já tenha sido liberado pelo sistema
      }
      this.sentinel = null;
    }
    this.onStatusChange({ active: false, supported: this.supported });
  }

  async _request() {
    if (!this.supported || !this.shouldHold || document.visibilityState !== 'visible') {
      return false;
    }
    if (this.sentinel) {
      this.onStatusChange({ active: true, supported: true });
      return true;
    }

    try {
      const sentinel = await navigator.wakeLock.request('screen');
      this.sentinel = sentinel;
      this.onStatusChange({ active: true, supported: true });

      sentinel.addEventListener('release', () => {
        if (this.sentinel === sentinel) {
          this.sentinel = null;
          this.onStatusChange({ active: false, supported: true });
        }
      });

      return true;
    } catch (_err) {
      this.onStatusChange({ active: false, supported: true });
      return false;
    }
  }

  _handleVisibilityChange() {
    if (document.visibilityState === 'visible' && this.shouldHold) {
      this._request();
    }
  }

  destroy() {
    document.removeEventListener('visibilitychange', this._handleVisibilityChange);
    this.disable();
  }
}

window.WakeLockManager = WakeLockManager;
