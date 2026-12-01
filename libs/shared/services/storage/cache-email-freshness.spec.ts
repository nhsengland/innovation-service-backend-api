import { createHash } from 'crypto';
import { CacheService, matchesIdentityEmailGuard } from './cache.service';

describe('Identity email freshness cache guard (isolated)', () => {
  let redis: { mGet: jest.Mock; eval: jest.Mock };
  let sut: CacheService;
  beforeEach(() => {
    redis = { mGet: jest.fn(), eval: jest.fn() };
    sut = new CacheService({ client: redis } as any, { log: jest.fn(), error: jest.fn() } as any);
  });

  it('uses a canonical identity key and hashes normalized emails without persisting the address', async () => {
    redis.eval.mockResolvedValue('');
    const update = await sut.beginIdentityEmailUpdate('ABC', ' New@Example.Test ');
    const state = JSON.parse(update.value);
    expect(state.hash).toBe(createHash('sha256').update('new@example.test').digest('hex'));
    expect(update.value).not.toContain('Example');
    expect(redis.eval.mock.calls[0][1].keys).toEqual([
      'IdentityEmailFreshness_abc',
      'IdentityUserInfo_ABC',
      'IdentityUserInfo_abc'
    ]);
    expect(state.writingUntil).toBeGreaterThan(Date.now() + 200_000);
  });

  it('does not swallow a failed guard write before Graph can change', async () => {
    redis.eval.mockRejectedValue(new Error('Redis unavailable'));
    await expect(sut.beginIdentityEmailUpdate('id', 'new@example.test')).rejects.toThrow('Redis unavailable');
  });

  it('rejects an already active writing lease', async () => {
    redis.eval.mockResolvedValue(null);
    await expect(sut.beginIdentityEmailUpdate('id', 'new@example.test')).rejects.toThrow('already in progress');
  });

  it('does not treat a failed or corrupt guard read as an unguarded cache hit', async () => {
    redis.mGet.mockRejectedValueOnce(new Error('Redis unavailable'));
    expect(await sut.getIdentityEmailGuards(['id'])).toBeUndefined();
    redis.mGet.mockResolvedValueOnce(['{"hash":"corrupt"}']);
    expect(await sut.getIdentityEmailGuards(['id'])).toBeUndefined();
    expect(matchesIdentityEmailGuard({ identityId: 'id', email: 'old@example.test' } as any, undefined)).toBe(false);
  });

  it('retains the expected hash when the writing lease completes', async () => {
    redis.eval.mockResolvedValueOnce('').mockResolvedValueOnce(1);
    const update = await sut.beginIdentityEmailUpdate('id', 'new@example.test');
    await expect(sut.finishIdentityEmailUpdate(update)).resolves.toBe(true);
    const call = redis.eval.mock.calls[1][1];
    expect(call.arguments[0]).toBe(update.value);
    const state = JSON.parse(call.arguments[1]);
    expect(state.hash).toBe(JSON.parse(update.value).hash);
    expect(state.writingUntil).toBe(0);
  });

  it('restores previous intent under a new token so stale completions cannot reuse it', async () => {
    const previous = JSON.stringify({
      hash: createHash('sha256').update('old@example.test').digest('hex'),
      operation: 'previous',
      writingUntil: 0
    });
    redis.eval.mockResolvedValueOnce(previous).mockResolvedValueOnce(1);
    const update = await sut.beginIdentityEmailUpdate('id', 'new@example.test');
    await expect(sut.finishIdentityEmailUpdate(update, true)).resolves.toBe(true);
    const state = JSON.parse(redis.eval.mock.calls[1][1].arguments[1]);
    expect(state.hash).toBe(JSON.parse(previous).hash);
    expect(state.operation).not.toBe('previous');
    expect(state.operation).not.toBe(JSON.parse(update.value).operation);
  });

  it('accepts only actual Graph email matching the persisted expectation, regardless of UUID casing', async () => {
    const hash = createHash('sha256').update('new@example.test').digest('hex');
    redis.mGet.mockResolvedValue([JSON.stringify({ hash })]);
    const guards = await sut.getIdentityEmailGuards(['ABC']);
    expect(matchesIdentityEmailGuard({ identityId: 'abc', email: ' NEW@example.test ' } as any, guards)).toBe(true);
    expect(matchesIdentityEmailGuard({ identityId: 'ABC', email: 'old@example.test' } as any, guards)).toBe(false);
  });
});
