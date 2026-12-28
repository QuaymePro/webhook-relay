import { describe, expect, it } from 'vitest';
import { isBlockedIp, validateEndpointUrl } from '../../src/lib/ssrf';

describe('isBlockedIp', () => {
  const cases: Array<[string, boolean, boolean]> = [
    ['127.0.0.1', false, true],
    ['127.0.0.1', true, false],
    ['10.1.2.3', false, true],
    ['10.1.2.3', true, false],
    ['172.16.0.1', false, true],
    ['172.31.255.255', false, true],
    ['172.32.0.1', false, false],
    ['192.168.1.1', false, true],
    ['192.168.1.1', true, false],
    ['100.64.0.1', false, true],
    ['100.127.255.255', false, true],
    ['100.64.0.1', true, false],
    ['100.63.255.255', false, false],
    // Cloud metadata / link-local: always blocked, even with allowPrivate.
    ['169.254.169.254', false, true],
    ['169.254.169.254', true, true],
    ['169.254.170.2', true, true],
    ['169.254.1.1', true, true],
    ['100.100.100.200', true, true],
    ['0.0.0.0', false, true],
    ['0.0.0.0', true, true],
    ['0.1.2.3', true, true],
    ['224.0.0.1', false, true],
    ['224.0.0.1', true, true],
    ['255.255.255.255', true, true],
    ['8.8.8.8', false, false],
    ['93.184.216.34', false, false],
    ['172.15.0.1', false, false],
    ['::1', false, true],
    ['::1', true, false],
    ['::', false, true],
    ['::', true, true],
    ['fe80::1', false, true],
    ['fe80::1', true, true],
    ['fc00::1', false, true],
    ['fc00::1', true, false],
    ['fd12:3456::1', false, true],
    ['fd12:3456::1', true, false],
    ['fd00:ec2::254', false, true],
    ['fd00:ec2::254', true, true],
    ['ff02::1', false, true],
    ['ff02::1', true, true],
    ['2606:4700:4700::1111', false, false],
    ['::ffff:127.0.0.1', false, true],
    ['::ffff:127.0.0.1', true, false],
    ['::ffff:7f00:1', false, true],
    ['::ffff:169.254.169.254', true, true],
    ['::ffff:10.0.0.1', false, true],
    ['not-an-ip', false, true],
    ['not-an-ip', true, true],
  ];

  it.each(cases)('isBlockedIp(%s, allowPrivate=%s) === %s', (ip, allowPrivate, expected) => {
    expect(isBlockedIp(ip, allowPrivate)).toBe(expected);
  });
});

describe('validateEndpointUrl', () => {
  it('accepts a public IP literal', async () => {
    const res = await validateEndpointUrl('https://93.184.216.34/hook', false);
    expect(res.hostname).toBe('93.184.216.34');
    expect(res.addresses).toEqual(['93.184.216.34']);
  });

  it('always blocks cloud metadata IPs, even with allowPrivate', async () => {
    for (const allowPrivate of [false, true]) {
      await expect(
        validateEndpointUrl('http://169.254.169.254/latest/meta-data/', allowPrivate),
      ).rejects.toMatchObject({ statusCode: 400, code: 'ssrf_blocked' });
      await expect(validateEndpointUrl('http://169.254.170.2/v2/credentials', allowPrivate)).rejects.toMatchObject({
        code: 'ssrf_blocked',
      });
      await expect(validateEndpointUrl('http://100.100.100.200/latest/meta-data/', allowPrivate)).rejects.toMatchObject({
        code: 'ssrf_blocked',
      });
    }
  });

  it('blocks loopback and RFC1918 by default', async () => {
    await expect(validateEndpointUrl('http://127.0.0.1:4000/hook', false)).rejects.toMatchObject({
      code: 'ssrf_blocked',
    });
    await expect(validateEndpointUrl('http://10.0.0.5/hook', false)).rejects.toMatchObject({
      code: 'ssrf_blocked',
    });
    await expect(validateEndpointUrl('http://localhost:4000/hook', false)).rejects.toMatchObject({
      code: 'ssrf_blocked',
    });
    await expect(validateEndpointUrl('http://[::1]:4000/hook', false)).rejects.toMatchObject({
      code: 'ssrf_blocked',
    });
    await expect(validateEndpointUrl('http://[::ffff:127.0.0.1]:4000/hook', false)).rejects.toMatchObject({
      code: 'ssrf_blocked',
    });
  });

  it('allows loopback/private when allowPrivate is true (dev/e2e escape hatch)', async () => {
    await expect(validateEndpointUrl('http://127.0.0.1:4000/hook', true)).resolves.toBeTruthy();
    await expect(validateEndpointUrl('http://localhost:4000/hook', true)).resolves.toBeTruthy();
    await expect(validateEndpointUrl('http://10.0.0.5/hook', true)).resolves.toBeTruthy();
  });

  it('still blocks IPv6 link-local with allowPrivate', async () => {
    await expect(validateEndpointUrl('http://[fe80::1]/hook', true)).rejects.toMatchObject({
      code: 'ssrf_blocked',
    });
  });

  it.each([
    ['ftp://example.com/hook'],
    ['file:///etc/passwd'],
    ['gopher://127.0.0.1:6379/_INFO'],
    ['not a url'],
    [''],
    ['http://'],
    ['http://user:pass@93.184.216.34/hook'],
  ])('rejects invalid URL %s', async (url) => {
    await expect(validateEndpointUrl(url, false)).rejects.toMatchObject({
      statusCode: 400,
      code: 'invalid_url',
    });
  });

  it('rejects unresolvable hostnames', async () => {
    await expect(
      validateEndpointUrl('https://does-not-exist.invalid/hook', false),
    ).rejects.toMatchObject({ code: 'dns_lookup_failed' });
  });
});
