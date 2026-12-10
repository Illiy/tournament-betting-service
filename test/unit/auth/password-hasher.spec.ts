import {
  ARGON2_OPTIONS,
  PasswordHasher,
} from '../../../apps/api/src/modules/auth/password-hasher.service';

/** §23.9: Argon2id с параметрами OWASP; пароль не хранится в открытом виде. */
describe('PasswordHasher', () => {
  const hasher = new PasswordHasher();
  const password = 'correct horse battery staple';

  it('produces an Argon2id hash with the OWASP parameters and a random salt', async () => {
    const first = await hasher.hash(password);
    const second = await hasher.hash(password);

    expect(first).toMatch(/^\$argon2id\$v=19\$m=19456,t=2,p=1\$/);
    expect(first).not.toContain(password);
    expect(first).not.toBe(second);
    expect(ARGON2_OPTIONS).toMatchObject({ memoryCost: 19_456, timeCost: 2, parallelism: 1 });
  });

  it('verifies the right password and rejects a wrong one', async () => {
    const hash = await hasher.hash(password);

    await expect(hasher.verify(hash, password)).resolves.toBe(true);
    await expect(hasher.verify(hash, `${password}!`)).resolves.toBe(false);
  });

  it('returns false for a corrupted hash instead of throwing', async () => {
    await expect(hasher.verify('not-a-hash', password)).resolves.toBe(false);
  });

  it('spends the same work on an unknown email', async () => {
    await expect(hasher.verifyDummy(password)).resolves.toBeUndefined();
  });
});
