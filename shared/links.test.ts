import { describe, expect, it } from 'vitest';
import { isAllowedEndpointUrl, isLocalHost, webLink } from './links.ts';

describe('webLink', () => {
  it('keeps a full link and fills in https:// for a bare one', () => {
    expect(webLink('https://example.com/a?b=1')).toBe('https://example.com/a?b=1');
    expect(webLink('  amazon.com/dp/B0123 ')).toBe('https://amazon.com/dp/B0123');
    expect(webLink('www.rei.com')).toBe('https://www.rei.com/');
    expect(webLink('shop.example.com:8443/cart')).toBe('https://shop.example.com:8443/cart');
    expect(webLink('HTTP://Example.com')).toBe('http://example.com/');
  });

  it("turns down what isn't a web page", () => {
    expect(webLink('')).toBeNull();
    expect(webLink(null)).toBeNull();
    expect(webLink('milk')).toBeNull();
    expect(webLink('ask at the counter')).toBeNull();
    expect(webLink('mailto:me@example.com')).toBeNull();
    expect(webLink('javascript:alert(1)')).toBeNull();
    expect(webLink('ftp://example.com/file')).toBeNull();
  });
});

describe('isAllowedEndpointUrl', () => {
  it('allows https anywhere (except link-local) and http only on local/LAN hosts', () => {
    expect(isAllowedEndpointUrl('https://amble.example.com')).toBe(true);
    expect(isAllowedEndpointUrl('http://localhost:11434/v1')).toBe(true);
    expect(isAllowedEndpointUrl('http://127.0.0.1:8787')).toBe(true);
    expect(isAllowedEndpointUrl('http://[::1]:8787')).toBe(true);
    expect(isAllowedEndpointUrl('http://192.168.1.20:18085')).toBe(true);
    expect(isAllowedEndpointUrl('http://10.0.0.5:11434/v1')).toBe(true);
    expect(isAllowedEndpointUrl('http://172.16.4.2:18085')).toBe(true);
    expect(isAllowedEndpointUrl('http://100.64.1.2:18085')).toBe(true);
    expect(isAllowedEndpointUrl('http://ollama.lan:11434/v1')).toBe(true);
    expect(isAllowedEndpointUrl('http://mediaserver:18085')).toBe(true);
    expect(isLocalHost('169.254.169.254')).toBe(false);
  });

  it('rejects public http, link-local metadata, and non-web schemes', () => {
    expect(isAllowedEndpointUrl('http://example.com')).toBe(false);
    expect(isAllowedEndpointUrl('http://1.1.1.1:8080')).toBe(false);
    expect(isAllowedEndpointUrl('http://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isAllowedEndpointUrl('https://169.254.169.254/latest/meta-data')).toBe(false);
    expect(isAllowedEndpointUrl('file:///etc/passwd')).toBe(false);
    expect(isAllowedEndpointUrl('javascript:alert(1)')).toBe(false);
  });
});
