const https = require('https');
const { EventEmitter } = require('events');
const { claimE2EEKey, callCloudFunction } = require('../src/config');

describe('Agent one-click E2EE bootstrap client', () => {
  const credentials = {
    agent_im_user_id: 'agent-a',
    renew_token: 'renew-a',
    tcb_env: 'env-a',
  };

  test('claims the exact generation with existing Agent credentials', async () => {
    const callCloudFunction = jest.fn().mockResolvedValue({
      code: 'OK',
      data: {
        generation_id: '123e4567-e89b-42d3-a456-426614174000',
        key_seed: 'CC-ABCDEFGHIJKLMNOPQRSTUVWX23456789',
        expires_at: '2099-01-01T00:00:00.000Z',
      },
    });
    await expect(claimE2EEKey(
      '123e4567-e89b-42d3-a456-426614174000',
      'client-a',
      { credentials, callCloudFunction }
    )).resolves.toMatchObject({
      generationID: '123e4567-e89b-42d3-a456-426614174000',
      keySeed: 'CC-ABCDEFGHIJKLMNOPQRSTUVWX23456789',
    });
    expect(callCloudFunction).toHaveBeenCalledWith('claimE2EEKey', {
      agent_im_user_id: 'agent-a',
      renew_token: 'renew-a',
      generation_id: '123e4567-e89b-42d3-a456-426614174000',
      client_id: 'client-a',
    }, 'env-a');
  });

  test('rejects missing credentials and mismatched cloud generations', async () => {
    const validGeneration = '123e4567-e89b-42d3-a456-426614174000';
    await expect(claimE2EEKey(validGeneration, 'client-a', { credentials: {} }))
      .rejects.toMatchObject({ code: 'E2EE_AGENT_CREDENTIALS_MISSING' });
    await expect(claimE2EEKey(validGeneration, 'client-a', {
      credentials,
      callCloudFunction: jest.fn().mockResolvedValue({
        code: 'OK',
        data: {
          generation_id: '223e4567-e89b-42d3-a456-426614174000',
          key_seed: 'CC-ABCDEFGHIJKLMNOPQRSTUVWX23456789',
          expires_at: '2099-01-01T00:00:00.000Z',
        },
      }),
    })).rejects.toMatchObject({ code: 'E2EE_BOOTSTRAP_INVALID_RESPONSE' });
  });

  test('does not expose a seed supplied in an invalid structured response', async () => {
    const fakeSeed = 'CC-ZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZZ';
    const error = await claimE2EEKey(
      '123e4567-e89b-42d3-a456-426614174000',
      'client-a',
      {
        credentials,
        callCloudFunction: jest.fn().mockResolvedValue({
          code: 'TEMPORARY_ERROR',
          message: `internal payload ${fakeSeed}`,
        }),
      }
    ).catch(cause => cause);

    expect(error.code).toBe('TEMPORARY_ERROR');
    expect(error.message).toBe('E2EE key claim failed');
    expect(JSON.stringify(error)).not.toContain(fakeSeed);
  });

  test('does not include a malformed cloud response body in its error', async () => {
    const fakeSeed = 'CC-YYYYYYYYYYYYYYYYYYYYYYYYYYYYYYYY';
    const requestSpy = jest.spyOn(https, 'request').mockImplementation((_options, callback) => {
      const request = new EventEmitter();
      request.setTimeout = jest.fn();
      request.write = jest.fn();
      request.destroy = jest.fn();
      request.end = () => {
        const response = new EventEmitter();
        response.statusCode = 502;
        callback(response);
        process.nextTick(() => {
          response.emit('data', `{"key_seed":"${fakeSeed}"`);
          response.emit('end');
        });
      };
      return request;
    });

    try {
      const error = await callCloudFunction('claimE2EEKey', {}, 'test-env')
        .catch(cause => cause);
      expect(error).toMatchObject({
        code: 'CLOUD_RESPONSE_INVALID',
        message: 'Invalid cloud response',
        httpStatus: 502,
      });
      expect(error.responseBytes).toBeGreaterThan(0);
      expect(`${error.message} ${JSON.stringify(error)}`).not.toContain(fakeSeed);
    } finally {
      requestSpy.mockRestore();
    }
  });
});
