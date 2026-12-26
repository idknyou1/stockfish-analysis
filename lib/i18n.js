import { STRINGS } from './strings.js';

let lang = 'en';

export function resolveLang(pref) {
  if (pref === 'en' || pref === 'fr') return pref;
  const nav = ((globalThis.navigator && navigator.language) || 'en').toLowerCase();
  return nav.startsWith('fr') ? 'fr' : 'en';
}

export function setLang(pref) {
  lang = resolveLang(pref);
  if (globalThis.document) document.documentElement.lang = lang;
  return lang;
}

export const getLang = () => lang;

export function t(key, params) {
  let s = (STRINGS[lang] && STRINGS[lang][key]) ?? STRINGS.en[key] ?? key;
  if (params) s = s.replace(/\{(\w+)\}/g, (m, k) => (params[k] !== undefined && params[k] !== null ? params[k] : m));
  return s;
}

/** Translate every [data-i18n], [data-i18n-title], [data-i18n-placeholder] below root. */
export function applyI18n(root = document) {
  root.querySelectorAll('[data-i18n]').forEach((el) => { el.textContent = t(el.dataset.i18n); });
  root.querySelectorAll('[data-i18n-title]').forEach((el) => { el.title = t(el.dataset.i18nTitle); });
  root.querySelectorAll('[data-i18n-placeholder]').forEach((el) => { el.placeholder = t(el.dataset.i18nPlaceholder); });
}
