import iconv from 'iconv-lite';
import { describe, expect, it } from 'vitest';
import {
  applyTrailingNewlinePolicy,
  canEncodeText,
  convertEol,
  decodeBuffer,
  detectBom,
  detectEol,
  detectUnsupported,
  displayEncoding,
  encodeText,
  endsWithEol,
  splitLines,
  splitLinesWithOffsets,
} from '../src/files/index.js';

describe('encoding detection and preservation', () => {
  it('detects BOMs in the correct order (UTF-32 before UTF-16)', () => {
    expect(detectBom(Buffer.from([0xef, 0xbb, 0xbf, 0x61]))?.encoding).toBe('utf-8');
    expect(detectBom(Buffer.from([0xff, 0xfe, 0x61, 0x00]))?.encoding).toBe('utf-16le');
    expect(detectBom(Buffer.from([0xfe, 0xff, 0x00, 0x61]))?.encoding).toBe('utf-16be');
    expect(detectBom(Buffer.from([0xff, 0xfe, 0x00, 0x00, 0x61, 0x00, 0x00, 0x00]))?.encoding).toBe(
      'utf-32le',
    );
    expect(detectBom(Buffer.from([0x00, 0x00, 0xfe, 0xff, 0x00, 0x00, 0x00, 0x61]))?.encoding).toBe(
      'utf-32be',
    );
  });

  it('round-trips UTF-8 BOM, UTF-16 LE/BE and UTF-32 LE/BE', () => {
    const text = 'Hello 世界\n第二行';
    for (const [encoding, bom] of [
      ['utf-8', true],
      ['utf-16le', true],
      ['utf-16be', true],
      ['utf-32le', true],
      ['utf-32be', true],
    ] as const) {
      const encoded = encodeText(text, encoding, bom);
      const decoded = decodeBuffer(encoded);
      expect(decoded.ok, encoding).toBe(true);
      if (decoded.ok) {
        expect(decoded.decoded.text).toBe(text);
        expect(decoded.decoded.encoding).toBe(encoding);
        expect(decoded.decoded.bom).toBe(true);
        expect(decoded.decoded.lossy).toBe(false);
      }
    }
  });

  it('decodes strict UTF-8 without BOM', () => {
    const result = decodeBuffer(Buffer.from('plain 中文', 'utf8'));
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.decoded.encoding).toBe('utf-8');
      expect(result.decoded.bom).toBe(false);
    }
  });

  it('falls back to GB18030 for Chinese legacy text', () => {
    const text = '这是一个用于测试编码探测的中文文本，包含标点符号和数字12345。\n第二行内容。';
    const gbk = iconv.encode(text, 'gb18030');
    const result = decodeBuffer(gbk);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.decoded.encoding).toBe('gb18030');
      expect(result.decoded.text).toBe(text);
      expect(result.decoded.lossy).toBe(false);
    }
  });

  it('falls back to Big5 and Shift_JIS when detected', () => {
    const big5Text = '這是一個測試編碼的中文文本，包含標點符號。';
    const big5 = iconv.encode(big5Text, 'big5');
    const big5Result = decodeBuffer(big5);
    expect(big5Result.ok).toBe(true);
    if (big5Result.ok) {
      expect(big5Result.decoded.encoding).toBe('big5');
      expect(big5Result.decoded.text).toBe(big5Text);
    }
    const sjisText = 'これは日本語のテストです。文字コードの確認を行います。';
    const sjis = iconv.encode(sjisText, 'shift_jis');
    const sjisResult = decodeBuffer(sjis);
    expect(sjisResult.ok).toBe(true);
    if (sjisResult.ok) {
      expect(sjisResult.decoded.encoding).toBe('shift_jis');
      expect(sjisResult.decoded.text).toBe(sjisText);
    }
  });

  it('reports lossy UTF-8 only when allowed and rejects strict decoding', () => {
    const invalidUtf8 = Buffer.from([0x61, 0xc3, 0x28, 0x62]);
    const strict = decodeBuffer(invalidUtf8, { allowLossy: false });
    expect(strict.ok).toBe(false);
    const lossy = decodeBuffer(invalidUtf8, { allowLossy: true });
    expect(lossy.ok).toBe(true);
    if (lossy.ok) {
      expect(lossy.decoded.lossy).toBe(true);
      expect(displayEncoding(lossy.decoded)).toContain('lossy');
    }
  });

  it('rejects unrepresentable characters in legacy encodings', () => {
    expect(canEncodeText('中文内容', 'gb18030')).toBe(true);
    expect(canEncodeText('café', 'windows-1252')).toBe(true);
    expect(canEncodeText('中文内容', 'windows-1252')).toBe(false);
    expect(canEncodeText('emoji 😀', 'utf-8')).toBe(true);
  });
});

describe('EOL handling', () => {
  it('detects dominant EOL and mixed styles', () => {
    expect(detectEol('a\nb\n')).toMatchObject({ eol: 'lf', mixed: false });
    expect(detectEol('a\r\nb\r\n')).toMatchObject({ eol: 'crlf', mixed: false });
    expect(detectEol('a\rb\r')).toMatchObject({ eol: 'cr', mixed: false });
    const mixed = detectEol('a\r\nb\nc\r\n');
    expect(mixed.eol).toBe('crlf');
    expect(mixed.mixed).toBe(true);
    expect(mixed.counts).toEqual({ lf: 1, crlf: 2, cr: 0 });
  });

  it('splits only on real line terminators and maps offsets', () => {
    const text = 'one\r\ntwo\nthree\rfour';
    const lines = splitLinesWithOffsets(text);
    expect(lines.map((line) => line.raw)).toEqual(['one', 'two', 'three', 'four']);
    expect(lines.map((line) => line.eol)).toEqual(['\r\n', '\n', '\r', '']);
    for (const line of lines) {
      expect(text.slice(line.start, line.end)).toBe(line.raw);
    }
    expect(splitLines('a\x0cb\u2028c')).toEqual(['a\x0cb\u2028c']);
    expect(splitLines('')).toEqual([]);
    expect(splitLines('a\n')).toEqual(['a']);
    expect(splitLines('a\n\n')).toEqual(['a', '']);
  });

  it('converts EOL styles and preserves trailing newline state', () => {
    expect(convertEol('a\nb\r\nc\rd', 'crlf')).toBe('a\r\nb\r\nc\r\nd');
    expect(convertEol('a\r\nb', 'lf')).toBe('a\nb');
    expect(endsWithEol('a\n')).toBe(true);
    expect(endsWithEol('a')).toBe(false);
    expect(applyTrailingNewlinePolicy('a', true, 'lf')).toBe('a\n');
    expect(applyTrailingNewlinePolicy('a\n', false, 'lf')).toBe('a');
    expect(applyTrailingNewlinePolicy('a\r\n', false, 'crlf')).toBe('a');
    expect(applyTrailingNewlinePolicy('', true, 'lf')).toBe('');
  });
});

describe('binary/PDF/image detection', () => {
  it('rejects PDF and common image signatures', () => {
    expect(detectUnsupported(Buffer.from('%PDF-1.7\n'))?.kind).toBe('pdf');
    expect(detectUnsupported(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))?.kind).toBe(
      'image',
    );
    expect(detectUnsupported(Buffer.from([0xff, 0xd8, 0xff, 0xe0]))?.kind).toBe('image');
    expect(detectUnsupported(Buffer.from('GIF89a...'))?.kind).toBe('image');
    expect(detectUnsupported(Buffer.from('RIFF1234WEBP'))?.kind).toBe('image');
  });

  it('detects NUL-byte binaries but exempts UTF-16/UTF-32 BOM text', () => {
    expect(detectUnsupported(Buffer.from([0x61, 0x00, 0x62, 0x00]))?.kind).toBe('binary');
    const utf16 = encodeText('hello', 'utf-16le', true);
    expect(detectUnsupported(utf16)).toBeUndefined();
    expect(detectUnsupported(Buffer.from('plain text', 'utf8'))).toBeUndefined();
    // A UTF-8 BOM does not exempt binary NUL payloads.
    expect(
      detectUnsupported(Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from([0x61, 0x00, 0x62])]))?.kind,
    ).toBe('binary');
  });
});
