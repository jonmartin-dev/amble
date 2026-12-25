import { describe, expect, it } from 'vitest';
import { cutInto, fitName, pastedLines } from './pasted.ts';

describe('pasted lines', () => {
  it('makes one entry a line, leaving out blank ones', () => {
    expect(pastedLines('eggs\r\n\r\n  milk \nbread\n')).toEqual(['eggs', 'milk', 'bread']);
  });

  it('takes off the marks of a list copied from somewhere else', () => {
    expect(pastedLines('- eggs\n* milk\n• bread\n1. soap\n2) rice\n- [ ] salt\n[x] tea')).toEqual(['eggs', 'milk', 'bread', 'soap', 'rice', 'salt', 'tea']);
  });

  it('leaves amounts, dashes in words and a lone line as they are', () => {
    expect(pastedLines('2 lemons\n1.5 lb beef\nall-purpose flour')).toEqual(['2 lemons', '1.5 lb beef', 'all-purpose flour']);
    expect(pastedLines('- eggs')).toEqual(['- eggs']);
    expect(pastedLines('eggs\n-')).toEqual(['eggs', '-']);
    expect(pastedLines('  \n ')).toEqual([]);
  });
});

describe('lines that are too long', () => {
  it('become several, with every word still there', () => {
    expect(cutInto('eggs', 20)).toEqual(['eggs']);
    const parts = cutInto('the quick brown fox jumps over the lazy dog', 20);
    expect(parts).toEqual(['the quick brown fox', 'jumps over the lazy', 'dog']);
    expect(cutInto('x'.repeat(45), 20).map((p) => p.length)).toEqual([20, 20, 5]);
  });
});

describe('names that are too long', () => {
  it('keeps one that fits', () => {
    expect(fitName('eggs', 200)).toEqual({ name: 'eggs', full: null });
    expect(fitName('x'.repeat(200), 200).full).toBeNull();
  });

  it('cuts at a word, and keeps all of it', () => {
    const text = 'the quick brown fox jumps over the lazy dog';
    expect(fitName(text, 20)).toEqual({ name: 'the quick brown…', full: text });
  });

  it('cuts a long link, which has no words to cut at', () => {
    const { name, full } = fitName(`https://example.com/${'a'.repeat(400)}`, 200);
    expect(name).toHaveLength(200);
    expect(full).toHaveLength(420);
  });
});
