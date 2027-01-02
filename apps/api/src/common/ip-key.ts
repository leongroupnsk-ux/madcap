import { isIPv6 } from 'node:net';

/**
 * Один посетитель для лимитов по адресу. IPv6 считаем по сети /64: столько адресов провайдер выдаёт одному абоненту, и
 * каждый запрос может прийти с нового. IPv4 — как есть.
 */
export function ipKey(ip = 'unknown'): string {
  const v4 = /^::ffff:(\d+\.\d+\.\d+\.\d+)$/i.exec(ip)?.[1];
  if (v4 || !isIPv6(ip)) return v4 ?? ip;
  // «::» — сколько угодно нулевых групп подряд
  const [head, tail] = ip.split('::').map((part) => part.split(':').filter(Boolean));
  const groups = tail ? [...head, ...Array<string>(Math.max(0, 8 - head.length - tail.length)).fill('0'), ...tail] : head;
  return `${groups.slice(0, 4).map((g) => parseInt(g, 16).toString(16)).join(':')}::/64`;
}
