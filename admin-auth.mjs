// Единая проверка административного доступа (ТЗ 2026-12-10, P1).
// Правило одно для всех маршрутов: верный x-admin-token ИЛИ доверенная
// локальная петля в local-режиме без прокси-заголовков.
// Пустая настройка токена НЕ авторизует: иначе дыра открывается сама собой.
import crypto from 'node:crypto';

const HEADER = 'x-admin-token';

// Верный токен: заголовок равен AGT_ADMIN_TOKEN, а токен задан и не пуст.
export function adminTokenMatches(headers, env = process.env) {
  const want = String((env && env.AGT_ADMIN_TOKEN) || '');
  if (!want) return false;
  const got = String((headers && headers[HEADER]) || '');
  if (!got || got.length !== want.length) return false;
  return crypto.timingSafeEqual(Buffer.from(got), Buffer.from(want));
}

// Полное правило админ-плоскости. mode: 'local' (по умолчанию в ноде) или 'token'.
export function adminAllowed(headers, {
  env = process.env,
  mode = String((env && env.AGT_ADMIN_MODE) || '') === 'token' ? 'token' : 'local',
  isLoopback = false,
  proxied = false,
} = {}) {
  if (adminTokenMatches(headers, env)) return true;
  return mode === 'local' && !!isLoopback && !proxied;
}
