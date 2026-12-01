import { createHash } from 'crypto';
import axios from 'axios';
import { IdentityProviderService } from './identity-provider.service';
import { getRetryAfterMsFromHeaders, getExponentialBackoffMs } from '../../helpers/retry.helper';
import * as miscHelper from '../../helpers/misc.helper';

describe('Identity provider reliability (isolated)', () => {
  let sut: IdentityProviderService;
  let cache: any;
  let cacheService: any;
  beforeEach(() => {
    // Global Jest setup preloads the service, so spy on its existing helper module.
    jest.spyOn(miscHelper, 'sleep').mockResolvedValue(undefined);
    cache = {
      getMany: jest.fn().mockResolvedValue([{ identityId: 'id', displayName: 'Stale' }]),
      deleteMany: jest.fn().mockResolvedValue(undefined),
      delete: jest.fn().mockResolvedValue(undefined),
      setMany: jest.fn().mockResolvedValue(undefined)
    };
    cacheService = {
      get: () => cache,
      getIdentityEmailGuards: jest.fn().mockResolvedValue(new Map()),
      beginIdentityEmailUpdate: jest.fn().mockResolvedValue({ identityId: 'id', value: 'writing', previous: null }),
      finishIdentityEmailUpdate: jest.fn().mockResolvedValue(true)
    };
    sut = new IdentityProviderService(cacheService as any, { log: jest.fn(), error: jest.fn() } as any, {} as any);
    jest.spyOn<any, any>(sut, 'verifyAccessToken').mockResolvedValue(undefined);
    jest.spyOn(axios, 'patch').mockResolvedValue({ status: 204 });
  });
  afterEach(() => {
    jest.restoreAllMocks();
    jest.clearAllMocks();
  });

  it('bypasses stale Redis values even when invalidation silently fails', async () => {
    jest
      .spyOn<any, any>(sut, 'getUsersListFromB2C')
      .mockResolvedValue({ users: [{ identityId: 'id', displayName: 'Fresh' }], failedIdentityIds: [] });
    expect(await sut.getUsersList(['id'], true)).toEqual([{ identityId: 'id', displayName: 'Fresh' }]);
    expect(cache.getMany).not.toHaveBeenCalled();
  });
  it.each([true, false])('confirms mapped accountEnabled=%s', async accountEnabled => {
    jest.spyOn(sut, 'getUserInfo').mockResolvedValue({ isActive: accountEnabled } as any);
    await expect(sut.updateUser('id', { accountEnabled })).resolves.toBeUndefined();
    expect(sut.getUserInfo).toHaveBeenCalledTimes(1);
  });
  it('allows acknowledged profile names without reading or caching submitted names', async () => {
    const read = jest.spyOn(sut, 'getUserInfo');
    await expect(
      sut.updateUser('id', { givenName: 'New', surname: 'Name', displayName: 'New Name' }, { confirmNames: false })
    ).resolves.toBeUndefined();
    expect(read).not.toHaveBeenCalled();
    expect(cache.delete).toHaveBeenCalledWith('id');
    expect(cache.setMany).not.toHaveBeenCalled();
  });
  it.each(['07123456789', null])(
    'allows an acknowledged contact phone %s without reading or caching submitted values',
    async mobilePhone => {
      const read = jest.spyOn(sut, 'getUserInfo');
      await expect(
        sut.updateUser('id', { givenName: 'New', mobilePhone }, { confirmNames: false, confirmMobilePhone: false })
      ).resolves.toBeUndefined();
      expect(read).not.toHaveBeenCalled();
      expect(cache.delete).toHaveBeenCalledWith('id');
      expect(cache.setMany).not.toHaveBeenCalled();
      expect(axios.patch).toHaveBeenCalledWith(
        'https://graph.microsoft.com/v1.0/users/id',
        { givenName: 'New', mobilePhone },
        expect.any(Object)
      );
    }
  );
  it('still confirms names when only contact phone confirmation is disabled', async () => {
    jest.spyOn(sut, 'getUserInfo').mockResolvedValue({ givenName: 'Old', mobilePhone: 'old' } as any);
    await expect(
      sut.updateUser('id', { givenName: 'New', mobilePhone: 'new' }, { confirmMobilePhone: false })
    ).rejects.toThrow();
    expect(sut.getUserInfo).toHaveBeenCalledTimes(70);
  });
  it('still confirms account status with acknowledged names and contact phone', async () => {
    jest.spyOn(sut, 'getUserInfo').mockResolvedValue({ isActive: false, givenName: 'Old' } as any);
    await expect(
      sut.updateUser(
        'id',
        { givenName: 'New', mobilePhone: 'new', accountEnabled: true },
        { confirmNames: false, confirmMobilePhone: false }
      )
    ).rejects.toThrow();
    expect(sut.getUserInfo).toHaveBeenCalledTimes(70);
  });
  it.each([60000, 1, 0])('scales parsed Retry-After %s using ceiling', async retryAfterMs => {
    await (sut as any).waitForB2CRetry({ retryAfterMs, status: 429 }, 0, {
      startedAt: Date.now(),
      policy: { maxRetries: 3, maxDurationMs: 200000 }
    });
    expect(miscHelper.sleep).toHaveBeenCalledWith(Math.ceil(retryAfterMs / 10));
  });
  it('keeps name confirmation as the default for legacy/queued callers', async () => {
    jest.spyOn(sut, 'getUserInfo').mockResolvedValue({ givenName: 'Old' } as any);
    await expect(sut.updateUser('id', { givenName: 'New' })).rejects.toThrow();
    expect(sut.getUserInfo).toHaveBeenCalledTimes(70);
  });
  it('confirms mobile while allowing names to remain stale', async () => {
    jest.spyOn(sut, 'getUserInfo').mockResolvedValue({ givenName: 'Old', mobilePhone: null } as any);
    await expect(
      sut.updateUser('id', { givenName: 'New', mobilePhone: null }, { confirmNames: false })
    ).resolves.toBeUndefined();
    expect(sut.getUserInfo).toHaveBeenCalledTimes(1);
  });
  it('rejects an unconfirmed mobile update with optimistic names', async () => {
    jest.spyOn(sut, 'getUserInfo').mockResolvedValue({ mobilePhone: 'old' } as any);
    await expect(
      sut.updateUser('id', { givenName: 'New', mobilePhone: 'new' }, { confirmNames: false })
    ).rejects.toThrow();
  });
  it('does not mask a rejected Graph PATCH', async () => {
    jest.spyOn(axios, 'patch').mockRejectedValue({ response: { status: 503 } });
    const read = jest.spyOn(sut, 'getUserInfo');
    await expect(
      sut.updateUser('id', { givenName: 'New', mobilePhone: 'new' }, { confirmNames: false, confirmMobilePhone: false })
    ).rejects.toThrow();
    expect(read).not.toHaveBeenCalled();
  });
  it.each(['60', new Date(Date.now() + 60000).toUTCString(), 'invalid', undefined])(
    'parses and scales header %s or retains fallback backoff',
    async header => {
      const parsed = getRetryAfterMsFromHeaders({ 'Retry-After': header });
      await (sut as any).waitForB2CRetry({ retryAfterMs: parsed, status: 429 }, 0, {
        startedAt: Date.now(),
        policy: { maxRetries: 3 }
      });
      if (parsed !== undefined) expect(miscHelper.sleep).toHaveBeenCalledWith(Math.ceil(parsed / 10));
      else expect(miscHelper.sleep).toHaveBeenCalledWith(getExponentialBackoffMs(1, 15000));
    }
  );
  it('selects the largest subresponse header before scaling, retaining successes', async () => {
    const result = (sut as any).processB2CBatchResponses(
      ['ok', 'a', 'b'],
      [
        { id: 'ok', status: 200, body: { id: 'ok', displayName: 'User' } },
        { id: 'a', status: 429, headers: { 'Retry-After': '10' } },
        { id: 'b', status: 503, headers: { 'Retry-After': '60' } }
      ]
    );
    expect(result.retryAfterMs).toBe(60000);
    expect(result.users).toHaveLength(1);
    expect(result.retryUserIds).toEqual(['a', 'b']);
    await (sut as any).waitForB2CRetry({ retryAfterMs: result.retryAfterMs }, 0, {
      startedAt: Date.now(),
      policy: { maxRetries: 3 }
    });
    expect(miscHelper.sleep).toHaveBeenCalledWith(6000);
  });
  it('retains retry exhaustion and elapsed budget checks', async () => {
    expect(
      await (sut as any).waitForB2CRetry({ retryAfterMs: 60000 }, 3, {
        startedAt: Date.now(),
        policy: { maxRetries: 3 }
      })
    ).toBe(false);
    expect(
      await (sut as any).waitForB2CRetry({ retryAfterMs: 60000 }, 0, {
        startedAt: Date.now() - 200000,
        policy: { maxRetries: 3, maxDurationMs: 200000 }
      })
    ).toBe(false);
    expect(miscHelper.sleep).not.toHaveBeenCalled();
  });
  it.each([true, false])('retries stale account status until accountEnabled=%s is visible', async accountEnabled => {
    jest
      .spyOn(sut, 'getUserInfo')
      .mockResolvedValueOnce({ isActive: !accountEnabled } as any)
      .mockResolvedValueOnce({ isActive: accountEnabled } as any);
    await expect(sut.updateUser('id', { accountEnabled })).resolves.toBeUndefined();
    expect(sut.getUserInfo).toHaveBeenCalledTimes(2);
    expect(cache.delete).toHaveBeenCalledWith('id');
  });
  it('retains the one-hour fallback cap for later bulk retries', async () => {
    const retryState = { startedAt: Date.now(), policy: { maxRetries: 50 } };
    expect(await (sut as any).waitForB2CRetry({ status: 429 }, 11, retryState)).toBe(true);
    expect(miscHelper.sleep).toHaveBeenLastCalledWith(3600000);
    expect(await (sut as any).waitForB2CRetry({ status: 429 }, 49, retryState)).toBe(true);
    expect(miscHelper.sleep).toHaveBeenLastCalledWith(3600000);
    expect(await (sut as any).waitForB2CRetry({ status: 429 }, 50, retryState)).toBe(false);
    expect(miscHelper.sleep).toHaveBeenCalledTimes(2);
  });
  describe('email freshness after acknowledged updates', () => {
    it('records a shared guard before changing Graph', async () => {
      const order: string[] = [];
      cacheService.beginIdentityEmailUpdate.mockImplementation(async () => {
        order.push('guard');
        return { identityId: 'id', value: 'writing', previous: null };
      });
      jest.spyOn(axios, 'patch').mockImplementation(async () => {
        order.push('patch');
        return { status: 204 } as any;
      });
      jest.spyOn(axios, 'get').mockResolvedValue({ data: { id: 'id', identities: [] } } as any);
      await sut.updateUserEmail('id', 'new@example.test');
      expect(order.slice(0, 2)).toEqual(['guard', 'patch']);
      expect(cacheService.finishIdentityEmailUpdate).toHaveBeenCalledWith(expect.anything());
    });

    it('does not send a Graph PATCH when the shared guard cannot be recorded', async () => {
      cacheService.beginIdentityEmailUpdate.mockRejectedValue(new Error('Redis unavailable'));
      await expect(sut.updateUserEmail('id', 'new@example.test')).rejects.toBeDefined();
      expect(axios.patch).not.toHaveBeenCalled();
    });

    it('keeps an acknowledged email update successful when fresh reads remain stale', async () => {
      jest.spyOn(axios, 'get').mockResolvedValue({
        data: { id: 'id', identities: [{ signInType: 'emailAddress', issuerAssignedId: 'old@example.test' }] }
      } as any);
      await expect(sut.updateUserEmail('id', 'new@example.test')).resolves.toBeUndefined();
      expect(axios.get).toHaveBeenCalledTimes(3);
      expect(axios.get).toHaveBeenCalledWith(expect.any(String), expect.objectContaining({ timeout: 1500 }));
      expect(cacheService.finishIdentityEmailUpdate).not.toHaveBeenCalledWith(expect.anything(), true);
    });

    it('retains the guard if an ambiguous earlier PATCH attempt precedes a later definite rejection', async () => {
      jest
        .spyOn(axios, 'patch')
        .mockRejectedValueOnce({ isAxiosError: true, response: { status: 500, data: { message: 'ambiguous write' } } })
        .mockRejectedValueOnce({ isAxiosError: true, response: { status: 400, data: { message: 'invalid' } } });
      await expect(sut.updateUserEmail('id', 'new@example.test')).rejects.toBeDefined();
      expect(axios.patch).toHaveBeenCalledTimes(2);
      expect(cacheService.finishIdentityEmailUpdate).not.toHaveBeenCalled();
    });

    it('restores the previous guard only after a definite failed Graph write', async () => {
      jest
        .spyOn(axios, 'patch')
        .mockRejectedValue({ isAxiosError: true, response: { status: 400, data: { message: 'invalid' } } });
      await expect(sut.updateUserEmail('id', 'new@example.test')).rejects.toBeDefined();
      expect(cacheService.finishIdentityEmailUpdate).toHaveBeenCalledWith(expect.anything(), true);
    });
  });

  describe('shared expected-email cache guard', () => {
    const oldUser = {
      identityId: 'id',
      displayName: 'Existing user',
      givenName: '',
      surname: '',
      email: 'old@example.test'
    };
    const freshUser = { ...oldUser, email: 'new@example.test' };
    const guarded = (): Map<string, string> =>
      new Map([['id', createHash('sha256').update('new@example.test').digest('hex')]]);

    it('rejects a stale cached email and fetches the actual fresh Graph profile', async () => {
      cacheService.getIdentityEmailGuards.mockResolvedValue(guarded());
      cache.getMany.mockResolvedValue([oldUser]);
      const graph = jest
        .spyOn<any, any>(sut, 'getUsersListFromB2C')
        .mockResolvedValue({ users: [freshUser], failedIdentityIds: [] });
      expect(await sut.getUsersList(['id'])).toEqual([freshUser]);
      expect(graph).toHaveBeenCalledWith(['id'], 'interactive');
      expect(cache.setMany).toHaveBeenCalledWith([{ key: 'id', value: freshUser }]);
    });

    it('returns an actual stale Graph value without caching it as a 24-hour profile', async () => {
      cacheService.getIdentityEmailGuards.mockResolvedValue(guarded());
      cache.getMany.mockResolvedValue([oldUser]);
      jest.spyOn<any, any>(sut, 'getUsersListFromB2C').mockResolvedValue({ users: [oldUser], failedIdentityIds: [] });
      expect(await sut.getUsersList(['id'])).toEqual([oldUser]);
      expect(cache.setMany).toHaveBeenCalledWith([]);
    });

    it('rejects an old profile written back after a newer profile was already cached', async () => {
      cacheService.getIdentityEmailGuards.mockResolvedValue(guarded());
      let stored = freshUser;
      cache.getMany.mockImplementation(async () => [stored]);
      const graph = jest
        .spyOn<any, any>(sut, 'getUsersListFromB2C')
        .mockResolvedValue({ users: [freshUser], failedIdentityIds: [] });
      expect(await sut.getUsersList(['id'])).toEqual([freshUser]);
      expect(graph).not.toHaveBeenCalled();
      stored = oldUser; // Simulates a held older Redis SET completing after the update.
      expect(await sut.getUsersList(['id'])).toEqual([freshUser]);
      expect(graph).toHaveBeenCalledTimes(1);
    });

    it('bypasses all cached values and writes when shared freshness state cannot be read', async () => {
      cacheService.getIdentityEmailGuards.mockResolvedValue(undefined);
      jest.spyOn<any, any>(sut, 'getUsersListFromB2C').mockResolvedValue({ users: [freshUser], failedIdentityIds: [] });
      expect(await sut.getUsersList(['id'])).toEqual([freshUser]);
      expect(cache.getMany).not.toHaveBeenCalled();
      expect(cache.setMany).not.toHaveBeenCalled();
    });

    it('rechecks the guard before caching a lookup that started before the email update', async () => {
      cacheService.getIdentityEmailGuards.mockResolvedValueOnce(new Map()).mockResolvedValueOnce(guarded());
      cache.getMany.mockResolvedValue([]);
      jest.spyOn<any, any>(sut, 'getUsersListFromB2C').mockResolvedValue({ users: [oldUser], failedIdentityIds: [] });
      expect(await sut.getUsersList(['id'])).toEqual([oldUser]);
      expect(cache.setMany).toHaveBeenCalledWith([]);
    });

    it('does not turn a post-acknowledgement guard failure into a failed email write', async () => {
      cacheService.finishIdentityEmailUpdate.mockRejectedValue(new Error('Redis unavailable'));
      const read = jest.spyOn(axios, 'get');
      await expect(sut.updateUserEmail('id', 'new@example.test')).resolves.toBeUndefined();
      expect(read).not.toHaveBeenCalled();
    });
  });
});
