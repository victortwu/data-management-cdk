import * as fs from 'fs'
import * as path from 'path'
import { parseArgs } from 'util'
import { validateManifest } from './manifest'
import { runEval } from './harness'
import { formatSummary } from './report'

const USAGE = `Usage: npm run eval:parsely -- --set <dir> [--out report.json]

Runs every manifest entry in <dir> through the real processing handler against the Beta
stack and scores the emitted DocumentProcessed events. Beta only.

Options:
  --set <dir>    Eval set directory (manifest.jsonl and files/). Required.
  --out <file>   Write the JSON report to this file.
  --help         Show this message.

Environment (all required for a run):
  PARSELY_STAGE   Must be exactly "Beta".
  DOCUMENT_TABLE  Beta documents table name.
  CONFIG_TABLE    Beta config table name.
  LLM_PROVIDER, LLM_MODEL_ID, ...  The adapter settings the handler already reads.`

const fail = (message: string): never => {
  console.error(`${message}\n\n${USAGE}`)
  return process.exit(2)
}

const main = async (): Promise<void> => {
  const { values } = parseArgs({ options: { set: { type: 'string' }, out: { type: 'string' }, help: { type: 'boolean' } } })
  if (values.help) return console.log(USAGE)
  if (!values.set) return fail('Missing --set')
  const setDir = path.resolve(values.set)
  if (!fs.existsSync(setDir)) return fail(`Eval set directory does not exist: ${setDir}`)

  const manifest = validateManifest(fs.readFileSync(path.join(setDir, 'manifest.jsonl'), 'utf8'), { baseDir: setDir })
  if (!manifest.ok) return fail(`Invalid manifest:\n${manifest.errors.map((e) => `line ${e.line}: ${e.message}`).join('\n')}`)

  const { report } = await runEval({
    entries: manifest.entries,
    baseDir: setDir,
    target: {
      stage: process.env.PARSELY_STAGE,
      documentTable: process.env.DOCUMENT_TABLE,
      configTable: process.env.CONFIG_TABLE,
      profile: process.env.AWS_PROFILE,
    },
    meta: { setDir, startedAt: new Date().toISOString(), modelId: process.env.LLM_MODEL_ID },
  })
  if (values.out) fs.writeFileSync(values.out, `${JSON.stringify(report, null, 2)}\n`)
  console.log(formatSummary(report))
}

main().catch((error: Error) => {
  console.error(error.message)
  process.exit(1)
})
