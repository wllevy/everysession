import messages from '../public/js/i18n/errors.en.js';

export function appError(code, params = {}) {
  const message = messages[code].replace(/\{(\w+)\}/g, (_, key) => {
    const value = params[key];
    return value?.error ?? value ?? '';
  });
  return Object.assign(Error(message), { code, params });
}

// Keep the English message for CLI clients and older connectors.
export function errorPayload(value) {
  const error = typeof value === 'string' ? value : value?.error || value?.message;
  const code = value?.code;
  return {
    error,
    ...(Object.hasOwn(messages, code) && { code, params: value.params || {} }),
  };
}

export function wireError(value) {
  const { error, code, params } = errorPayload(value);
  return Object.assign(Error(error), code ? { code, params } : {});
}
