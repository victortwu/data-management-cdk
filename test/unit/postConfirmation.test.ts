/**
 * Handler unit test — PostConfirmation tenant provisioning guard (data-management-cdk#8).
 * Only PostConfirmation_ConfirmSignUp may provision a tenant; password resets are a
 * no-op. custom:tenantId is NOT trusted as a skip signal (client-writable attribute).
 */
import { DynamoDBDocumentClient, BatchWriteCommand } from '@aws-sdk/lib-dynamodb'
import {
  CognitoIdentityProviderClient,
  AdminUpdateUserAttributesCommand,
} from '@aws-sdk/client-cognito-identity-provider'
import { mockClient } from 'aws-sdk-client-mock'

process.env.CONFIG_TABLE = 'config-table'

import { handler } from '../../lambdas/post-confirmation'

const ddbMock = mockClient(DynamoDBDocumentClient)
const cognitoMock = mockClient(CognitoIdentityProviderClient)

const makeEvent = (triggerSource: string, userAttributes: Record<string, string> = {}) =>
  ({
    triggerSource,
    userPoolId: 'pool',
    userName: 'user',
    request: { userAttributes: { sub: 'sub-1', ...userAttributes } },
    response: {},
  }) as any

const run = (event: any) => (handler as any)(event, {} as any, () => undefined)

beforeEach(() => {
  ddbMock.reset()
  cognitoMock.reset()
})

describe('post-confirmation handler', () => {
  it('provisions a tenant on ConfirmSignUp', async () => {
    const event = makeEvent('PostConfirmation_ConfirmSignUp')

    const result = await run(event)

    expect(result).toBe(event)
    expect(ddbMock.commandCalls(BatchWriteCommand).length).toBeGreaterThan(0)
    const update = cognitoMock.commandCalls(AdminUpdateUserAttributesCommand)
    expect(update).toHaveLength(1)
    expect(update[0].args[0].input.UserAttributes?.[0]).toMatchObject({
      Name: 'custom:tenantId',
      Value: expect.stringMatching(/^t_/),
    })
  })

  it('is a no-op on ConfirmForgotPassword', async () => {
    const event = makeEvent('PostConfirmation_ConfirmForgotPassword')

    const result = await run(event)

    expect(result).toBe(event)
    expect(ddbMock.commandCalls(BatchWriteCommand)).toHaveLength(0)
    expect(cognitoMock.commandCalls(AdminUpdateUserAttributesCommand)).toHaveLength(0)
  })
})
