import { Resolver } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';

function list(value: string | undefined) {
  return (value ?? '').split(',').map(item => item.trim()).filter(Boolean);
}

function addressList(entries: string[]) {
  const addresses = new BlockList();
  for (const entry of entries) {
    const [address, prefix, extra] = entry.split('/');
    const family = isIP(address);
    const bits = family === 4 ? 32 : 128;
    if (!family || extra !== undefined ||
      (prefix !== undefined && (!/^\d+$/.test(prefix) || Number(prefix) < 1 || Number(prefix) > bits))) {
      throw new Error('TRUST_PROXY_CIDRS must contain valid IP addresses or bounded subnets');
    }
    addresses.addSubnet(address, Number(prefix ?? bits), family === 4 ? 'ipv4' : 'ipv6');
  }
  return addresses;
}

// The socket peer must be trusted before any forwarded IP, host or protocol is used.
// Check every intermediate hop as well. The hop cap alone cannot authenticate a proxy.
export function proxyTrust() {
  const hops = Number(process.env.TRUST_PROXY_HOPS || '1');
  if (!Number.isSafeInteger(hops) || hops < 0) {
    throw new Error('TRUST_PROXY_HOPS must be a non-negative integer');
  }
  const fixed = list(process.env.TRUST_PROXY_CIDRS ?? '127.0.0.1,::1');
  const hosts = hops ? list(process.env.TRUST_PROXY_HOSTS) : [];
  let trusted = addressList(fixed);
  const trustProxy = (address: string, hop: number) =>
    hop < hops && trusted.check(address, isIP(address) === 4 ? 'ipv4' : 'ipv6');

  // Docker may start the edge after the services or replace its IP during a rollout.
  // Refresh configured names outside request processing and expire missing addresses.
  let timer: NodeJS.Timeout | undefined;
  let closed = false;
  async function refresh() {
    if (!hosts.length || closed) return;
    const resolver = new Resolver({ timeout: 1_000, tries: 1 });
    const answers = await Promise.all(hosts.flatMap(host => [
      resolver.resolve4(host).catch(() => []),
      resolver.resolve6(host).catch(() => []),
    ]));
    trusted = addressList([...fixed, ...answers.flat()]);
    if (!closed) timer = setTimeout(refresh, 30_000).unref();
  }
  function close() {
    closed = true;
    clearTimeout(timer);
  }
  return { trustProxy, refresh, close };
}
