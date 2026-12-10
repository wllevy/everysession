// One leading read, then one trailing read per interval, including the final event.
export function trailingThrottle(callback, interval = 1500) {
  let last = -Infinity,
    timer,
    pending,
    running = false,
    active = true;
  function plan() {
    if (!active || running || timer || !pending) return;
    timer = setTimeout(
      async () => {
        timer = null;
        if (!active || !pending) return;
        const value = pending.value;
        pending = null;
        running = true;
        last = Date.now();
        try {
          await callback(value);
        } finally {
          running = false;
          plan();
        }
      },
      Math.max(0, interval - (Date.now() - last)),
    );
  }
  const schedule = (value) => {
    pending = { value };
    plan();
  };
  schedule.cancel = () => {
    active = false;
    clearTimeout(timer);
    timer = null;
    pending = null;
  };
  return schedule;
}
