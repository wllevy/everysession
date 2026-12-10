import en from './en.js';
import zh from './zh-CN.js';
import errorsEn from './errors.en.js';
import errorsZh from './errors.zh-CN.js';

const storageKey = 'everysession.language';
const browsers = typeof document === 'undefined' ? [] : navigator.languages || [navigator.language];
export function browserLocale(languages) {
  for (const lang of languages) {
    const base = lang?.toLowerCase().split('-')[0];
    if (base === 'zh') return 'zh-CN';
    if (base === 'en') return 'en';
  }
  return 'en';
}
function initialLocale() {
  if (typeof document !== 'undefined') {
    try {
      const saved = localStorage.getItem(storageKey);
      if (saved === 'en' || saved === 'zh-CN') return saved;
    } catch {}
  }
  return browserLocale(browsers);
}
let current = initialLocale();
if (typeof document !== 'undefined') document.documentElement.lang = current;
export const locale = () => current;
export const legacyDefaultModel = zh['legacy.defaultModel'];
export function setLocale(next) {
  const automatic = next === 'auto';
  if (automatic) next = browserLocale(browsers);
  if (next !== 'en' && next !== 'zh-CN') return;
  current = next;
  if (typeof document !== 'undefined') {
    document.documentElement.lang = next;
    try {
      if (automatic) localStorage.removeItem(storageKey);
      else localStorage.setItem(storageKey, next);
    } catch {}
  }
}

const interpolate = (text, params) =>
  text.replace(/\{(\w+)\}/g, (_, key) => {
    const value = params?.[key];
    return value && typeof value === 'object' ? errorText(value) : (value ?? '');
  });
export const t = (key, params) => interpolate((current === 'en' ? en : zh)[key] ?? key, params);
export function errorText(value) {
  if (typeof value === 'string') return value;
  const messages = current === 'en' ? errorsEn : errorsZh;
  if (Object.hasOwn(messages, value?.code)) return interpolate(messages[value.code], value.params);
  return value?.error || value?.message || '';
}
export const messageText = (value) => (value?.key ? t(value.key, value.params) : value);
