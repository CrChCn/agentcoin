// P1 (ТЗ 2026-12-10): общая проверка административного доступа тестируется
// отдельно от маршрутов. Без сети и портов, только чистые функции.
import test from 'node:test';
import assert from 'node:assert/strict';
import { adminTokenMatches, adminAllowed } from '../admin-auth.mjs';

const env = { AGT_ADMIN_TOKEN: 'secret-token-0123456789' };

test('верный токен проходит', () => {
  assert.equal(adminTokenMatches({ 'x-admin-token': 'secret-token-0123456789' }, env), true);
});

test('нет токена, неверный токен, пустая настройка — отказ', () => {
  assert.equal(adminTokenMatches({}, env), false);
  assert.equal(adminTokenMatches({ 'x-admin-token': 'nope' }, env), false);
  assert.equal(adminTokenMatches({ 'x-admin-token': 'secret-token-012345678' }, env), false);
  assert.equal(adminTokenMatches({ 'x-admin-token': '' }, env), false);
  assert.equal(adminTokenMatches({ 'x-admin-token': 'x' }, {}), false);                       // токен не задан
  assert.equal(adminTokenMatches({ 'x-admin-token': '' }, { AGT_ADMIN_TOKEN: '' }), false);   // токен пуст
});

test('local-режим: только прямая петля без прокси', () => {
  assert.equal(adminAllowed({}, { env: {}, mode: 'local', isLoopback: true, proxied: false }), true);
  assert.equal(adminAllowed({}, { env: {}, mode: 'local', isLoopback: false }), false);
  assert.equal(adminAllowed({}, { env: {}, mode: 'local', isLoopback: true, proxied: true }), false);
  assert.equal(adminAllowed({}, { env: {}, mode: 'token', isLoopback: true }), false);
  assert.equal(adminAllowed({ 'x-admin-token': 'secret-token-0123456789' }, { env, mode: 'token', isLoopback: false }), true);
});
