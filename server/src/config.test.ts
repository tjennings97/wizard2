jest.mock('dotenv', () => ({ config: jest.fn() }));

const BASE = { DATABASE_URL: 'postgres://x', SESSION_SECRET: 's', PROMETHEUS_TOKEN: 't' };

// Importing config.ts runs loadConfig(process.env), so give it a valid environment first.
process.env = { ...process.env, ...BASE, NODE_ENV: 'test' };
// eslint-disable-next-line @typescript-eslint/no-require-imports
const { loadConfig, RATE_LIMIT_DEFAULTS, RATE_LIMIT_ENV_VARS } = require('./config') as typeof import('./config');

const prod = (extra: Record<string, string> = {}) =>
  loadConfig({ ...BASE, NODE_ENV: 'production', APP_ORIGIN: 'https://example.com', ...extra });

describe('loadConfig: TRUST_PROXY_HOPS', () => {
  it('defaults to 1 in production and 0 elsewhere', () => {
    expect(prod().trustProxyHops).toBe(1);
    expect(loadConfig({ ...BASE, NODE_ENV: 'development' }).trustProxyHops).toBe(0);
  });

  it.each(['', '   '])('treats %j as unset', (value) => {
    expect(prod({ TRUST_PROXY_HOPS: value }).trustProxyHops).toBe(1);
  });

  it('uses an explicit value, including 0', () => {
    expect(prod({ TRUST_PROXY_HOPS: '2' }).trustProxyHops).toBe(2);
    expect(prod({ TRUST_PROXY_HOPS: '0' }).trustProxyHops).toBe(0);
  });

  it.each(['-1', '1.5', 'abc', '1e1', '0x1', '0b1'])('rejects %j', (value) => {
    expect(() => prod({ TRUST_PROXY_HOPS: value })).toThrow(/TRUST_PROXY_HOPS/);
  });
});

describe('loadConfig: rate limits', () => {
  it('defaults to the security.md §6 values', () => {
    expect(prod().rateLimits).toEqual(RATE_LIMIT_DEFAULTS);
  });

  it('reads a raised limit from its env var', () => {
    const limits = prod({ RATE_LIMIT_LOGIN: '50', RATE_LIMIT_BUG_REPORTS: ' 20 ' }).rateLimits;
    expect(limits.login).toBe(50);
    expect(limits.bugReports).toBe(20);
    expect(limits.register).toBe(RATE_LIMIT_DEFAULTS.register);
  });

  it('treats a blank value as unset', () => {
    expect(prod({ RATE_LIMIT_REGISTER: '  ' }).rateLimits.register).toBe(RATE_LIMIT_DEFAULTS.register);
  });

  it.each(Object.entries(RATE_LIMIT_ENV_VARS))('refuses %s below its default', (key, name) => {
    const min = RATE_LIMIT_DEFAULTS[key as keyof typeof RATE_LIMIT_DEFAULTS];
    expect(() => prod({ [name]: String(min - 1) })).toThrow(new RegExp(name));
    expect(prod({ [name]: String(min) }).rateLimits[key as keyof typeof RATE_LIMIT_DEFAULTS]).toBe(min);
  });

  it.each(['abc', '12.5', '0', '1e3', '0x20', '0b1111', '+20'])('rejects %j', (value) => {
    expect(() => prod({ RATE_LIMIT_RESET_PASSWORD: value })).toThrow(/RATE_LIMIT_RESET_PASSWORD/);
  });
});

describe('loadConfig: APP_ORIGIN', () => {
  it('must be https in production', () => {
    expect(() => prod({ APP_ORIGIN: 'http://wizard.example.com' })).toThrow(/https:\/\/ when NODE_ENV=production/);
    expect(prod({ APP_ORIGIN: 'https://wizard.example.com' }).corsOrigin).toBe('https://wizard.example.com');
  });
});
