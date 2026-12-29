// nuxt-auth-utils' two WebAuthn handlers as the tests need them: the same calls to
// the layer's callbacks, in the same order, around the real @simplewebauthn/server.
// The originals need Nitro's runtime config, which the workerd pool does not have.

import {
  generateAuthenticationOptions,
  generateRegistrationOptions,
  verifyAuthenticationResponse,
  verifyRegistrationResponse,
} from '@simplewebauthn/server'

import { credentialsBase64url, credentialsFromBase64url } from '../../shared/utils/credentials-kdf'

export const ORIGIN = 'https://app.example'
export const RP_ID = 'app.example'

// eslint-disable-next-line @typescript-eslint/no-explicit-any -- the callbacks are nuxt-auth-utils' own shapes
type Callbacks = Record<string, (...args: any[]) => any>
export interface TestEvent {
  body: Record<string, any>
  context: Record<string, unknown>
}

let attempts = 0

async function guarded(options: Callbacks, event: TestEvent, work: () => Promise<unknown>) {
  try {
    return await work()
  } catch (error) {
    return options.onError!(event, error)
  }
}

export const authenticateHandler = (options: Callbacks) => async (event: TestEvent) => {
  const extra = (await options.getOptions?.(event)) ?? {}
  return guarded(options, event, async () => {
    const { body } = event
    if (!body.verify) {
      const requestOptions = await generateAuthenticationOptions({ rpID: RP_ID, ...extra })
      const attemptId = `attempt-${++attempts}`
      await options.storeChallenge!(event, requestOptions.challenge, attemptId)
      return { requestOptions, attemptId }
    }
    const expectedChallenge = await options.getChallenge!(event, body.attemptId)
    const credential = await options.getCredential!(event, body.response.id)
    const { verified, authenticationInfo } = await verifyAuthenticationResponse({
      response: body.response,
      expectedChallenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
      requireUserVerification: false,
      credential: { ...credential, publicKey: credentialsFromBase64url(credential.publicKey) },
    })
    if (!verified) throw new Error('not verified')
    await options.onSuccess!(event, { credential, authenticationInfo })
    return { verified }
  })
}

export const registerHandler = (options: Callbacks) => async (event: TestEvent) => {
  const { body } = event
  const user = await options.validateUser!(body.user, event)
  return guarded(options, event, async () => {
    if (!body.verify) {
      const creationOptions = await generateRegistrationOptions({
        rpID: RP_ID,
        rpName: 'App',
        userName: user.userName,
        excludeCredentials: await options.excludeCredentials?.(event),
      })
      const attemptId = `attempt-${++attempts}`
      await options.storeChallenge!(event, creationOptions.challenge, attemptId)
      return { creationOptions, attemptId }
    }
    const expectedChallenge = await options.getChallenge!(event, body.attemptId)
    const { verified, registrationInfo } = await verifyRegistrationResponse({
      response: body.response,
      expectedChallenge,
      expectedOrigin: ORIGIN,
      expectedRPID: RP_ID,
      requireUserVerification: false,
    })
    if (!verified || !registrationInfo) throw new Error('not verified')
    await options.onSuccess!(event, {
      user,
      credential: {
        id: registrationInfo.credential.id,
        publicKey: credentialsBase64url(registrationInfo.credential.publicKey),
        counter: registrationInfo.credential.counter,
        backedUp: registrationInfo.credentialBackedUp,
        transports: registrationInfo.credential.transports,
        aaguid: registrationInfo.aaguid,
      },
    })
    return { verified }
  })
}
