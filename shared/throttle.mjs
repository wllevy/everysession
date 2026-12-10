export function createChanges(send, delay = 400) {
  const slots = new Map();
  const change = (backend, extra = {}) => {
    const key = JSON.stringify([backend, extra.session]);
    const value = { type: 'change', backend, ...extra };
    const prior = slots.get(key);
    if (prior) {
      prior.pending = value;
      return;
    }
    send(value);
    const slot = {};
    slots.set(key, slot);
    slot.timer = setTimeout(() => {
      slots.delete(key);
      if (slot.pending) send(slot.pending);
    }, delay);
    slot.timer.unref?.();
  };
  change.close = () => {
    for (const s of slots.values()) clearTimeout(s.timer);
    slots.clear();
  };
  return change;
}
