const mimeTypes = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  gif: 'image/gif',
};

export function imageType(path) {
  return mimeTypes[/\.([a-z]+)$/i.exec(path || '')?.[1]?.toLowerCase()] || null;
}

export function attachmentImages(text) {
  const section = String(text || '')
    .split('\n\nAttachments:\n')
    .at(1);
  if (!section) return [];
  return section
    .split('\n')
    .map((line) => line.slice(line.indexOf(': ') + 2))
    .filter((path) => /[\\/]\.agent-web-attachments[\\/]/.test(path) && imageType(path));
}
