export function endpoint(value, allowLoopback = false) {
  const url = new URL(value);
  const loopback = url.protocol === 'http:' &&
    ['127.0.0.1', '[::1]'].includes(url.hostname);
  if ((url.protocol !== 'https:' && !(allowLoopback && loopback)) ||
      url.username || url.password || url.hash || url.search) {
    throw new TypeError('Expected an HTTPS URL, or an explicitly enabled loopback HTTP URL');
  }
  return url;
}
