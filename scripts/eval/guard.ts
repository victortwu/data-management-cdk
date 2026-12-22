export interface TargetEnv {
  stage?: unknown
  documentTable?: unknown
  configTable?: unknown
  profile?: unknown
  [k: string]: unknown
}

const isBetaTable = (name: unknown): boolean =>
  typeof name === 'string' && name.includes('Beta') && !/prod/i.test(name)

/** Refuses unless the stage is exactly `Beta` and both table names are Beta tables. The AWS profile is ignored. */
export const assertBetaTarget = (env: TargetEnv): void => {
  if (env.stage !== 'Beta') throw new Error('Refusing to run: stage must be exactly "Beta"')
  if (!isBetaTable(env.documentTable) || !isBetaTable(env.configTable)) {
    throw new Error('Refusing to run: document and config table names must contain "Beta" and must not name Prod')
  }
}
