function isEditableTarget(target) {
  if (!target || !(target instanceof Element)) return false;
  if (target.dataset?.wedgeCapture !== undefined) return false;
  if (target.isContentEditable) return true;
  const tag = target.tagName;
  return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT';
}

export class WedgeListener {
  constructor() {
    this.handler = null;
    this.buffer = '';
    this.lastKeyAt = 0;
    this.bound = this.onKeyDown.bind(this);
    this.enabled = false;
  }

  enable(handler) {
    this.handler = handler;
    if (this.enabled) return;
    window.addEventListener('keydown', this.bound, true);
    this.enabled = true;
  }

  disable() {
    if (!this.enabled) return;
    window.removeEventListener('keydown', this.bound, true);
    this.enabled = false;
    this.buffer = '';
  }

  onKeyDown(event) {
    if (!this.enabled || isEditableTarget(event.target)) return;
    const now = Date.now();
    if (now - this.lastKeyAt > 450) this.buffer = '';
    this.lastKeyAt = now;

    if (event.key === 'Escape') {
      this.buffer = '';
      return;
    }
    if (event.key === 'Enter') {
      const value = this.buffer.trim();
      this.buffer = '';
      if (value.length >= 3) {
        event.preventDefault();
        this.handler?.(value);
      }
      return;
    }
    if (event.key.length === 1) {
      this.buffer += event.key;
      if (this.buffer.length > 256) this.buffer = this.buffer.slice(-256);
      if (this.buffer.length >= 2) event.preventDefault();
    }
  }
}
