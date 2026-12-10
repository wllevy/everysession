import { t } from './i18n/index.js';
// Where a quota window stands against its clock. All positions are percentages
// along the bar, which runs from empty (left) to full (right) for both measures:
// remaining quota and remaining time.

const DAY = 1440;

// One notch per day boundary, for windows a whole number of days long.
export function quotaTicks(minutes) {
  const days = minutes / DAY;
  if (!Number.isInteger(days) || days < 2 || days > 14) return [];
  return Array.from({ length: days - 1 }, (_, i) => ((i + 1) / days) * 100);
}

// remaining: quota left (0–100); time: share of the window still to run;
// difference: remaining − time in percentage points (positive = room to spare).
export function quotaPace({ remainingPercent, minutes, resetsAt }, now = Date.now()) {
  const remaining = Math.max(0, Math.min(100, remainingPercent));
  const left = Number.isFinite(resetsAt) && minutes > 0 ? resetsAt - now : null;
  const time = left > 0 ? Math.min(100, (left / (minutes * 60_000)) * 100) : null;
  return {
    remaining,
    time,
    left: left > 0 ? left : null,
    difference: time === null ? null : remaining - time,
    ticks: quotaTicks(minutes),
  };
}

// Remaining time as the two largest units.
export function timeLeft(ms) {
  const minutes = Math.max(1, Math.round(ms / 60_000));
  const days = Math.floor(minutes / DAY),
    hours = Math.floor((minutes % DAY) / 60),
    rest = minutes % 60;
  if (days) return days + t('d') + (hours ? ' ' + hours + t('hr') : '');
  if (hours) return hours + t('hr') + (rest ? ' ' + rest + t('min') : '');
  return rest + t('min');
}

// Within half a point the two measures read as level. The short form sits under
// the bar beside other percentages; the long one names the unit exactly.
export function paceLabel(difference, long = false) {
  const points = Math.round(Math.abs(difference));
  if (points === 0) return t('onPace');
  return (
    (difference > 0 ? t('aheadBy') : t('behindBy')) + points + (long ? t('percentagePoints') : '%')
  );
}
