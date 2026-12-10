import { isIP } from 'node:net';

/**
 * Каким прокси доверять при определении адреса клиента (`trust proxy` Express):
 * - `false` — никаким: адрес клиента — адрес TCP-соединения, X-Forwarded-For не читается;
 * - число N — N ближайших прокси (адрес клиента — N-й справа в X-Forwarded-For);
 * - список адресов и подсетей прокси (IP, CIDR, `loopback`, `linklocal`, `uniquelocal`).
 */
export type TrustProxy = false | number | readonly string[];

/** Имена подсетей, которые понимает proxy-addr (Express). */
const NAMED_SUBNETS = new Set(['loopback', 'linklocal', 'uniquelocal']);
const MAX_HOPS = 32;

/**
 * Разбор TRUST_PROXY: `false` (по умолчанию), число доверенных hop (`0` = false) или список
 * IP/CIDR через запятую. `true` («доверять всем») запрещено: тогда X-Forwarded-For задаёт сам
 * клиент и обходит rate limit, подставляя любой адрес. Ошибка — исключение с понятным текстом.
 */
export function parseTrustProxy(value: string): TrustProxy {
  const raw = value.trim();
  const normalized = raw.toLowerCase();
  if (normalized === '' || normalized === 'false') {
    return false;
  }
  if (normalized === 'true') {
    throw new Error(
      'TRUST_PROXY=true would trust any X-Forwarded-For sent by the client: ' +
        'set the number of trusted proxies or their addresses',
    );
  }
  if (/^\d+$/.test(raw)) {
    const hops = Number.parseInt(raw, 10);
    if (hops > MAX_HOPS) {
      throw new Error(`TRUST_PROXY must be at most ${MAX_HOPS} hops`);
    }
    return hops === 0 ? false : hops;
  }
  const entries = raw.split(',').map((entry) => entry.trim());
  for (const entry of entries) {
    if (!isProxyAddress(entry)) {
      throw new Error(
        `TRUST_PROXY entry "${entry}" is not an IP address, a CIDR subnet ` +
          'or one of loopback, linklocal, uniquelocal',
      );
    }
  }
  return entries;
}

/** Значение для `app.set('trust proxy', …)`. */
export function expressTrustProxy(trustProxy: TrustProxy): boolean | number | string[] {
  return typeof trustProxy === 'object' ? [...trustProxy] : trustProxy;
}

function isProxyAddress(entry: string): boolean {
  if (NAMED_SUBNETS.has(entry)) {
    return true;
  }
  const slash = entry.indexOf('/');
  if (slash === -1) {
    return isIP(entry) !== 0;
  }
  const address = entry.slice(0, slash);
  const prefix = entry.slice(slash + 1);
  const version = isIP(address);
  if (version === 0 || !/^\d{1,3}$/.test(prefix)) {
    return false;
  }
  return Number.parseInt(prefix, 10) <= (version === 4 ? 32 : 128);
}
