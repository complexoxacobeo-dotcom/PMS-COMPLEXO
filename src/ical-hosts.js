// Dominios dos que /api/proxy-ical pode descargar un calendario.
// Para unha canle nova, engade aquí o host (sen https://) e volta a publicar o servidor.
// Non engadas hosts abertos (almacenamento xenérico, acortadores, etc.):
// o proxy non debe poder usarse para ler calquera URL de internet.

export const ICAL_ALLOWED_HOSTS = [
  'ical.booking.com',
  'admin.booking.com',
  'www.booking.com',
  'booking.com',
  'www.airbnb.com',
  'www.airbnb.es',
  'airbnb.com',
  'api.airbnb.com',
  'www.expedia.com',
  'www.expedia.es',
  'expedia.com',
  'www.expediapartnercentral.com',
  'calendar.google.com',
  'calendar.google.es',
  'ical.vrbo.com',
  'www.vrbo.com',
  'www.homeaway.com',
  'www.agoda.com',
  'www.hostelworld.com',
  'api.hostelworld.com',
  'www.misterplan.es',
  'misterplan.es',
  'www.misterplan.com',
  'www.pitchup.com',
  'www.tripadvisor.com',
  'www.tripadvisor.es',
  'www.ruralgest.com',
  'ruralgest.com',
];

function hostnameOf(raw) {
  let url;
  try {
    url = new URL(String(raw || '').trim());
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' && url.protocol !== 'http:') return null;
  if (url.username || url.password) return null;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (!host || host === 'localhost' || host.endsWith('.local') || host.endsWith('.internal')) return null;
  if (host === '0.0.0.0' || host === '::1' || host === '[::1]') return null;
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(host)) return null;
  return host;
}

export function isAllowedIcalHost(host) {
  const name = String(host || '').toLowerCase();
  return ICAL_ALLOWED_HOSTS.some((allowed) => name === allowed || name.endsWith('.' + allowed));
}

export function isAllowedIcalUrl(raw) {
  const host = hostnameOf(raw);
  return !!host && isAllowedIcalHost(host);
}
