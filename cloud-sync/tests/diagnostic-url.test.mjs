import test from 'node:test';
import assert from 'node:assert/strict';
import { sanitizeDiagnosticUrl } from '../browser.mjs';

test('sanitizeDiagnosticUrl：剥离 query 与 hash（回调链接可能携带 OAuth code）', () => {
  assert.equal(
    sanitizeDiagnosticUrl('https://sgzzlb-community.lingxigames.com/s3-yd-prod?code=abc123&state=x#/s3-union-member'),
    'https://sgzzlb-community.lingxigames.com/s3-yd-prod'
  );
  assert.equal(
    sanitizeDiagnosticUrl('https://sgzzlb-community.lingxigames.com/callback?sns_token=secret'),
    'https://sgzzlb-community.lingxigames.com/callback'
  );
  assert.equal(
    sanitizeDiagnosticUrl('https://sgzzlb-community.lingxigames.com/path#hash'),
    'https://sgzzlb-community.lingxigames.com/path'
  );
});

test('sanitizeDiagnosticUrl：空值/非法 URL 兜底，不抛错', () => {
  assert.equal(sanitizeDiagnosticUrl(''), '');
  assert.equal(sanitizeDiagnosticUrl(undefined), '');
  assert.equal(sanitizeDiagnosticUrl('not-a-url?code=zzz'), 'not-a-url');
});

test('sanitizeDiagnosticUrl：结果中不含 code/token 参数值', () => {
  const out = sanitizeDiagnosticUrl('https://sgzzlb-community.lingxigames.com/api/cb?code=EFgh9jkL&token=abcdef');
  assert.equal(out.includes('EFgh9jkL'), false);
  assert.equal(out.includes('abcdef'), false);
});
