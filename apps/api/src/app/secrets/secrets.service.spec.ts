import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { openDatabase, type AppDatabase } from '../db/database';
import { secrets } from '../db/schema';
import { SecretCipher } from './secret-cipher';
import { SecretsService } from './secrets.service';

describe('SecretsService', () => {
  let dir: string;
  let db: AppDatabase;
  let service: SecretsService;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'crm-secrets-'));
    db = openDatabase(':memory:');
    service = new SecretsService(
      db,
      new SecretCipher(join(dir, 'secrets.key'), undefined),
    );
  });
  afterEach(() => {
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('stores values encrypted and never returns them', () => {
    const created = service.create({
      name: 'API_TOKEN',
      description: '  Payments  ',
      value: 'sk-secret-value',
    });
    expect(created).toMatchObject({
      name: 'API_TOKEN',
      description: 'Payments',
      length: 15,
      sessions: [],
    });
    expect(JSON.stringify(created)).not.toContain('sk-secret-value');
    const row = db.select().from(secrets).get();
    expect(row?.encrypted).not.toContain('sk-secret-value');
    expect(service.value(service.byName('API_TOKEN') as never)).toBe(
      'sk-secret-value',
    );
  });

  it('keeps the value unless a new one is given', () => {
    const { id } = service.create({ name: 'A', value: 'first-value' });
    service.update(id, { name: 'B', description: 'renamed' });
    const renamed = service.byName('B');
    expect(renamed && service.value(renamed)).toBe('first-value');
    service.update(id, { name: 'B', value: 'second' });
    const replaced = service.byName('B');
    expect(replaced && service.value(replaced)).toBe('second');
    expect(service.get(id).length).toBe(6);
  });

  it('checks names, values and duplicates', () => {
    expect(() => service.create({ name: '1X', value: 'v' })).toThrow(/letters/);
    expect(() => service.create({ name: 'A' })).toThrow(/value/);
    expect(() => service.create({ name: 'A', value: '' })).toThrow(/empty/);
    service.create({ name: 'A', value: 'v' });
    expect(() => service.create({ name: 'A', value: 'w' })).toThrow(/exists/);
    expect(() => service.get('nope')).toThrow(/not found/);
  });
});
