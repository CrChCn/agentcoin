// Тест scripts/sync-mirror.mjs: расхождения считаются, копирование чинит их,
// лишнее в зеркале не удаляется, служебные каталоги не участвуют.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, existsSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { execFileSync } from 'node:child_process'
import { fileURLToPath } from 'node:url'
import { dirname } from 'node:path'

import { isExcluded, planSync, applyPlan } from '../scripts/sync-mirror.mjs'

const HERE = dirname(fileURLToPath(import.meta.url))
const SCRIPT = join(HERE, '..', 'scripts', 'sync-mirror.mjs')

const setup = () => {
  const root = mkdtempSync(join(tmpdir(), 'sync-mirror-'))
  const source = join(root, 'repo')
  const target = join(root, 'mirror')
  mkdirSync(join(source, 'site'), { recursive: true })
  mkdirSync(join(source, 'data'), { recursive: true })
  mkdirSync(join(target, 'site'), { recursive: true })
  writeFileSync(join(source, 'node.mjs'), 'export const version = 2\n')
  writeFileSync(join(source, 'site', 'index.html'), '<h1>v2</h1>\n')
  writeFileSync(join(source, 'data', 'chain.json'), '{"height":1}\n')
  return { root, source, target }
}

const put = (path, body) => {
  mkdirSync(dirname(path), { recursive: true })
  writeFileSync(path, body)
}

test('одинаковые деревья — расхождений нет', () => {
  const { source, target } = setup()
  put(join(target, 'node.mjs'), 'export const version = 2\n')
  put(join(target, 'site', 'index.html'), '<h1>v2</h1>\n')
  const plan = planSync({ source, target })
  assert.deepEqual(plan.differ, [])
  assert.deepEqual(plan.missing, [])
  assert.deepEqual(plan.extra, [])
  assert.equal(plan.same.length, 2)
})

test('старое содержимое и отсутствующий файл попадают в расхождения', () => {
  const { source, target } = setup()
  put(join(target, 'node.mjs'), 'export const version = 1\n')
  const plan = planSync({ source, target })
  assert.deepEqual(plan.differ, ['node.mjs'])
  assert.deepEqual(plan.missing, ['site/index.html'])
})

test('каталоги данных не копируются и не считаются расхождением', () => {
  const { source, target } = setup()
  put(join(target, 'node.mjs'), 'export const version = 2\n')
  put(join(target, 'site', 'index.html'), '<h1>v2</h1>\n')
  const plan = planSync({ source, target })
  assert.deepEqual(plan.missing, [], 'data/ не должен попасть в план')
  assert.ok(!plan.extra.includes('data/chain.json'))
  assert.ok(!plan.same.includes('data/chain.json'))
})

test('лишнее в зеркале докладывается и не удаляется', () => {
  const { source, target } = setup()
  put(join(target, 'node.mjs'), 'export const version = 2\n')
  put(join(target, 'site', 'index.html'), '<h1>v2</h1>\n')
  put(join(target, 'local-only.txt'), 'локальный файл\n')
  const plan = planSync({ source, target })
  assert.deepEqual(plan.extra, ['local-only.txt'])
  applyPlan({ source, target, plan })
  assert.ok(existsSync(join(target, 'local-only.txt')), 'синхронизация не должна удалять лишнее')
})

test('applyPlan переносит содержимое и добивает отсутствующее', () => {
  const { source, target } = setup()
  put(join(target, 'node.mjs'), 'export const version = 1\n')
  const plan = planSync({ source, target })
  const written = applyPlan({ source, target, plan })
  assert.equal(written, 2)
  assert.equal(readFileSync(join(target, 'node.mjs'), 'utf8'), 'export const version = 2\n')
  assert.equal(readFileSync(join(target, 'site', 'index.html'), 'utf8'), '<h1>v2</h1>\n')
  assert.deepEqual(planSync({ source, target }).differ, [])
})

test('исключения матчатся по имени сегмента пути', () => {
  assert.ok(isExcluded('data/chain.json'))
  assert.ok(isExcluded('keys-local/key.pem'))
  assert.ok(isExcluded('src.tgz'))
  assert.ok(isExcluded('backup-us1sync-20261022/node.mjs'))
  assert.ok(!isExcluded('node.mjs'))
  assert.ok(!isExcluded('site/index.html'))
  assert.ok(!isExcluded('docs/data.md'))
})

test('CLI: --check на отставшем зеркале выходит с кодом 1, --apply — с 0', () => {
  const { source, target } = setup()
  put(join(target, 'node.mjs'), 'export const version = 1\n')
  const run = (args) => {
    try {
      execFileSync(process.execPath, [SCRIPT, ...args], { stdio: 'pipe' })
      return 0
    } catch (error) {
      return error.status
    }
  }
  assert.equal(run(['--check', '--source', source, '--target', target, '--quiet']), 1)
  assert.equal(run(['--apply', '--source', source, '--target', target, '--quiet']), 0)
  assert.equal(run(['--check', '--source', source, '--target', target, '--quiet']), 0)
})

test('CLI: без --target не угадывает и выходит с кодом 2', () => {
  const { source } = setup()
  let status = 0
  try {
    execFileSync(process.execPath, [SCRIPT, '--check', '--source', source], {
      stdio: 'pipe',
      env: { ...process.env, AGT_MIRROR_DIR: '' },
    })
  } catch (error) {
    status = error.status
  }
  assert.equal(status, 2)
})
