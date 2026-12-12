// Some IMEs report keyCode 229 even when isComposing has already flipped
// to false on the Enter that confirms a candidate.
export function handleComposerKey(event, send) {
  if (
    event.key !== 'Enter' ||
    event.defaultPrevented ||
    event.shiftKey ||
    event.altKey ||
    event.isComposing ||
    event.keyCode === 229
  )
    return;
  event.preventDefault();
  if (!event.repeat) void send();
}
