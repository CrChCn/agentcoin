#!/usr/bin/env node
// sync-mirror.mjs — синхронизация репозитория в рабочую копию (зеркало) с
// проверкой расхождений. Источник правок — репозиторий; зеркало (например
// ../agentcoin-node/app) только копия, и расходиться с источником ему нельзя.
//
// Использование:
//   node scripts/sync-mirror.mjs --check --target ../agentcoin-node/app
//   node scripts/sync-mirror.mjs --apply --target ../agentcoin-node/app
//
//   --check (по умолчанию) — ничего не пишет, печатает расхождения и выходит
//                             с кодом 1, если зеркало отстало.
//   --apply               — копирует недостающие и различающиеся файлы.
//   --target DIR          — каталог зеркала (или env AGT_MIRROR_DIR).
//   --source DIR          — источник (по умолчанию корень репозитория).
//   --quiet               — только итоговые цифры, без списков.
//
// Чего скрипт не делает: не удаляет файлы, которых нет в источнике. Лишнее в
// зеркале печатается отдельным списком: это либо данные, либо локальные файлы,
// которые надо осознанно перенести в репозиторий, а не стереть синхронизацией.
// Каталоги данных (.git, data, keys-local, node_modules, архивы) не копируются
// и в расхождениях не участвуют.

import { createHash } from 'node:crypto'
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  readFileSync,
  readdirSync,
  statSync,
} from 'node:fs'
import { dirname, join, relative, resolve, sep } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

export const DEFAULT_EXCLUDES = [
  '.git',
  '.freebuff',
  'node_modules',
  'data',
  'data-*',
  'keys-local',
  'backup-*',
  '*.tgz',
]

const patternToRe = (pattern) =>
  new RegExp(`^${pattern.split('*').map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')).join('[^/]*')}$`)

export function isExcluded(relPath, excludes = DEFAULT_EXCLUDES) {
  if (!relPath) return false
  const segments = relPath.split(/[\\/]/)
  return segments.some((segment) => excludes.some((pattern) => patternToRe(pattern).test(segment)))
}

export function hashFile(filePath) {
  return createHash('sha256').update(readFileSync(filePath)).digest('hex')
}

/** Обход дерева: Map<относительный путь через "/", абсолютный путь>. */
export function walk(root, excludes = DEFAULT_EXCLUDES, rel = '') {
  const files = new Map()
  const entries = readdirSync(join(root, rel), { withFileTypes: true })
  for (const entry of entries) {
    const childRel = rel ? `${rel}/${entry.name}` : entry.name
    if (isExcluded(childRel, excludes)) continue
    if (entry.isDirectory()) {
      for (const [key, value] of walk(root, excludes, childRel)) files.set(key, value)
    } else if (entry.isFile()) {
      files.set(childRel, join(root, childRel))
    }
  }
  return files
}

/**
 * Сравнение источника с зеркалом. Ничего не пишет.
 * differ  — файл есть в обоих, содержимое разное;
 * missing — файл есть в источнике, в зеркале нет;
 * extra   — файл есть только в зеркале (не удаляется, только докладывается).
 */
export function planSync({ source, target, excludes = DEFAULT_EXCLUDES }) {
  const sourceFiles = walk(source, excludes)
  const targetFiles = walk(target, excludes)
  const plan = { same: [], differ: [], missing: [], extra: [] }

  for (const [rel, sourcePath] of sourceFiles) {
    const targetPath = targetFiles.get(rel)
    if (!targetPath) {
      plan.missing.push(rel)
      continue
    }
    const sameSize = statSync(sourcePath).size === statSync(targetPath).size
    if (sameSize && hashFile(sourcePath) === hashFile(targetPath)) plan.same.push(rel)
    else plan.differ.push(rel)
  }
  for (const rel of targetFiles.keys()) {
    if (!sourceFiles.has(rel)) plan.extra.push(rel)
  }

  plan.same.sort()
  plan.differ.sort()
  plan.missing.sort()
  plan.extra.sort()
  return plan
}

/** Копирует недостающее и различающееся. Возвращает число записанных файлов. */
export function applyPlan({ source, target, plan }) {
  const sourceFiles = walk(source)
  let written = 0
  for (const rel of [...plan.missing, ...plan.differ]) {
    const to = join(target, rel)
    mkdirSync(dirname(to), { recursive: true })
    copyFileSync(sourceFiles.get(rel), to)
    written += 1
  }
  return written
}

const LIST_LIMIT = 20

const printList = (title, items, quiet) => {
  if (!items.length) return
  console.log(`${title}: ${items.length}`)
  if (quiet) return
  for (const item of items.slice(0, LIST_LIMIT)) console.log(`  ${item.replace(/\//g, sep)}`)
  if (items.length > LIST_LIMIT) console.log(`  … и ещё ${items.length - LIST_LIMIT}`)
}

export function main(argv = process.argv.slice(2)) {
  const args = { mode: 'check', source: null, target: null, quiet: false }
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i]
    if (arg === '--apply') args.mode = 'apply'
    else if (arg === '--check') args.mode = 'check'
    else if (arg === '--quiet') args.quiet = true
    else if (arg === '--source') args.source = argv[++i]
    else if (arg === '--target') args.target = argv[++i]
    else if (arg === '--help' || arg === '-h') {
      console.log('node scripts/sync-mirror.mjs [--check|--apply] --target <зеркало> [--source <репозиторий>] [--quiet]')
      return 0
    } else {
      console.error(`неизвестный аргумент: ${arg}`)
      return 2
    }
  }

  const root = resolve(dirname(fileURLToPath(import.meta.url)), '..')
  const source = resolve(args.source || root)
  const target = resolve(args.target || process.env.AGT_MIRROR_DIR || '')
  if (!args.target && !process.env.AGT_MIRROR_DIR) {
    console.error('нужен --target <каталог зеркала> (или AGT_MIRROR_DIR)')
    return 2
  }
  if (source === target) {
    console.error('источник и зеркало — один каталог')
    return 2
  }
  if (target.startsWith(source + sep)) {
    console.error('зеркало не должно лежать внутри репозитория')
    return 2
  }
  if (!existsSync(source)) {
    console.error(`нет источника: ${source}`)
    return 2
  }
  if (!existsSync(target)) {
    console.error(`нет зеркала: ${target} (создайте каталог — скрипт не угадывает путь)`)
    return 2
  }

  const plan = planSync({ source, target })
  console.log(`источник: ${source}`)
  console.log(`зеркало:  ${target}`)
  console.log(`совпадает: ${plan.same.length} · различается: ${plan.differ.length} · нет в зеркале: ${plan.missing.length} · лишнее в зеркале: ${plan.extra.length}`)
  printList('РАСХОДИТСЯ (содержимое разное)', plan.differ, args.quiet)
  printList('НЕТ В ЗЕРКАЛЕ', plan.missing, args.quiet)
  printList('ЛИШНЕЕ В ЗЕРКАЛЕ (не удаляю — перенесите в репозиторий или удалите руками)', plan.extra, args.quiet)

  if (args.mode === 'apply') {
    const written = applyPlan({ source, target, plan })
    console.log(written ? `записано файлов: ${written}` : 'записывать нечего')
    return 0
  }

  if (plan.differ.length || plan.missing.length) {
    console.log('ИТОГ: зеркало отстало от репозитория — повторите с --apply')
    return 1
  }
  console.log('ИТОГ: зеркало совпадает с репозиторием (лишнее в зеркале — см. выше)')
  return 0
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  process.exitCode = main()
}
