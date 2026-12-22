import * as fs from 'fs'
import * as path from 'path'

export interface ManifestLabels {
  documentType: string
  vendorName: string
  documentDate: string
  amounts: string[]
  invoiceNumber?: string
}

export interface ManifestEntry {
  id: string
  file: string
  labels: ManifestLabels
  tenantAlias: string
  labeledAt: string
}

export interface ManifestError {
  line: number
  message: string
}

export interface ManifestResult {
  ok: boolean
  errors: ManifestError[]
  entries: ManifestEntry[]
}

export interface ValidateOptions {
  baseDir: string
  fileExists?: (absPath: string) => boolean
}

const TOP_KEYS = ['id', 'file', 'labels', 'tenantAlias', 'labeledAt']
const REQUIRED_LABELS = ['documentType', 'vendorName', 'documentDate', 'amounts']
const LABEL_KEYS = [...REQUIRED_LABELS, 'invoiceNumber']
const DATE = /^\d{4}-\d{2}-\d{2}$/

type Obj = Record<string, unknown>

const isObject = (v: unknown): v is Obj => typeof v === 'object' && v !== null && !Array.isArray(v)
export const isText = (v: unknown): v is string => typeof v === 'string' && v.trim() !== ''
/** A real calendar date in YYYY-MM-DD form (2026-02-31 is rejected). */
export const isDate = (v: unknown): v is string => {
  if (typeof v !== 'string' || !DATE.test(v)) return false
  const parsed = new Date(`${v}T00:00:00Z`)
  return !Number.isNaN(parsed.getTime()) && parsed.toISOString().slice(0, 10) === v
}
const isTimestamp = (v: unknown): boolean => typeof v === 'string' && !Number.isNaN(Date.parse(v))

const keyProblems = (obj: Obj, allowed: string[], required: string[], scope: string): string[] => [
  ...Object.keys(obj)
    .filter((k) => !allowed.includes(k))
    .map((k) => `unknown field ${scope}${k}`),
  ...required.filter((k) => !Object.hasOwn(obj, k)).map((k) => `missing field ${scope}${k}`),
]

const isSafeRelativePath = (file: string): boolean =>
  file !== '' &&
  !file.endsWith('/') &&
  !file.includes('\\') &&
  !file.startsWith('/') &&
  !/^[A-Za-z]:/.test(file) &&
  !file.split('/').includes('..')

const labelProblems = (labels: Obj): string[] => {
  const problems = keyProblems(labels, LABEL_KEYS, REQUIRED_LABELS, 'labels.')
  const check = (key: string, ok: boolean, what: string) => {
    if (Object.hasOwn(labels, key) && !ok) problems.push(`invalid type for labels.${key}: expected ${what}`)
  }
  check('documentType', isText(labels.documentType), 'non-empty string')
  check('vendorName', isText(labels.vendorName), 'non-empty string')
  check('documentDate', isDate(labels.documentDate), 'date YYYY-MM-DD')
  check('amounts', Array.isArray(labels.amounts) && labels.amounts.every((a) => typeof a === 'string'), 'array of strings')
  check('invoiceNumber', labels.invoiceNumber === undefined || isText(labels.invoiceNumber), 'non-empty string')
  return problems
}

const entryProblems = (obj: Obj, baseDir: string, fileExists: (p: string) => boolean): string[] => {
  const problems = keyProblems(obj, TOP_KEYS, TOP_KEYS, '')
  for (const key of ['id', 'tenantAlias']) {
    if (Object.hasOwn(obj, key) && !isText(obj[key])) problems.push(`invalid type for ${key}: expected non-empty string`)
  }
  if (Object.hasOwn(obj, 'labeledAt') && !isTimestamp(obj.labeledAt)) {
    problems.push('invalid type for labeledAt: expected ISO timestamp')
  }
  if (Object.hasOwn(obj, 'labels')) {
    problems.push(...(isObject(obj.labels) ? labelProblems(obj.labels) : ['invalid type for labels: expected object']))
  }
  if (Object.hasOwn(obj, 'file')) {
    const file = obj.file
    if (typeof file !== 'string' || !isSafeRelativePath(file)) problems.push('invalid file path: must be relative and inside the set')
    else if (!fileExists(path.resolve(baseDir, file))) problems.push(`file not found: ${file}`)
  }
  return problems
}

const parseLine = (raw: unknown): { value?: Obj; error?: string } => {
  if (typeof raw !== 'string') return { error: 'invalid type: line is not a string' }
  try {
    const value: unknown = JSON.parse(raw)
    return isObject(value) ? { value } : { error: 'invalid json: line is not an object' }
  } catch {
    return { error: 'invalid json' }
  }
}

export const validateManifest = (input: string | string[], opts: ValidateOptions): ManifestResult => {
  const fileExists = opts.fileExists ?? fs.existsSync
  const lines = typeof input === 'string' ? input.split('\n') : input
  const errors: ManifestError[] = []
  const entries: ManifestEntry[] = []
  const seen = new Set<string>()

  lines.forEach((raw, index) => {
    const line = index + 1
    if (typeof raw === 'string' && raw.trim() === '') return
    const { value, error } = parseLine(raw)
    const problems = value ? entryProblems(value, opts.baseDir, fileExists) : [error as string]
    if (value && typeof value.id === 'string' && seen.has(value.id)) problems.push(`duplicate id ${value.id}`)
    if (value && typeof value.id === 'string') seen.add(value.id)
    if (problems.length) errors.push(...problems.map((message) => ({ line, message })))
    else entries.push(value as unknown as ManifestEntry)
  })

  if (entries.length === 0 && errors.length === 0) errors.push({ line: 0, message: 'manifest is empty' })
  return { ok: errors.length === 0, errors, entries }
}
