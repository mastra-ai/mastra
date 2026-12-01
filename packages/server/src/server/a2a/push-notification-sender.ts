import { lookup as defaultLookup } from 'node:dns/promises';
import { request as httpRequest } from 'node:http';
import { request as httpsRequest } from 'node:https';
import { BlockList, isIP } from 'node:net';
import type { Task } from '@mastra/core/a2a';
import type { IMastraLogger } from '@mastra/core/logger';
import type { InMemoryPushNotificationStore } from './push-notification-store';

export const DEFAULT_PUSH_NOTIFICATION_TOKEN_HEADER = 'X-A2A-Notification-Token';

function isDisallowedHostname(hostname: string) {
  const normalized = hostname.toLowerCase();

  return (
    normalized === 'localhost' ||
    normalized.endsWith('.localhost') ||
    normalized.endsWith('.local') ||
    normalized.endsWith('.internal') ||
    !normalized.includes('.')
  );
}

const DISALLOWED_ADDRESSES = new BlockList();
for (const [network, prefix] of [
  ['0.0.0.0', 8],
  ['10.0.0.0', 8],
  ['100.64.0.0', 10],
  ['127.0.0.0', 8],
  ['169.254.0.0', 16],
  ['172.16.0.0', 12],
  ['192.0.0.0', 24],
  ['192.168.0.0', 16],
  ['198.18.0.0', 15],
  ['224.0.0.0', 4],
  ['240.0.0.0', 4],
] as const) {
  DISALLOWED_ADDRESSES.addSubnet(network, prefix, 'ipv4');
}
for (const [network, prefix] of [
  // Unspecified, loopback and the deprecated IPv4-compatible range.
  ['::', 96],
  ['fc00::', 7],
  ['fe80::', 10],
  // Local-use NAT64 prefix (RFC 8215).
  ['64:ff9b:1::', 48],
  // Deprecated site-local.
  ['fec0::', 10],
  ['ff00::', 8],
] as const) {
  DISALLOWED_ADDRESSES.addSubnet(network, prefix, 'ipv6');
}

function isDisallowedIpAddress(address: string) {
  const version = isIP(address);
  if (version === 4) {
    return DISALLOWED_ADDRESSES.check(address, 'ipv4');
  }

  if (version === 6) {
    // BlockList also matches IPv4-mapped IPv6 addresses against the IPv4 ranges.
    if (DISALLOWED_ADDRESSES.check(address, 'ipv6')) {
      return true;
    }
    const embedded = embeddedIPv4(address);
    return embedded !== undefined && DISALLOWED_ADDRESSES.check(embedded, 'ipv4');
  }

  return false;
}

function ipv6Groups(address: string): number[] {
  // WHATWG URL serializes IPv6 in canonical hex form, converting any dotted IPv4 tail.
  const canonical = new URL(`http://[${address}]`).hostname.slice(1, -1);
  const [head = '', tail] = canonical.split('::');
  const headGroups = head ? head.split(':') : [];
  const tailGroups = tail ? tail.split(':') : [];
  const fill = tail === undefined ? [] : Array<string>(8 - headGroups.length - tailGroups.length).fill('0');
  return [...headGroups, ...fill, ...tailGroups].map(group => parseInt(group, 16));
}

function groupsToIPv4(high: number, low: number) {
  return [high >> 8, high & 0xff, low >> 8, low & 0xff].join('.');
}

/** The IPv4 address carried by a NAT64 (64:ff9b::/96) or 6to4 (2002::/16) address. */
function embeddedIPv4(address: string): string | undefined {
  const groups = ipv6Groups(address);
  if (groups[0] === 0x64 && groups[1] === 0xff9b && groups.slice(2, 6).every(group => group === 0)) {
    return groupsToIPv4(groups[6]!, groups[7]!);
  }
  if (groups[0] === 0x2002) {
    return groupsToIPv4(groups[1]!, groups[2]!);
  }
  return undefined;
}

export class DefaultPushNotificationSender {
  constructor(
    private readonly pushNotificationStore: InMemoryPushNotificationStore,
    private readonly options: {
      timeout?: number;
      tokenHeaderName?: string;
      fetch?: typeof fetch;
      lookup?: typeof defaultLookup;
      allowedHosts?: string[];
    } = {},
  ) {}

  getStore() {
    return this.pushNotificationStore;
  }

  private async resolveValidatedDestination(rawUrl: string) {
    const url = new URL(rawUrl);

    if (url.protocol !== 'https:' && url.protocol !== 'http:') {
      throw new Error(`Push notification URL must use http or https: ${url.protocol}`);
    }

    const hostname = url.hostname.toLowerCase();
    if (this.options.allowedHosts && !this.options.allowedHosts.includes(hostname)) {
      throw new Error(`Push notification host is not allowed: ${hostname}`);
    }

    if (isDisallowedHostname(hostname)) {
      throw new Error(`Push notification URL must not target local or internal hosts: ${hostname}`);
    }

    if (isDisallowedIpAddress(hostname)) {
      throw new Error(`Push notification URL must not target local or private IPs: ${hostname}`);
    }

    const resolvedAddresses =
      isIP(hostname) === 0
        ? await (this.options.lookup ?? defaultLookup)(hostname, { all: true, verbatim: true })
        : [{ address: hostname, family: isIP(hostname) }];

    if (resolvedAddresses.some(result => isDisallowedIpAddress(result.address))) {
      throw new Error(`Push notification URL resolved to a local or private IP: ${hostname}`);
    }

    const requestUrl = new URL(url.toString());
    const pinnedAddress = resolvedAddresses[0]!.address;
    requestUrl.hostname = isIP(pinnedAddress) === 6 ? `[${pinnedAddress}]` : pinnedAddress;

    return {
      originalUrl: url,
      requestUrl,
      hostHeader: url.host,
      servername: isIP(hostname) === 0 ? hostname : undefined,
    };
  }

  private async postTaskSnapshot({
    requestUrl,
    hostHeader,
    servername,
    headers,
    body,
    timeout,
  }: {
    requestUrl: URL;
    hostHeader: string;
    servername?: string;
    headers: Headers;
    body: string;
    timeout: number;
  }) {
    headers.set('host', hostHeader);
    const signal = typeof AbortSignal.timeout === 'function' ? AbortSignal.timeout(timeout) : undefined;

    if (this.options.fetch) {
      return this.options.fetch(requestUrl.toString(), {
        method: 'POST',
        headers,
        body,
        signal,
      });
    }

    const transport = requestUrl.protocol === 'https:' ? httpsRequest : httpRequest;

    return await new Promise<{ ok: boolean; status: number; statusText: string }>((resolve, reject) => {
      const request = transport(
        {
          protocol: requestUrl.protocol,
          hostname: requestUrl.hostname.replace(/^\[(.*)\]$/, '$1'),
          port: requestUrl.port || undefined,
          path: `${requestUrl.pathname}${requestUrl.search}`,
          method: 'POST',
          headers: Object.fromEntries(headers.entries()),
          servername,
        },
        response => {
          response.resume();
          response.on('end', () => {
            resolve({
              ok: !!response.statusCode && response.statusCode >= 200 && response.statusCode < 300,
              status: response.statusCode ?? 0,
              statusText: response.statusMessage ?? '',
            });
          });
        },
      );

      request.on('error', reject);

      if (signal) {
        signal.addEventListener(
          'abort',
          () => {
            request.destroy(signal.reason instanceof Error ? signal.reason : new Error('Push notification timed out'));
          },
          { once: true },
        );
      }

      request.end(body);
    });
  }

  async sendNotifications({
    agentId,
    task,
    logger,
  }: {
    agentId: string;
    task: Task;
    logger?: IMastraLogger;
  }): Promise<void> {
    const configs = this.pushNotificationStore.list({
      agentId,
      params: { id: task.id },
    });

    if (configs.length === 0) {
      return;
    }

    await Promise.allSettled(
      configs.map(async config => {
        const headers = new Headers({
          'content-type': 'application/json',
        });

        if (config.pushNotificationConfig.token) {
          headers.set(
            this.options.tokenHeaderName ?? DEFAULT_PUSH_NOTIFICATION_TOKEN_HEADER,
            config.pushNotificationConfig.token,
          );
        }

        const auth = config.pushNotificationConfig.authentication;
        if (auth?.credentials) {
          if (auth.schemes.includes('Bearer')) {
            headers.set('authorization', `Bearer ${auth.credentials}`);
          } else if (auth.schemes.includes('Basic')) {
            headers.set('authorization', `Basic ${auth.credentials}`);
          }
        }

        const { requestUrl, hostHeader, servername } = await this.resolveValidatedDestination(
          config.pushNotificationConfig.url,
        );
        const response = await this.postTaskSnapshot({
          requestUrl,
          hostHeader,
          servername,
          headers,
          body: JSON.stringify(task),
          timeout: this.options.timeout ?? 5_000,
        });

        if (!response.ok) {
          throw new Error(
            `Push notification failed with status ${response.status} ${response.statusText ?? ''}`.trim(),
          );
        }
      }),
    ).then(results => {
      for (const result of results) {
        if (result.status === 'rejected') {
          logger?.error('Failed to deliver A2A push notification', result.reason);
        }
      }
    });
  }
}
