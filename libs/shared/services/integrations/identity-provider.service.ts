import { AsyncLocalStorage } from 'async_hooks';
import axios from 'axios';
import { inject, injectable } from 'inversify';

import {
  BadRequestError,
  ConflictError,
  GenericErrorsEnum,
  InternalServerError,
  NotFoundError,
  ServiceUnavailableError,
  UserErrorsEnum
} from '../../errors';

import { SYSTEM_CONTEXT } from '../../constants';
import type { IdentityUserInfo } from '../../types/domain.types';
import {
  matchesIdentityEmailGuard,
  type CacheConfigType,
  type CacheService,
  type IdentityEmailUpdate
} from '../storage/cache.service';
import SHARED_SYMBOLS from '../symbols';
import type { LoggerService } from './logger.service';
import { QueuesEnum, StorageQueueService } from './storage-queue.service';

import { sleep } from '../../helpers/misc.helper';
import { getExponentialBackoffMs, getRetryAfterMsFromHeaders, isRetryableHttpStatus } from '../../helpers/retry.helper';

type b2cGetUserInfoByEmailDTO = {
  value: {
    id: string;
    mail: null | string;
    displayName: string;
    givenName: null | string;
    surname: null | string;
    userPrincipalName: string;
    jobTitle: null | string;
    mobilePhone: null | string;
    officeLocation: null | string;
    preferredLanguage: null | string;
  }[];
};

type b2cGetUsersListDTO = {
  value: {
    id: string;
    mail: null | string;
    displayName: string;
    givenName: null | string;
    surname: null | string;
    userPrincipalName: string;
    jobTitle: null | string;
    mobilePhone: null | string;
    officeLocation: null | string;
    preferredLanguage: null | string;
    identities?: {
      signInType: 'emailAddress' | 'userPrincipalName';
      issuer: string;
      issuerAssignedId: string;
    }[];
    accountEnabled: boolean;
    createdDateTime: string;
    deletedDateTime: null | string;
    lastPasswordChangeDateTime: null | string;
    signInActivity?: {
      lastSignInDateTime: null | string;
      lastSignInRequestId: null | string;
      lastNonInteractiveSignInDateTime: null | string;
      lastNonInteractiveSignInRequestId: null | string;
    };
  }[];
};

type B2CUser = b2cGetUsersListDTO['value'][number];

type B2CBatchSubResponse = {
  id: string;
  status: number;
  headers?: Record<string, string>;
  body?: B2CUser | { error?: { code?: string; message?: string } };
};

type B2CBatchResponseDTO = {
  responses?: B2CBatchSubResponse[];
};

type B2CBatchRequest = {
  id: string;
  method: 'GET';
  url: string;
};

type B2CBatchProcessingResult = {
  retryAfterMs?: number;
  failedIdentityIds: string[];
  retryUserIds: string[];
  retryStatuses: (number | undefined)[];
  users: IdentityUserInfo[];
};

type B2CUserResolutionResult = {
  users: IdentityUserInfo[];
  failedIdentityIds: string[];
};

type B2CBatchRequestResult =
  | { kind: 'success'; responses: B2CBatchSubResponse[] }
  | { kind: 'skipped'; failedIdentityIds: string[] };

class B2CBatchRequestError extends Error {
  constructor(
    public readonly status: number | undefined,
    public readonly retryAfterMs: number | undefined,
    public readonly retryable: boolean,
    message: string
  ) {
    super(message);
    this.name = 'B2CBatchRequestError';
  }
}

const B2C_BATCH_SIZE = 20;
const B2C_MAX_CONCURRENT_BATCHES = 3;
const B2C_MAX_RETRIES = 500;
const B2C_MAX_BACKOFF_MS = 1 * 60 * 60 * 1000;
/** Microsoft Graph supports 15 default expressions in an OData in filter. */
const FILTERED_LOOKUP_MAX_IDS = 15;
/** Keep one expression below Graph's documented default limit for the filtered path. */
const FILTERED_LOOKUP_THRESHOLD = FILTERED_LOOKUP_MAX_IDS - 1;
const INTERACTIVE_B2C_MAX_RETRIES = 30;
const INTERACTIVE_B2C_MAX_DURATION_MS = 200_000;
const B2C_UPDATE_CONFIRMATION_ATTEMPTS = 70;
const B2C_BATCH_FIELDS = [
  'id',
  'givenName',
  'surname',
  'displayName',
  'jobTitle',
  'identities',
  'mobilePhone',
  'accountEnabled',
  'lastPasswordChangeDateTime',
  'signInActivity'
];

export type B2CResolutionMode = 'interactive' | 'bulk';

export type B2CResolutionOptions = {
  mode?: B2CResolutionMode;
};

type B2CRetryPolicy = {
  maxRetries: number;
  maxDurationMs?: number;
};

type B2CRetryState = {
  policy: B2CRetryPolicy;
  startedAt: number;
};

const getB2CRetryPolicy = (mode: B2CResolutionMode): B2CRetryPolicy =>
  mode === 'bulk'
    ? { maxRetries: B2C_MAX_RETRIES }
    : { maxRetries: INTERACTIVE_B2C_MAX_RETRIES, maxDurationMs: INTERACTIVE_B2C_MAX_DURATION_MS };

type IdentityUpdateBody = {
  givenName?: string;
  surname?: string;
  displayName?: string;
  mobilePhone?: string | null;
  accountEnabled?: boolean;
};

@injectable()
export class IdentityProviderService {
  private readonly retryContext = new AsyncLocalStorage<B2CRetryState>();

  /** Share one retry budget across nested Graph reads, writes and confirmation. */
  private withB2CRetryBudget<T>(operation: () => Promise<T>, mode: B2CResolutionMode = 'interactive'): Promise<T> {
    if (this.retryContext.getStore()) return operation();
    return this.retryContext.run({ policy: getB2CRetryPolicy(mode), startedAt: Date.now() }, operation);
  }

  private getB2CRequestTimeout(): number {
    const state = this.retryContext.getStore();
    const remaining = state?.policy.maxDurationMs
      ? state.policy.maxDurationMs - (Date.now() - state.startedAt)
      : INTERACTIVE_B2C_MAX_DURATION_MS;
    if (remaining <= 0) {
      throw new ServiceUnavailableError(GenericErrorsEnum.SERVICE_IDENTIY_UNAVAILABLE, {
        details: { message: 'B2C operation exceeded its retry time budget' }
      });
    }
    return remaining;
  }

  /** Retry transient failures; never replay an ambiguously accepted creation. */
  private async requestWithB2CRetry<T>(
    operation: () => Promise<T>,
    options: { creation?: boolean; allowMissingAfterRetry?: boolean } = {}
  ): Promise<T> {
    return this.withB2CRetryBudget(async () => {
      const retryState = this.retryContext.getStore()!;
      let retryCount = 0;
      while (true) {
        this.getB2CRequestTimeout();
        try {
          return await operation();
        } catch (error: unknown) {
          const status = this.getIdentityProviderErrorStatus(error);
          if (status === 404 && options.allowMissingAfterRetry && retryCount > 0) return undefined as T;
          const retryable =
            axios.isAxiosError(error) &&
            (options.creation
              ? status === 429
              : status === undefined
                ? error.code !== 'ERR_CANCELED'
                : isRetryableHttpStatus(status));
          if (!retryable) throw error;
          const requestError = this.toB2CBatchRequestError(error);
          if (!(await this.waitForB2CRetry(requestError, retryCount, retryState))) throw error;
          retryCount += 1;
        }
      }
    });
  }

  private tenantName = process.env['AD_TENANT_NAME'] || '';
  private tenantExtensionId = process.env['AD_EXTENSION_ID'] || '';
  private authData = {
    scope: 'https://graph.microsoft.com/.default',
    grant_type: 'client_credentials',
    client_id: process.env['AD_CLIENT_ID'] || '',
    client_secret: process.env['AD_CLIENT_SECRET'] || ''
  };
  private sessionData: { token: string; expiresAt: number } = { token: '', expiresAt: 0 };
  private cache: CacheConfigType['IdentityUserInfo'];
  private missingUserQuarantine = new Set<string>();
  private constants = {
    // More info https://learn.microsoft.com/en-us/graph/api/resources/phoneauthenticationmethod?view=graph-rest-1.0#properties
    mfa_mobile_id: '3179e48a-750b-4051-897c-87b9720928f7',
    mfa_extension_key: `extension_${process.env['AD_EXTENSION_ID'] ?? ''}_mfaByPhoneOrEmail`
  };

  /** Returns true when an identity was permanently marked as missing. */
  private isAMissingUserWhichWasQuarantined(identityId: string): boolean {
    return this.missingUserQuarantine.has(identityId);
  }

  /** Permanently skips a B2C identity that returned 404 until force refresh/app restart. */
  private quarantineMissingUser(identityId: string): void {
    this.missingUserQuarantine.add(identityId);
  }

  constructor(
    @inject(SHARED_SYMBOLS.CacheService) private cacheService: CacheService,
    @inject(SHARED_SYMBOLS.LoggerService) private loggerService: LoggerService,
    @inject(SHARED_SYMBOLS.StorageQueueService) private storageQueueService: StorageQueueService
  ) {
    this.cache = cacheService.get('IdentityUserInfo');
  }

  private encodeAuthData(): string {
    return Object.entries(this.authData)
      .reduce((acc, [key, item]) => `${acc}&${encodeURIComponent(key)}=${encodeURIComponent(item)}`, '')
      .substring(1);
  }

  /**
   * Generate an access token and refresh it when it's close to expire.
   */
  private async verifyAccessToken(): Promise<void> {
    if (this.sessionData.token && Date.now() < this.sessionData.expiresAt - 300) {
      return;
    }

    const response = await this.requestWithB2CRetry(() =>
      axios.post<{
        access_token: string;
        expires_in: number;
        ext_expires_in: number;
        token_type: 'Bearer';
      }>(
        `https://login.microsoftonline.com/${this.tenantName}.onmicrosoft.com/oauth2/v2.0/token`,
        this.encodeAuthData(),
        { timeout: this.getB2CRequestTimeout(), headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }
      )
    ).catch(error => {
      throw new ServiceUnavailableError(GenericErrorsEnum.SERVICE_IDENTIY_UNAVAILABLE, {
        details: { message: this.getIdentityProviderErrorMessage(error) }
      });
    });

    this.sessionData = {
      token: response.data.access_token,
      expiresAt: Date.now() + response.data.expires_in * 1000
    }; // Conversion to miliseconds needed.
  }

  private getError(status: number | undefined, message: string): Error {
    switch (status) {
      case 404:
        return new NotFoundError(UserErrorsEnum.USER_IDENTITY_PROVIDER_NOT_FOUND);
      case 401:
        return new InternalServerError(GenericErrorsEnum.SERVICE_IDENTIY_UNAUTHORIZED);
      case 400:
        return new BadRequestError(GenericErrorsEnum.INVALID_PAYLOAD, { message });
      default:
        return new ServiceUnavailableError(GenericErrorsEnum.SERVICE_IDENTIY_UNAVAILABLE, {
          details: { message }
        });
    }
  }

  /** Safely extracts an external identity-provider error status. */
  private getIdentityProviderErrorStatus(error: unknown): number | undefined {
    return axios.isAxiosError(error) ? error.response?.status : undefined;
  }

  /** Safely extracts an external identity-provider error message. */
  private getIdentityProviderErrorMessage(error: unknown): string {
    if (axios.isAxiosError(error)) {
      const responseData = error.response?.data as { message?: string; error?: { message?: string } } | undefined;
      return responseData?.message ?? responseData?.error?.message ?? error.message;
    }

    return error instanceof Error ? error.message : String(error);
  }

  /** Maps an unknown external identity-provider failure without assuming an Axios response exists. */
  private getIdentityProviderError(error: unknown): Error {
    return this.getError(this.getIdentityProviderErrorStatus(error), this.getIdentityProviderErrorMessage(error));
  }

  /**
   * get a user from the identity provider
   *
   * @see DomainUsersService.getIdentityUserInfo
   *
   * this function is an envelope for the getUsersList function
   * @param identityId the user identity id
   * @returns the user
   */
  async getUserInfo(identityId: string, forceRefresh?: boolean): Promise<IdentityUserInfo> {
    const users = await this.getUsersList([identityId], forceRefresh);
    if (!users[0]) throw new NotFoundError(UserErrorsEnum.USER_IDENTITY_PROVIDER_NOT_FOUND);

    return users[0];
  }

  async getUserInfoByEmail(email: string): Promise<null | {
    identityId: string;
    displayName: string;
    email: string;
    phone: null | string;
  }> {
    return this.withB2CRetryBudget(async () => {
      await this.verifyAccessToken();
      const encodedEmail = encodeURIComponent(email);
      const odataFilter = `$filter=identities/any(c:c/issuerAssignedId eq '${encodedEmail}' and c/issuer eq '${this.tenantName}.onmicrosoft.com')`;

      const response = await this.requestWithB2CRetry(() =>
        axios.get<b2cGetUserInfoByEmailDTO>(`https://graph.microsoft.com/v1.0/users?${odataFilter}`, {
          timeout: this.getB2CRequestTimeout(),
          headers: { Authorization: `Bearer ${this.sessionData.token}` }
        })
      ).catch(error => {
        throw this.getIdentityProviderError(error);
      });

      if (response.data.value.length === 0) {
        return null;
      }

      return {
        identityId: response.data.value[0]?.id ?? '',
        displayName: response.data.value[0]?.displayName ?? '',
        email: email,
        phone: response.data.value[0]?.mobilePhone ?? null
      };
    });
  }
  /**
   * this function checks the cache for the users and if they are not found it will fetch them from the identity provider
   *
   * @see DomainUsersService.getUsersMap
   *
   * @param identityIds the user identities
   * @param options resolution mode and retry policy
   * @returns list of users
   */
  async getUsersList(
    identityIds: string[],
    forceRefresh?: boolean,
    options: B2CResolutionOptions = {}
  ): Promise<IdentityUserInfo[]> {
    return this.withB2CRetryBudget(async () => {
      const requestedCount = identityIds.length;

      // Filter SYSTEM user
      identityIds = identityIds.filter(id => id !== SYSTEM_CONTEXT.identityId);

      const uniqueUserIds = [...new Set(identityIds)]; // Remove duplicated entries.

      this.loggerService.log('[B2C] Resolving users', {
        forceRefresh: forceRefresh ?? false,
        requestedCount,
        uniqueCount: uniqueUserIds.length,
        systemUsersFiltered: requestedCount - identityIds.length
      });

      if (forceRefresh) {
        await this.cache.deleteMany(uniqueUserIds);
        uniqueUserIds.forEach(identityId => this.missingUserQuarantine.delete(identityId));
      }

      const eligibleUserIds = uniqueUserIds.filter(identityId => !this.isAMissingUserWhichWasQuarantined(identityId));
      const quarantinedCount = uniqueUserIds.length - eligibleUserIds.length;
      const emailGuards = await this.cacheService.getIdentityEmailGuards(eligibleUserIds);
      const res = (forceRefresh || !emailGuards ? [] : await this.cache.getMany(eligibleUserIds))
        .filter(user => matchesIdentityEmailGuard(user, emailGuards))
        .map(user => ({
          ...user,
          givenName: user.givenName ?? '',
          surname: user.surname ?? ''
        }));

      this.loggerService.log('[B2C] Cache lookup complete', {
        eligibleCount: eligibleUserIds.length,
        cachedCount: res.length,
        quarantinedCount
      });

      if (res.length !== eligibleUserIds.length) {
        const cachedUserIds = new Set(res.map(user => user.identityId));
        const tempUsers = eligibleUserIds.filter(id => !cachedUserIds.has(id));
        const { users: nonCachedUsers, failedIdentityIds } = await this.getUsersListFromB2C(
          tempUsers,
          options.mode ?? 'interactive'
        );

        if (failedIdentityIds.length > 0) {
          this.loggerService.log('[B2C] User resolution skipped identities', {
            failedCount: failedIdentityIds.length,
            failedIdentityIds
          });
        }

        // Add new users to cache.
        // Recheck after Graph: an email update may have started while this lookup was in flight.
        const latestGuards = await this.cacheService.getIdentityEmailGuards(
          nonCachedUsers.map(user => user.identityId)
        );
        if (latestGuards)
          await this.cache.setMany(
            nonCachedUsers
              .filter(user => matchesIdentityEmailGuard(user, latestGuards))
              .map(user => ({ key: user.identityId, value: user }))
          );
        res.push(...nonCachedUsers);
      }

      this.loggerService.log('[B2C] User resolution complete', {
        requestedCount,
        resolvedCount: res.length,
        skippedQuarantinedCount: quarantinedCount
      });

      return res;
    }, options.mode ?? 'interactive');
  }

  /**
   * this function checks the cache for the users and if they are not found it will fetch them from the identity provider
   *
   * @see DomainUsersService.getUsersMap
   *
   * @param identityIds the user identities
   * @param options resolution mode and retry policy
   * @returns list of users as a map
   */
  async getUsersMap(identityIds: string[], options: B2CResolutionOptions = {}): Promise<Map<string, IdentityUserInfo>> {
    const users = await this.getUsersList(identityIds, undefined, options);
    return new Map(users.map(u => [u.identityId, u]));
  }

  /**
   * returns the list of users from the identity provider
   *
   * Graph supports up to 20 individual requests in one JSON batch.
   * @param entityIds user identities to be fetched
   * @param mode selects the interactive or bulk retry policy
   * @returns list of users
   */
  private async getUsersListFromB2C(entityIds: string[], mode: B2CResolutionMode): Promise<B2CUserResolutionResult> {
    if ((entityIds || []).length === 0) {
      return { users: [], failedIdentityIds: [] };
    }
    await this.verifyAccessToken();

    const uniqueUserIds = [...new Set(entityIds)]; // Remove duplicated entries.
    const retryState = this.retryContext.getStore() ?? { policy: getB2CRetryPolicy(mode), startedAt: Date.now() };

    if (uniqueUserIds.length <= FILTERED_LOOKUP_THRESHOLD) {
      return this.fetchUsersWithFilteredLookup(uniqueUserIds, retryState);
    }

    return this.fetchUsersWithJsonBatch(uniqueUserIds, retryState);
  }

  /** Retrieves up to fourteen identities using the legacy filtered Graph query. */
  private async fetchUsersWithFilteredLookup(
    userIds: string[],
    retryState: B2CRetryState
  ): Promise<B2CUserResolutionResult> {
    const url = this.buildFilteredUsersUrl(userIds);
    if (encodeURI(url).length > 2048) {
      return this.fetchUsersWithJsonBatch(userIds, retryState);
    }

    let retryCount = 0;
    while (true) {
      try {
        const response = await axios.get<b2cGetUsersListDTO>(url, {
          timeout: this.getB2CRequestTimeout(),
          headers: { Authorization: `Bearer ${this.sessionData.token}` },
          validateStatus: () => true
        });

        if (response.status >= 200 && response.status < 300) {
          return {
            users: this.mapB2CUsersToDomain(response.data.value),
            failedIdentityIds: []
          };
        }

        const requestError = new B2CBatchRequestError(
          response.status,
          getRetryAfterMsFromHeaders(response.headers),
          isRetryableHttpStatus(response.status),
          `B2C filtered user lookup failed with status ${response.status}`
        );

        if (!requestError.retryable || !(await this.waitForB2CRetry(requestError, retryCount, retryState))) {
          this.loggerService.error(requestError.message);
          throw requestError;
        }

        retryCount += 1;
      } catch (error: unknown) {
        if (error instanceof B2CBatchRequestError) {
          throw error;
        }

        const requestError = this.toB2CBatchRequestError(error);
        if (!requestError.retryable || !(await this.waitForB2CRetry(requestError, retryCount, retryState))) {
          this.loggerService.error(requestError.message);
          throw requestError;
        }

        retryCount += 1;
      }
    }
  }

  /** Retrieves fifteen or more identities using Microsoft Graph JSON batching. */
  private async fetchUsersWithJsonBatch(
    entityIds: string[],
    retryState: B2CRetryState
  ): Promise<B2CUserResolutionResult> {
    const userIdsChunks: string[][] = [];

    for (let i = 0; i < entityIds.length; i += B2C_BATCH_SIZE) {
      userIdsChunks.push(entityIds.slice(i, i + B2C_BATCH_SIZE));
    }

    const usersList: IdentityUserInfo[] = [];
    const failedIdentityIds: string[] = [];
    let processedUserCount = 0;

    for (let i = 0; i < userIdsChunks.length; i += B2C_MAX_CONCURRENT_BATCHES) {
      const currentChunks = userIdsChunks.slice(i, i + B2C_MAX_CONCURRENT_BATCHES);
      let results: B2CUserResolutionResult[];
      try {
        results = await Promise.all(currentChunks.map(chunk => this.fetchUserBatchWithRetry(chunk, retryState)));
      } catch (error: unknown) {
        const requestError = this.toB2CBatchRequestError(error);
        this.loggerService.error(
          `[B2C] User resolution operation failed (status ${requestError.status ?? 'unknown'}): ${requestError.message}`,
          requestError
        );
        throw error;
      }

      usersList.push(...results.flatMap(result => result.users));
      failedIdentityIds.push(...results.flatMap(result => result.failedIdentityIds));
      processedUserCount += currentChunks.reduce((count, chunk) => count + chunk.length, 0);

      this.loggerService.log('[B2C] Graph batch lookup progress', {
        progress: `${processedUserCount}/${entityIds.length}`,
        processedCount: processedUserCount,
        totalCount: entityIds.length,
        resolvedCount: usersList.length,
        failedCount: failedIdentityIds.length,
        remainingCount: entityIds.length - processedUserCount
      });
    }

    if (usersList.length === 0 && failedIdentityIds.length === entityIds.length) {
      this.loggerService.error('[B2C] User resolution failed for all requested identities', {
        requestedCount: entityIds.length,
        failedIdentityIds
      });
    }

    return { users: usersList, failedIdentityIds };
  }

  /** Builds the legacy filtered users URL with the existing selected fields. */
  private buildFilteredUsersUrl(userIds: string[]): string {
    const idsFilter = userIds.map(id => `'${id}'`).join(',');
    return `https://graph.microsoft.com/beta/users?$filter=id in (${idsFilter})&$select=${B2C_BATCH_FIELDS.join(',')}`;
  }

  /** Fetches one batch's users, retrying only retriable subrequests. */
  private async fetchUserBatchWithRetry(
    userIds: string[],
    retryState: B2CRetryState
  ): Promise<B2CUserResolutionResult> {
    let pendingUserIds = [...new Set(userIds)];
    const users: IdentityUserInfo[] = [];
    const failedIdentityIds: string[] = [];
    let retryCount = 0;

    while (pendingUserIds.length > 0) {
      const batchResult = await this.postB2CUserBatchWithRetry(pendingUserIds, retryState);
      if (batchResult.kind === 'skipped') {
        failedIdentityIds.push(...batchResult.failedIdentityIds);
        break;
      }

      let result: B2CBatchProcessingResult;
      try {
        result = this.processB2CBatchResponses(pendingUserIds, batchResult.responses);
      } catch (error: unknown) {
        const requestError = this.toB2CBatchRequestError(error);
        throw requestError;
      }
      users.push(...result.users);
      failedIdentityIds.push(...result.failedIdentityIds);

      if (result.retryUserIds.length === 0) {
        break;
      }

      const requestError = new B2CBatchRequestError(
        undefined,
        result.retryAfterMs,
        true,
        `B2C batch subrequests remained retryable for ${result.retryUserIds.length} identities`
      );

      if (!(await this.waitForB2CRetry(requestError, retryCount, retryState, result.retryStatuses))) {
        failedIdentityIds.push(...result.retryUserIds);
        this.loggerService.log(
          `[B2C] Retriable batch subrequests exhausted; skipped identities: ${result.retryUserIds.join(', ')}`
        );
        break;
      }

      retryCount += 1;
      pendingUserIds = result.retryUserIds;
    }

    return { users, failedIdentityIds };
  }

  /** Waits for a retry without exceeding the selected B2C retry policy. */
  private async waitForB2CRetry(
    requestError: B2CBatchRequestError,
    retryCount: number,
    retryState: B2CRetryState,
    retryStatuses: (number | undefined)[] = []
  ): Promise<boolean> {
    if (retryCount >= retryState.policy.maxRetries) {
      return false;
    }

    const nextAttempt = retryCount + 1;
    const backoffMs =
      requestError.retryAfterMs !== undefined
        ? Math.ceil(requestError.retryAfterMs / 10)
        : getExponentialBackoffMs(nextAttempt, B2C_MAX_BACKOFF_MS);
    const elapsedMs = Date.now() - retryState.startedAt;
    const remainingMs = retryState.policy.maxDurationMs ? retryState.policy.maxDurationMs - elapsedMs : undefined;

    if (remainingMs !== undefined && backoffMs >= remainingMs) {
      return false;
    }

    this.loggerService.log('[B2C] Retrying user lookup', {
      statuses: retryStatuses.length ? retryStatuses : [requestError.status],
      retryAfterMs: requestError.retryAfterMs,
      backoffMs,
      attempt: nextAttempt,
      maxRetries: retryState.policy.maxRetries,
      remainingMs
    });
    await sleep(backoffMs);
    return true;
  }

  /** Maps each batch subresponse to a user, retry list, or quarantine action. */
  private processB2CBatchResponses(userIds: string[], responses: B2CBatchSubResponse[]): B2CBatchProcessingResult {
    const responseById = new Map(responses.map(response => [response.id, response]));
    const users: IdentityUserInfo[] = [];
    const failedIdentityIds: string[] = [];
    const retryUserIds: string[] = [];
    const retryStatuses: (number | undefined)[] = [];
    let retryAfterMs: number | undefined;

    for (const identityId of userIds) {
      const response = responseById.get(identityId);
      if (!response) {
        retryUserIds.push(identityId);
        retryStatuses.push(undefined);
        this.loggerService.log(`[B2C] Batch response missing for identity: ${identityId}`);
        continue;
      }

      if (response.status >= 200 && response.status < 300) {
        if (!response.body || !('id' in response.body) || response.body.id !== identityId) {
          retryUserIds.push(identityId);
          retryStatuses.push(response.status);
          this.loggerService.log(`[B2C] Successful response had an invalid user body: ${identityId}`);
          continue;
        }

        users.push(...this.mapB2CUsersToDomain([response.body]));
        continue;
      }

      if (response.status === 404) {
        this.quarantineMissingUser(identityId);
        failedIdentityIds.push(identityId);
        continue;
      }

      if (response.status === 401 || response.status === 403) {
        throw new B2CBatchRequestError(
          response.status,
          getRetryAfterMsFromHeaders(response.headers),
          false,
          `B2C rejected batch subrequest for ${identityId} with status ${response.status}`
        );
      }

      if (isRetryableHttpStatus(response.status)) {
        retryUserIds.push(identityId);
        retryStatuses.push(response.status);
        const responseRetryAfterMs = getRetryAfterMsFromHeaders(response.headers);
        if (responseRetryAfterMs !== undefined) {
          retryAfterMs = Math.max(retryAfterMs ?? 0, responseRetryAfterMs);
        }
        continue;
      }

      this.loggerService.log(
        `[B2C] Permanent batch subrequest failure (status ${response.status}); skipped identity ${identityId}`,
        { body: response.body }
      );
      failedIdentityIds.push(identityId);
    }

    return { failedIdentityIds, retryAfterMs, retryStatuses, retryUserIds, users };
  }

  /** Builds up to 20 individual Graph user requests for one JSON batch. */
  private createB2CBatchRequests(userIds: string[]): B2CBatchRequest[] {
    return userIds.map(identityId => ({
      id: identityId,
      method: 'GET',
      url: `/users/${encodeURIComponent(identityId)}?$select=${B2C_BATCH_FIELDS.join(',')}`
    }));
  }

  /** Ensures Graph returned exactly one valid subresponse for every requested ID. */
  private validateB2CBatchResponses(
    userIds: string[],
    responses: B2CBatchSubResponse[] | undefined
  ): B2CBatchSubResponse[] {
    if (
      !Array.isArray(responses) ||
      responses.some(response => !response || !response.id || typeof response.status !== 'number')
    ) {
      throw new B2CBatchRequestError(undefined, undefined, true, 'B2C batch response was invalid');
    }

    const expectedResponseIds = new Set(userIds);
    const responseIds = new Set(responses.map(response => response.id));
    if (
      responseIds.size !== expectedResponseIds.size ||
      [...expectedResponseIds].some(identityId => !responseIds.has(identityId)) ||
      [...responseIds].some(responseId => !expectedResponseIds.has(responseId))
    ) {
      throw new B2CBatchRequestError(undefined, undefined, true, 'B2C batch response was incomplete');
    }

    return responses;
  }

  /** Sends one JSON batch request to Microsoft Graph. */
  private async postB2CUserBatch(userIds: string[]): Promise<B2CBatchSubResponse[]> {
    const response = await axios.post<B2CBatchResponseDTO>(
      'https://graph.microsoft.com/v1.0/$batch',
      { requests: this.createB2CBatchRequests(userIds) },
      {
        timeout: this.getB2CRequestTimeout(),
        headers: { Authorization: `Bearer ${this.sessionData.token}` },
        validateStatus: () => true
      }
    );

    if (response.status < 200 || response.status >= 300) {
      throw new B2CBatchRequestError(
        response.status,
        getRetryAfterMsFromHeaders(response.headers),
        isRetryableHttpStatus(response.status),
        `B2C batch request failed with status ${response.status}`
      );
    }

    return this.validateB2CBatchResponses(userIds, response.data?.responses);
  }

  /** Normalizes an unknown Axios failure into a batch error with retry metadata. */
  private toB2CBatchRequestError(error: unknown): B2CBatchRequestError {
    if (error instanceof B2CBatchRequestError) {
      return error;
    }

    const axiosError = axios.isAxiosError(error) ? error : undefined;
    const response = axiosError?.response;
    const status = response?.status;
    const message = axiosError?.message ?? (error instanceof Error ? error.message : 'B2C batch request failed');

    return new B2CBatchRequestError(
      status,
      getRetryAfterMsFromHeaders(response?.headers),
      !response || (status !== undefined && isRetryableHttpStatus(status)),
      message
    );
  }

  /** Sends a Graph batch and retries transient outer-request failures. */
  private async postB2CUserBatchWithRetry(
    userIds: string[],
    retryState: B2CRetryState
  ): Promise<B2CBatchRequestResult> {
    let retryCount = 0;

    while (true) {
      try {
        return {
          kind: 'success',
          responses: await this.postB2CUserBatch(userIds)
        };
      } catch (error: unknown) {
        const batchError = this.toB2CBatchRequestError(error);

        if (
          !batchError.retryable ||
          !(await this.waitForB2CRetry(batchError, retryCount, retryState, [batchError.status]))
        ) {
          this.loggerService.log(
            `[B2C] Batch request failed; no more retries (status ${batchError.status ?? 'unknown'}): ${batchError.message}. Identities: ${userIds.join(', ')}`
          );

          if (batchError.status === 401 || batchError.status === 403) {
            throw batchError;
          }

          return { kind: 'skipped', failedIdentityIds: userIds };
        }

        retryCount += 1;
      }
    }
  }

  private mapB2CUsersToDomain(b2cUsers: b2cGetUsersListDTO['value']): IdentityUserInfo[] {
    return b2cUsers.map(u => ({
      identityId: u.id,
      givenName: u.givenName ?? '',
      surname: u.surname ?? '',
      displayName: u.displayName,
      jobTitle: u.jobTitle,
      email: u.identities?.find(identity => identity.signInType === 'emailAddress')?.issuerAssignedId || '',
      mobilePhone: u.mobilePhone,
      isActive: u.accountEnabled,
      lastLoginAt: u.signInActivity?.lastSignInDateTime ? new Date(u.signInActivity.lastSignInDateTime) : null,
      passwordResetAt: u.lastPasswordChangeDateTime ? new Date(u.lastPasswordChangeDateTime) : null
    }));
  }

  async createUser(data: { givenName: string; surname: string; email: string; password: string }): Promise<string> {
    return this.withB2CRetryBudget(async () => {
      await this.verifyAccessToken();

      const body = {
        accountEnabled: true,
        givenName: data.givenName,
        surname: data.surname,
        displayName: `${data.givenName} ${data.surname}`,
        passwordPolicies: 'DisablePasswordExpiration',
        passwordProfile: { password: data.password, forceChangePasswordNextSignIn: false },
        identities: [
          {
            signInType: 'emailAddress',
            issuer: `${process.env['AD_TENANT_NAME']}.onmicrosoft.com`,
            issuerAssignedId: data.email
          }
        ],
        [`extension_${this.tenantExtensionId}_termsOfUseConsentVersion`]: 'V1',
        [`extension_${this.tenantExtensionId}_termsOfUseConsentChoice`]: 'AgreeToTermsOfUseConsentYes',
        [`extension_${this.tenantExtensionId}_termsOfUseConsentDateTime`]: new Date().toISOString(),
        [`extension_${this.tenantExtensionId}_passwordResetOn`]: new Date().toISOString()
      };

      const response = await this.requestWithB2CRetry(
        () =>
          axios.post<any>('https://graph.microsoft.com/v1.0/users', body, {
            timeout: this.getB2CRequestTimeout(),
            headers: { Authorization: `Bearer ${this.sessionData.token}` }
          }),
        { creation: true }
      ).catch(error => {
        throw new ServiceUnavailableError(GenericErrorsEnum.SERVICE_IDENTIY_UNAVAILABLE, {
          details: { message: this.getIdentityProviderErrorMessage(error) }
        });
      });

      return response.data.id;
    });
  }

  async updateUser(
    identityId: string,
    body: IdentityUpdateBody,
    options: { confirmNames?: boolean; confirmMobilePhone?: boolean } = {}
  ): Promise<void> {
    return this.withB2CRetryBudget(async () => {
      await this.verifyAccessToken();

      // DOCS: https://docs.microsoft.com/pt-PT/graph/api/user-update?view=graph-rest-1.0&tabs=http
      // Response: 204 No Content, so we can return direcly.
      await this.requestWithB2CRetry(() =>
        axios.patch<undefined>(`https://graph.microsoft.com/v1.0/users/${identityId}`, body, {
          timeout: this.getB2CRequestTimeout(),
          headers: { Authorization: `Bearer ${this.sessionData.token}` }
        })
      ).catch(error => {
        throw this.getIdentityProviderError(error);
      });

      // Acknowledged profile updates may proceed before Graph reads expose names or contact phone.
      // Invalidate old data, but never cache submitted values as verified Graph data.
      const confirmationBody = Object.fromEntries(
        Object.entries(body).filter(
          ([field, value]) =>
            value !== undefined &&
            (options.confirmNames !== false || !['givenName', 'surname', 'displayName'].includes(field)) &&
            (options.confirmMobilePhone !== false || field !== 'mobilePhone')
        )
      );
      if (Object.keys(confirmationBody).length === 0) {
        await this.cache.delete(identityId);
        return;
      }
      await this.refreshUserCacheAfterUpdate(identityId, confirmationBody);
    });
  }

  private async refreshUserCacheAfterUpdate(identityId: string, body: IdentityUpdateBody): Promise<void> {
    // Allow Microsoft Graph time to expose the update before refreshing the cache.
    await sleep(700);

    for (let attempt = 0; attempt < B2C_UPDATE_CONFIRMATION_ATTEMPTS; attempt += 1) {
      this.getB2CRequestTimeout();
      const updatedUser = await this.getUserInfo(identityId, true);
      const isConfirmed = Object.entries(body).every(([field, value]) => {
        if (value === undefined) return true;
        return updatedUser[(field === 'accountEnabled' ? 'isActive' : field) as keyof typeof updatedUser] === value;
      });

      if (isConfirmed) return;

      // Do not leave a stale Graph response in the cache while propagation catches up.
      await this.cache.delete(identityId);
      if (attempt < B2C_UPDATE_CONFIRMATION_ATTEMPTS - 1) await sleep(Math.min(700, this.getB2CRequestTimeout()));
    }

    throw new ServiceUnavailableError(GenericErrorsEnum.SERVICE_IDENTIY_UNAVAILABLE, {
      details: { message: 'B2C user update was not visible after cache refresh attempts' }
    });
  }

  async updateUserEmail(identityId: string, email: string): Promise<void> {
    return this.withB2CRetryBudget(async () => {
      await this.verifyAccessToken();

      let update: IdentityEmailUpdate;
      try {
        update = await this.cacheService.beginIdentityEmailUpdate(identityId, email);
      } catch {
        throw new ServiceUnavailableError(GenericErrorsEnum.SERVICE_IDENTIY_UNAVAILABLE);
      }

      // DOCS: https://docs.microsoft.com/pt-PT/graph/api/user-update?view=graph-rest-1.0&tabs=http
      // Response: 204 No Content, so we can return direcly.
      let ambiguousWrite = false;
      await this.requestWithB2CRetry(() =>
        axios
          .patch<undefined>(
            `https://graph.microsoft.com/v1.0/users/${identityId}`,
            {
              identities: [
                {
                  signInType: 'emailAddress',
                  issuer: `${this.tenantName}.onmicrosoft.com`,
                  issuerAssignedId: email
                }
              ]
            },
            { timeout: this.getB2CRequestTimeout(), headers: { Authorization: `Bearer ${this.sessionData.token}` } }
          )
          .catch(error => {
            const status = this.getIdentityProviderErrorStatus(error);
            ambiguousWrite ||= status === undefined || status >= 500;
            throw error;
          })
      ).catch(async error => {
        // A timeout/5xx may already have changed Graph; retain freshness protection for that ambiguous outcome.
        const status = this.getIdentityProviderErrorStatus(error);
        if (!ambiguousWrite && status !== undefined && status >= 400 && status < 500) {
          await this.cacheService.finishIdentityEmailUpdate(update, true).catch(() => {
            this.loggerService.error('[B2C] Failed to restore email freshness after rejected update');
          });
        }

        const errorMessage = this.getIdentityProviderErrorMessage(error);
        if (this.getIdentityProviderErrorStatus(error) === 400 && errorMessage.includes('conflicting object')) {
          throw new ConflictError(UserErrorsEnum.USER_IDENTITY_CONFLICT, { message: 'Email already exists' });
        }
        throw this.getIdentityProviderError(error);
      });
      // Acceptance and read visibility differ. Keep the guard even when confirmation is delayed.
      try {
        if (!(await this.cacheService.finishIdentityEmailUpdate(update))) return;
        for (let attempt = 0; attempt < 3; attempt++) {
          const response = await axios.get<Pick<B2CUser, 'id' | 'identities'>>(
            `https://graph.microsoft.com/v1.0/users/${identityId}?$select=id,identities`,
            {
              timeout: Math.min(1500, this.getB2CRequestTimeout()),
              headers: { Authorization: `Bearer ${this.sessionData.token}` }
            }
          );
          if (
            response.data.id?.toLowerCase() === identityId.toLowerCase() &&
            response.data.identities?.some(
              item =>
                item.signInType === 'emailAddress' &&
                item.issuerAssignedId.trim().toLowerCase() === email.trim().toLowerCase()
            )
          )
            return;
          if (attempt < 2) await sleep(700);
        }
      } catch {
        // The PATCH was acknowledged; a failed check must not report it as a failed write.
      }
      this.loggerService.log('[B2C] Email update accepted; fresh visibility remains pending');
    });
  }

  async updateUserAsync(
    identityId: string,
    body: {
      givenName?: string;
      surname?: string;
      displayName?: string;
      mobilePhone?: string | null;
      accountEnabled?: boolean;
    }
  ): Promise<boolean> {
    try {
      await this.storageQueueService.sendMessage(QueuesEnum.IDENTITY, {
        data: {
          identityId,
          body
        }
      });

      this.loggerService.log(`Identity operation sent to queue`, { identityId, body });
    } catch (error) {
      this.loggerService.error('Error sending identity operation to queue', error);
      return false;
    }
    return true;
  }

  async deleteUser(identityId: string): Promise<void> {
    return this.withB2CRetryBudget(async () => {
      await this.verifyAccessToken();

      // DOCS: https://docs.microsoft.com/pt-PT/graph/api/user-delete?view=graph-rest-1.0&tabs=http
      // Response: 204 No Content, so we can return directly.
      await this.requestWithB2CRetry(
        () =>
          axios.delete<undefined>(`https://graph.microsoft.com/v1.0/users/${identityId}`, {
            timeout: this.getB2CRequestTimeout(),
            headers: { Authorization: `Bearer ${this.sessionData.token}` }
          }),
        { allowMissingAfterRetry: true }
      ).catch(error => {
        throw this.getIdentityProviderError(error);
      });

      await this.cache.delete(identityId);
    });
  }

  async getMfaInfo(
    identityId: string
  ): Promise<{ type: 'none' } | { type: 'email' } | { type: 'phone'; phoneNumber?: string }> {
    return this.withB2CRetryBudget(async () => {
      const type = await this.getMfaExtensionType(identityId);

      if (type === 'phone') {
        const phoneNumber = await this.getMfaPhoneNumber(identityId);
        return { type, phoneNumber: phoneNumber ?? undefined };
      }

      return { type };
    });
  }

  async getMfaPhoneNumber(identityId: string): Promise<string | null> {
    return this.withB2CRetryBudget(async () => {
      await this.verifyAccessToken();

      try {
        const response = await this.requestWithB2CRetry(() =>
          axios.get<{ id: string; phoneNumber: string; phoneType: string; smsSignInState: string }>(
            `https://graph.microsoft.com/v1.0/users/${identityId}/authentication/phoneMethods/${this.constants.mfa_mobile_id}`,
            { timeout: this.getB2CRequestTimeout(), headers: { Authorization: `Bearer ${this.sessionData.token}` } }
          )
        );
        return response.data.phoneNumber;
      } catch (error: unknown) {
        // It means the user doesn't have a phone number created
        if (this.getIdentityProviderErrorStatus(error) === 404) {
          return null;
        }
        throw this.getIdentityProviderError(error);
      }
    });
  }

  async upsertUserMfa(
    identityId: string,
    data: { type: 'none' } | { type: 'email' } | { type: 'phone'; phoneNumber: string }
  ): Promise<void> {
    return this.withB2CRetryBudget(async () => {
      const type = await this.getMfaExtensionType(identityId);

      if (data.type === 'phone') {
        await this.upsertMfaPhoneNumber(identityId, data.phoneNumber);
      } else if (data.type === type) {
        return;
      }

      await this.updateMfaExtensionType(identityId, data.type);
    });
  }

  private async getMfaExtensionType(identityId: string): Promise<'none' | 'email' | 'phone'> {
    return this.withB2CRetryBudget(async () => {
      await this.verifyAccessToken();

      const response = await this.requestWithB2CRetry(() =>
        axios.get<any>(
          `https://graph.microsoft.com/v1.0/users/${identityId}?$select=${this.constants.mfa_extension_key}`,
          { timeout: this.getB2CRequestTimeout(), headers: { Authorization: `Bearer ${this.sessionData.token}` } }
        )
      ).catch(error => {
        throw this.getIdentityProviderError(error);
      });

      return response.data[this.constants.mfa_extension_key] ?? 'none';
    });
  }

  private async updateMfaExtensionType(identityId: string, type: 'none' | 'email' | 'phone'): Promise<void> {
    return this.withB2CRetryBudget(async () => {
      await this.verifyAccessToken();

      await this.requestWithB2CRetry(() =>
        axios.patch<any>(
          `https://graph.microsoft.com/v1.0/users/${identityId}`,
          { [this.constants.mfa_extension_key]: type },
          { timeout: this.getB2CRequestTimeout(), headers: { Authorization: `Bearer ${this.sessionData.token}` } }
        )
      ).catch(error => {
        throw this.getIdentityProviderError(error);
      });
    });
  }
  private async upsertMfaPhoneNumber(identityId: string, phoneNumber: string): Promise<void> {
    return this.withB2CRetryBudget(async () => {
      const curPhoneNumber = await this.getMfaPhoneNumber(identityId);

      // No need to hit B2C if the user is trying to update to the same phone.
      if (curPhoneNumber === phoneNumber) return;

      try {
        if (curPhoneNumber !== null) {
          await this.requestWithB2CRetry(() =>
            axios.patch<any>(
              `https://graph.microsoft.com/v1.0/users/${identityId}/authentication/phoneMethods/${this.constants.mfa_mobile_id}`,
              { phoneNumber, phoneType: 'mobile' },
              { timeout: this.getB2CRequestTimeout(), headers: { Authorization: `Bearer ${this.sessionData.token}` } }
            )
          );
        } else {
          await this.requestWithB2CRetry(
            () =>
              axios.post<any>(
                `https://graph.microsoft.com/v1.0/users/${identityId}/authentication/phoneMethods`,
                { phoneNumber, phoneType: 'mobile' },
                { timeout: this.getB2CRequestTimeout(), headers: { Authorization: `Bearer ${this.sessionData.token}` } }
              ),
            { creation: true }
          );
        }
      } catch (error: unknown) {
        throw this.getIdentityProviderError(error);
      }
    });
  }
}
