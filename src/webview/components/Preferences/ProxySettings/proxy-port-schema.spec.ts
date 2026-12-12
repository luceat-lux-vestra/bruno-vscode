import { describe, expect, it } from 'vitest';
import { proxyPortSchema, normalizeInactiveProxyPort, isCollectionProxyPortValid } from './proxy-port-schema';
import * as Yup from 'yup';

describe('proxy port validation', () => {
  it.each(['', null])('maps an omitted port (%s) to null', async (value) => {
    expect(await proxyPortSchema.validate(value)).toBeNull();
  });

  it.each([1, 443, '8080', 65535])('preserves valid port %s', async (value) => {
    expect(await proxyPortSchema.validate(value)).toBe(Number(value));
  });

  it.each([0, '0', -1, 65536, 1.5, 'invalid'])('rejects invalid port %s', async (value) => {
    await expect(proxyPortSchema.validate(value)).rejects.toThrow();
  });
});

describe('proxy mode switching', () => {
  const schema = Yup.object({
    disabled: Yup.boolean(),
    inherit: Yup.boolean(),
    config: Yup.object({ port: proxyPortSchema })
  }).transform((values) => normalizeInactiveProxyPort(values, 8080));

  it.each([{ disabled: true, inherit: false }, { disabled: false, inherit: true }])(
    'allows an inactive invalid port and preserves the saved valid port in %j', async (mode) => {
      expect(await schema.validate({ ...mode, config: { port: 0 } })).toMatchObject({ ...mode, config: { port: 8080 } });
      expect(await schema.validate({ ...mode, config: { port: 8443 } })).toMatchObject({ ...mode, config: { port: 8443 } });
    }
  );

  it('keeps rejecting an invalid active port', async () => {
    await expect(schema.validate({ disabled: false, inherit: false, config: { port: 0 } })).rejects.toThrow();
  });
});

describe('collection save proxy port validation', () => {
  it.each([undefined, null, '', 8080, '3128'])('accepts valid active port %s', (port) => {
    expect(isCollectionProxyPortValid({ inherit: false, config: { port } })).toBe(true);
  });
  it.each([0, '0', 1.5, 65536, '1e3', '0x50', '80.0', ' 80', '+80'])('rejects invalid active port %s but permits inactive configurations', (port) => {
    expect(isCollectionProxyPortValid({ inherit: false, config: { port } })).toBe(false);
    expect(isCollectionProxyPortValid({ inherit: false, disabled: true, config: { port } })).toBe(true);
    expect(isCollectionProxyPortValid({ inherit: true, config: { port } })).toBe(true);
  });
});
