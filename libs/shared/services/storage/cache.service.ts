import { createHash, randomUUID } from 'crypto';
import type { RedisService } from '@notifications/shared/services';
import { inject, injectable } from 'inversify';
import type { createClient } from 'redis';

import type { IdentityUserInfo } from '../../types/domain.types';
import type { LoggerService } from '../integrations/logger.service';
import SHARED_SYMBOLS from '../symbols';
import { RedisCache } from './redis-cache.service';

/**
 * Cache configuration type
 *
 * This type is used to define the cache configuration for the application and is responsible for
 * type checking for the different caches
 */
export type CacheConfigType = {
  IdentityUserInfo: RedisCache<IdentityUserInfo>;
  IrSchema: RedisCache<number>; // Saves de latest version
};

export type IdentityEmailUpdate = { identityId: string; value: string; previous: string | null };
export type IdentityEmailGuards = Map<string, string>;
const emailGuardKey = (id: string): string => `IdentityEmailFreshness_${id.toLowerCase()}`;
const emailHash = (email: string): string => createHash('sha256').update(email.trim().toLowerCase()).digest('hex');
export const matchesIdentityEmailGuard = (user: IdentityUserInfo, guards: IdentityEmailGuards | undefined): boolean =>
  !!guards &&
  (!guards.get(user.identityId.toLowerCase()) ||
    (typeof user.email === 'string' && emailHash(user.email) === guards.get(user.identityId.toLowerCase())));

@injectable()
/**
 * Cache service
 *
 * This service is used to group all application caches and return them by their global identifier
 */
export class CacheService {
  private cacheConfigMap: CacheConfigType;
  private redis: ReturnType<typeof createClient>;

  constructor(
    @inject(SHARED_SYMBOLS.RedisService) private redisService: RedisService,
    @inject(SHARED_SYMBOLS.LoggerService) private logger: LoggerService
  ) {
    this.redis = this.redisService.client;
    // Setting the cacheConfigMap here before connecting so that it's already available at injection time
    this.cacheConfigMap = {
      IdentityUserInfo: new RedisCache<IdentityUserInfo>(this.redis, this.logger, 'IdentityUserInfo'),
      IrSchema: new RedisCache<number>(this.redis, this.logger, 'IrSchema')
    };
  }

  /**
   * returns a cache for a given domain type
   * @param cacheId the cache global identifier
   * @returns the cache
   */
  get<T extends keyof CacheConfigType>(cacheId: T): CacheConfigType[T] {
    return this.cacheConfigMap[cacheId];
  }

  /** A failed guard read must bypass profile caching, not trust a potentially stale value. */
  async getIdentityEmailGuards(ids: string[]): Promise<IdentityEmailGuards | undefined> {
    try {
      const values = ids.length ? await this.redis.mGet(ids.map(emailGuardKey)) : [];
      return new Map(
        ids.map((id, index) => {
          const hash: unknown = values[index] ? JSON.parse(values[index]!).hash : '';
          if (typeof hash !== 'string' || (hash !== '' && !/^[a-f0-9]{64}$/.test(hash)))
            throw new Error('Invalid email guard');
          return [id.toLowerCase(), hash];
        })
      );
    } catch (error) {
      this.logger.error('Identity email freshness unavailable; bypassing profile cache', error);
      return undefined;
    }
  }

  /** Persist before PATCH; the lease exceeds the existing 200-second interactive request budget. */
  async beginIdentityEmailUpdate(identityId: string, email: string): Promise<IdentityEmailUpdate> {
    const value = JSON.stringify({
      hash: emailHash(email),
      operation: randomUUID(),
      writingUntil: Date.now() + 260_000
    });
    const previous = await this.redis.eval(
      `
      local previous = redis.call('GET', KEYS[1])
      if previous and cjson.decode(previous).writingUntil > tonumber(ARGV[2]) then return false end
      redis.call('SET', KEYS[1], ARGV[1])
      redis.call('DEL', KEYS[2], KEYS[3])
      return previous or ''`,
      {
        keys: [
          emailGuardKey(identityId),
          `IdentityUserInfo_${identityId}`,
          `IdentityUserInfo_${identityId.toLowerCase()}`
        ],
        arguments: [value, String(Date.now())]
      }
    );
    if (typeof previous !== 'string') throw new Error('An email update is already in progress');
    return { identityId, value, previous: previous || null };
  }

  /** CAS prevents a late completion/failure from replacing a newer update's expected email. */
  async finishIdentityEmailUpdate(update: IdentityEmailUpdate, rollback = false): Promise<boolean> {
    const state = rollback
      ? { hash: update.previous ? JSON.parse(update.previous).hash : '', operation: randomUUID(), writingUntil: 0 }
      : { ...JSON.parse(update.value), writingUntil: 0 };
    return (
      (await this.redis.eval(
        `
      if redis.call('GET', KEYS[1]) ~= ARGV[1] then return 0 end
      redis.call('SET', KEYS[1], ARGV[2])
      return 1`,
        {
          keys: [emailGuardKey(update.identityId)],
          arguments: [update.value, JSON.stringify(state)]
        }
      )) === 1
    );
  }
}
