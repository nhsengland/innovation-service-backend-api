import axios from 'axios';
import { IdentityProviderService } from '@users/shared/services/integrations/identity-provider.service';
import * as miscHelper from '@users/shared/helpers/misc.helper';
import { ServiceRoleEnum } from '@users/shared/enums';
import { UsersService } from './users.service';
jest.mock('./base.service', () => ({ BaseService: class {} }));

describe('Profile acknowledgement (isolated)', () => {
  let sut: UsersService;
  let identity: any;
  const previous = { displayName: 'Old Name', givenName: 'Old', surname: 'Name', mobilePhone: null };
  const data = {
    givenName: 'New',
    surname: 'Name',
    displayName: 'ignored',
    howDidYouFindUsAnswers: {},
    jobTitle: 'Job'
  };
  beforeEach(() => {
    identity = {
      getUserInfo: jest.fn().mockResolvedValue(previous),
      updateUser: jest.fn().mockResolvedValue(undefined)
    };
    sut = new UsersService(
      { get: () => ({ delete: jest.fn().mockResolvedValue(undefined) }) } as any,
      identity,
      {} as any,
      {} as any,
      {} as any
    );
    (sut as any).logger = { error: jest.fn() };
  });
  it('opts out of name and contact phone confirmation for acknowledged profile updates', async () => {
    const update = jest.fn().mockResolvedValue(undefined);
    await expect(
      sut.updateUserInfo({ id: 'user', identityId: 'identity' }, '', data, { getRepository: () => ({ update }) } as any)
    ).resolves.toEqual({ id: 'user' });
    expect(identity.updateUser).toHaveBeenCalledWith(
      'identity',
      { displayName: 'New Name', givenName: 'New', surname: 'Name' },
      { confirmNames: false, confirmMobilePhone: false }
    );
    expect(update).toHaveBeenCalledTimes(1);
  });
  it('compensates Graph after SQL failure without waiting for old names to propagate', async () => {
    const failure = new Error('SQL failed');
    await expect(
      sut.updateUserInfo({ id: 'user', identityId: 'identity' }, '', data, {
        getRepository: () => ({ update: jest.fn().mockRejectedValue(failure) })
      } as any)
    ).rejects.toBe(failure);
    expect(identity.updateUser).toHaveBeenNthCalledWith(2, 'identity', previous, {
      confirmNames: false,
      confirmMobilePhone: false
    });
  });
  it('preserves a real Graph PATCH error and does not attempt SQL', async () => {
    const failure = new Error('Graph rejected write');
    identity.updateUser.mockRejectedValue(failure);
    const sql = jest.fn();
    await expect(
      sut.updateUserInfo({ id: 'user', identityId: 'identity' }, '', data, { getRepository: sql } as any)
    ).rejects.toBe(failure);
    expect(sql).not.toHaveBeenCalled();
    expect(identity.updateUser).toHaveBeenCalledTimes(1);
  });
  it('retains the original SQL error when Graph compensation also fails', async () => {
    const sqlFailure = new Error('SQL failed');
    const rollbackFailure = new Error('Graph rollback failed');
    identity.updateUser.mockResolvedValueOnce(undefined).mockRejectedValueOnce(rollbackFailure);
    await expect(
      sut.updateUserInfo({ id: 'user', identityId: 'identity' }, '', data, {
        getRepository: () => ({ update: jest.fn().mockRejectedValue(sqlFailure) })
      } as any)
    ).rejects.toBe(sqlFailure);
    expect(identity.updateUser).toHaveBeenCalledTimes(2);
    expect((sut as any).logger.error).toHaveBeenCalledWith('Failed to roll back B2C user name update', rollbackFailure);
  });
  afterEach(() => jest.restoreAllMocks());
  it('commits first-time onboarding after Graph accepts a phone that is not yet readable', async () => {
    const cache = {
      getMany: jest.fn().mockResolvedValue([{ identityId: 'identity', ...previous }]),
      setMany: jest.fn(),
      deleteMany: jest.fn(),
      delete: jest.fn()
    };
    const provider = new IdentityProviderService(
      { get: () => cache, getIdentityEmailGuards: jest.fn().mockResolvedValue(new Map()) } as any,
      { log: jest.fn(), error: jest.fn() } as any,
      {} as any
    );
    jest.spyOn<any, any>(provider, 'verifyAccessToken').mockResolvedValue(undefined);
    jest.spyOn(miscHelper, 'sleep').mockResolvedValue(undefined);
    jest.spyOn(axios, 'patch').mockResolvedValue({ status: 204 });
    jest.spyOn(axios, 'get').mockResolvedValue({
      status: 200,
      data: { value: [{ id: 'identity', ...previous, identities: [] }] }
    });
    sut = new UsersService({ get: () => cache } as any, provider, {} as any, {} as any, {} as any);
    jest.spyOn<any, any>(sut, 'upsertUserPreferences').mockResolvedValue(undefined);
    const update = jest.fn().mockResolvedValue(undefined);
    const transaction = jest.fn(async (work: (manager: any) => Promise<unknown>) =>
      work({ getRepository: () => ({ update }) })
    );
    await expect(
      sut.updateUserInfo(
        { id: 'user', identityId: 'identity', firstTimeSignInAt: null },
        ServiceRoleEnum.INNOVATOR,
        {
          givenName: 'New',
          surname: 'Name',
          displayName: 'ignored',
          mobilePhone: '07123456789',
          howDidYouFindUsAnswers: {}
        },
        { transaction } as any
      )
    ).resolves.toEqual({ id: 'user' });
    expect(update).toHaveBeenCalledWith('user', expect.objectContaining({ firstTimeSignInAt: expect.any(String) }));
    expect(transaction).toHaveBeenCalledTimes(1);
    expect(axios.patch).toHaveBeenCalledWith(
      'https://graph.microsoft.com/v1.0/users/identity',
      expect.objectContaining({ mobilePhone: '07123456789' }),
      expect.any(Object)
    );
    expect(axios.get).not.toHaveBeenCalled();
    expect(cache.setMany).not.toHaveBeenCalled();
  });
  it('passes mobile updates while opting out of presentation field confirmation', async () => {
    await expect(
      sut.updateUserInfo({ id: 'user', identityId: 'identity' }, '', { ...data, mobilePhone: '07123456789' }, {
        getRepository: () => ({ update: jest.fn().mockResolvedValue(undefined) })
      } as any)
    ).resolves.toEqual({ id: 'user' });
    expect(identity.updateUser).toHaveBeenCalledWith(
      'identity',
      { displayName: 'New Name', givenName: 'New', surname: 'Name', mobilePhone: '07123456789' },
      { confirmNames: false, confirmMobilePhone: false }
    );
  });
});
