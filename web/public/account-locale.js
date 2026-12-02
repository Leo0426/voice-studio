const preferenceKey = 'voice-studio.account-locale';
const fallbackLocale = 'zh-CN';
const supportedLocales = ['zh-CN', 'en'];

const labels = [...document.querySelectorAll('[data-en-label]')].map(element =>
  [element, element.getAttribute('aria-label'), element.dataset.enLabel]);
const placeholders = [...document.querySelectorAll('[data-en-placeholder]')].map(element =>
  [element, element.placeholder, element.dataset.enPlaceholder]);
const textNodes = [...document.querySelectorAll('[data-en]')].map(element =>
  [element, element.textContent, element.dataset.en]);

export let accountLocale = fallbackLocale;

export function preferredAccountLocale() {
  try {
    const saved = localStorage.getItem(preferenceKey);
    if (supportedLocales.includes(saved)) return saved;
  } catch { /* Unavailable storage does not prevent login. */ }
  return fallbackLocale;
}

export function translate(zh, en) {
  return accountLocale === 'en' ? en : zh;
}

export function setAccountLocale(locale, { remember = false } = {}) {
  if (!supportedLocales.includes(locale)) return;
  accountLocale = locale;
  document.documentElement.lang = locale;
  document.title = translate('账号中心 · Voice Studio', 'Account center · Voice Studio');
  document.getElementById('account-language').value = locale;
  for (const [element, zh, en] of labels) element.setAttribute('aria-label', translate(zh, en));
  for (const [element, zh, en] of placeholders) element.placeholder = translate(zh, en);
  for (const [element, zh, en] of textNodes) element.textContent = translate(zh, en);
  if (remember) {
    try { localStorage.setItem(preferenceKey, locale); }
    catch { /* The selected language still applies to the active page. */ }
  }
}
