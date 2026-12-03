import test from 'node:test';
import assert from 'node:assert/strict';
import { createIdentityBudget } from '../identity-budget.mjs';

test('лимит на IP: 30 паспортов, 31-й отказ', () => {
  let t = 1_800_000_000_000;
  const b = createIdentityBudget({ perIp: 3, global: 100, now: () => t });
  assert.equal(b.allow('198.51.100.1').ok, true);
  assert.equal(b.allow('198.51.100.1').ok, true);
  assert.equal(b.allow('198.51.100.1').ok, true);
  const denied = b.allow('198.51.100.1');
  assert.equal(denied.ok, false);
  assert.equal(denied.reason, 'ip_daily_cap');
  assert.ok(denied.retryAfterSec > 0);
  // Чужой IP не страдает.
  assert.equal(b.allow('198.51.100.2').ok, true);
});

test('сброс через сутки и общий потолок ноды', () => {
  let t = 1_800_000_000_000;
  const b = createIdentityBudget({ perIp: 2, global: 3, now: () => t });
  assert.equal(b.allow('203.0.113.1').ok, true);
  assert.equal(b.allow('203.0.113.1').ok, true);
  assert.equal(b.allow('203.0.113.2').ok, true);
  const cap = b.allow('203.0.113.3');
  assert.equal(cap.ok, false);
  assert.equal(cap.reason, 'global_daily_cap');
  t += 24 * 3600 * 1000 + 1;
  assert.equal(b.allow('203.0.113.3').ok, true);
  assert.equal(b.stats().global, 1);
});

test('IPv6-подсеть — один bucket (передаётся уже сжатой)', () => {
  const b = createIdentityBudget({ perIp: 1, global: 10 });
  assert.equal(b.allow('2001:db8:1:2::/64').ok, true);
  assert.equal(b.allow('2001:db8:1:2::/64').ok, false);
  assert.equal(b.allow('2001:db8:1:3::/64').ok, true);
});
