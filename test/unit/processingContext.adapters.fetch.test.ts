/**
 * RED tests for Parsely A2 (#24): ollama/openai adapters and createLlmAdapter (split out: ollama.ts/openai.ts currently fail ts-jest type-check TS18046 `data` is unknown, so they cannot compile until implementation casts the response; see report).
 * ASSUMED PATHS: lambdas/processing/adapters/constants.ts exports MAX_INPUT_CHARS = 12000.
 *   LlmAdapter.modelId?: string (bedrock: the modelId arg; ollama/openai: the `model` arg;
 *   createLlmAdapter(): LLM_MODEL_ID or 'us.amazon.nova-lite-v1:0' for bedrock).
 *   parseJsonResponse sets `parsed` false on the no-JSON branch, true otherwise.
 * [RED] feature absent today. [GUARD] characterization of current behavior, passes today.
 * fetch and the Bedrock client are stubbed; nothing leaves the process.
 */
import { createOllamaAdapter } from '../../lambdas/processing/adapters/ollama'
import { createOpenAiAdapter } from '../../lambdas/processing/adapters/openai'
import { createLlmAdapter } from '../../lambdas/processing/adapters'

const PREFIX = 'Analyze this document and return a JSON object:\n\n'
// eslint-disable-next-line @typescript-eslint/no-require-imports
const maxChars = (): number => require('../../lambdas/processing/adapters/constants').MAX_INPUT_CHARS
const GOOD = { documentType: 'financial', subType: 'receipt', confidence: 'high', vendorName: 'acme' }

let fetchMock: jest.Mock
const realFetch = global.fetch
beforeEach(() => {
  fetchMock = jest.fn()
  ;(global as any).fetch = fetchMock
})
afterAll(() => {
  global.fetch = realFetch
})

describe('adapter modelId', () => {
  it('[RED] ollama adapter exposes its model', () => {
    expect((createOllamaAdapter('http://stub', 'model-o') as any).modelId).toBe('model-o')
  })
  it('[RED] openai adapter exposes its model', () => {
    expect((createOpenAiAdapter('http://stub', 'k', 'model-x') as any).modelId).toBe('model-x')
  })
  describe('createLlmAdapter', () => {
    const saved = { ...process.env }
    afterEach(() => {
      process.env = { ...saved }
    })
    it('[RED] bedrock default model id', () => {
      process.env.LLM_PROVIDER = 'bedrock'
      delete process.env.LLM_MODEL_ID
      expect((createLlmAdapter() as any).modelId).toBe('us.amazon.nova-lite-v1:0')
    })
    it('[RED] bedrock honours LLM_MODEL_ID', () => {
      process.env.LLM_PROVIDER = 'bedrock'
      process.env.LLM_MODEL_ID = 'custom-model'
      expect((createLlmAdapter() as any).modelId).toBe('custom-model')
    })
    it('[GUARD] none adapter still constructs and analyzes without throwing', async () => {
      process.env.LLM_PROVIDER = 'none'
      await expect(createLlmAdapter().analyze('t', 'p')).resolves.toBeDefined()
    })
  })
})

describe('ollama adapter: input cap and parsed', () => {
  const reply = (content?: string) => ({ json: async () => (content === undefined ? {} : { message: { content } }) })
  it('[GUARD] posts to /api/chat with system prompt and user text capped at 12000', async () => {
    fetchMock.mockResolvedValue(reply(JSON.stringify(GOOD)))
    await createOllamaAdapter('http://stub', 'mo').analyze('a'.repeat(12500), 'SYS')
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://stub/api/chat')
    const body = JSON.parse(init.body)
    expect(body.model).toBe('mo')
    expect(body.messages[0]).toEqual({ role: 'system', content: 'SYS' })
    expect(body.messages[1].content).toBe(PREFIX + 'a'.repeat(12000))
  })
  it('[RED] user text length is prefix + MAX_INPUT_CHARS at 12001 chars', async () => {
    fetchMock.mockResolvedValue(reply(JSON.stringify(GOOD)))
    await createOllamaAdapter('http://stub', 'mo').analyze('a'.repeat(maxChars() + 1), 'S')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).messages[1].content.length).toBe(PREFIX.length + maxChars())
  })
  it('[RED] parsed:true for JSON; parsed:false for prose; missing content defaults to "{}" => parsed:true', async () => {
    fetchMock.mockResolvedValueOnce(reply(JSON.stringify(GOOD)))
    expect(((await createOllamaAdapter('http://s', 'm').analyze('t', 's')) as any).parsed).toBe(true)
    fetchMock.mockResolvedValueOnce(reply('plain prose'))
    expect(((await createOllamaAdapter('http://s', 'm').analyze('t', 's')) as any).parsed).toBe(false)
    fetchMock.mockResolvedValueOnce(reply(undefined))
    expect(((await createOllamaAdapter('http://s', 'm').analyze('t', 's')) as any).parsed).toBe(true)
  })
})

describe('openai adapter: input cap and parsed', () => {
  const reply = (content?: string) => ({ json: async () => (content === undefined ? {} : { choices: [{ message: { content } }] }) })
  it('[GUARD] posts to /v1/chat/completions with bearer, max_tokens 512, user text capped at 12000', async () => {
    fetchMock.mockResolvedValue(reply(JSON.stringify(GOOD)))
    await createOpenAiAdapter('http://stub', 'KEY', 'mx').analyze('q'.repeat(13000), 'SYS')
    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('http://stub/v1/chat/completions')
    expect(init.headers.Authorization).toBe('Bearer KEY')
    const body = JSON.parse(init.body)
    expect(body).toMatchObject({ model: 'mx', temperature: 0, max_tokens: 512 })
    expect(body.messages[1].content).toBe(PREFIX + 'q'.repeat(12000))
  })
  it('[RED] user text length is prefix + MAX_INPUT_CHARS at 12001 chars', async () => {
    fetchMock.mockResolvedValue(reply(JSON.stringify(GOOD)))
    await createOpenAiAdapter('http://stub', 'K', 'mx').analyze('q'.repeat(maxChars() + 1), 'S')
    expect(JSON.parse(fetchMock.mock.calls[0][1].body).messages[1].content.length).toBe(PREFIX.length + maxChars())
  })
  it('[RED] parsed:true for JSON; parsed:false for prose', async () => {
    fetchMock.mockResolvedValueOnce(reply(JSON.stringify(GOOD)))
    expect(((await createOpenAiAdapter('http://s', 'k', 'm').analyze('t', 's')) as any).parsed).toBe(true)
    fetchMock.mockResolvedValueOnce(reply('no braces'))
    expect(((await createOpenAiAdapter('http://s', 'k', 'm').analyze('t', 's')) as any).parsed).toBe(false)
  })
})
