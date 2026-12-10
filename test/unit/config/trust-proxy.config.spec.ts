import { loadAppConfig } from '../../../apps/api/src/config/configuration';
import {
  expressTrustProxy,
  parseTrustProxy,
} from '../../../apps/api/src/config/trust-proxy.config';

const REQUIRED = {
  DATABASE_URL: 'postgresql://bets:secret@localhost:5432/bets',
  RABBITMQ_URL: 'amqp://bets:secret@localhost:5672',
  CURRENCY_RATES_USD: 'USD:1,EUR:1.08,THB:0.031,BTC:95000',
  JWT_SECRET: 'unit-test-only-secret-0123456789abcdef',
};

/** §23.11: каким прокси доверять при определении IP клиента (rate limit, IP сессий). */
describe('TRUST_PROXY', () => {
  describe('parseTrustProxy', () => {
    it.each<[string, false | number | string[]]>([
      ['', false],
      ['false', false],
      ['FALSE', false],
      ['  false  ', false],
      ['0', false],
      ['1', 1],
      ['2', 2],
      ['32', 32],
      ['loopback', ['loopback']],
      ['10.0.0.1', ['10.0.0.1']],
      ['10.0.0.0/8', ['10.0.0.0/8']],
      ['172.16.0.0/12, 192.168.0.0/16', ['172.16.0.0/12', '192.168.0.0/16']],
      ['loopback,uniquelocal,linklocal', ['loopback', 'uniquelocal', 'linklocal']],
      ['::1', ['::1']],
      ['fd00::/8', ['fd00::/8']],
      ['10.0.0.1/32,2001:db8::/32', ['10.0.0.1/32', '2001:db8::/32']],
    ])('parses %p', (value, expected) => {
      expect(parseTrustProxy(value)).toEqual(expected);
    });

    it('refuses to trust every proxy: the client would choose its own IP', () => {
      expect(() => parseTrustProxy('true')).toThrow('TRUST_PROXY=true would trust any');
      expect(() => parseTrustProxy('TRUE')).toThrow('TRUST_PROXY=true would trust any');
    });

    it.each([
      ['33', 'TRUST_PROXY must be at most 32 hops'],
      ['-1', 'TRUST_PROXY entry "-1" is not an IP address'],
      ['1.5', 'TRUST_PROXY entry "1.5" is not an IP address'],
      ['proxy.local', 'TRUST_PROXY entry "proxy.local" is not an IP address'],
      ['10.0.0.0/33', 'TRUST_PROXY entry "10.0.0.0/33" is not an IP address'],
      ['2001:db8::/129', 'TRUST_PROXY entry "2001:db8::/129" is not an IP address'],
      ['10.0.0.0/8,', 'TRUST_PROXY entry "" is not an IP address'],
      ['10.0.0.0/abc', 'TRUST_PROXY entry "10.0.0.0/abc" is not an IP address'],
      ['256.0.0.1', 'TRUST_PROXY entry "256.0.0.1" is not an IP address'],
      ['*', 'TRUST_PROXY entry "*" is not an IP address'],
    ])('rejects %p', (value, message) => {
      expect(() => parseTrustProxy(value)).toThrow(message);
    });

    it('gives Express a copy of the list', () => {
      const parsed = parseTrustProxy('10.0.0.1,loopback');
      const express = expressTrustProxy(parsed);

      expect(express).toEqual(['10.0.0.1', 'loopback']);
      expect(express).not.toBe(parsed);
      expect(expressTrustProxy(false)).toBe(false);
      expect(expressTrustProxy(2)).toBe(2);
    });
  });

  describe('loadAppConfig', () => {
    it('trusts no proxy by default', () => {
      expect(loadAppConfig({ ...REQUIRED }).http.trustProxy).toBe(false);
    });

    it.each<[string, false | number | string[]]>([
      ['1', 1],
      ['loopback', ['loopback']],
      ['10.0.0.0/8,loopback', ['10.0.0.0/8', 'loopback']],
      ['false', false],
    ])('reads TRUST_PROXY=%p', (value, expected) => {
      expect(loadAppConfig({ ...REQUIRED, TRUST_PROXY: value }).http.trustProxy).toEqual(expected);
    });

    it.each([
      ['true', 'TRUST_PROXY=true would trust any'],
      ['proxy.local', 'TRUST_PROXY entry "proxy.local"'],
      ['100', 'TRUST_PROXY must be at most 32 hops'],
    ])('fails the start for TRUST_PROXY=%p', (value, message) => {
      expect(() => loadAppConfig({ ...REQUIRED, TRUST_PROXY: value })).toThrow(message);
    });
  });
});
