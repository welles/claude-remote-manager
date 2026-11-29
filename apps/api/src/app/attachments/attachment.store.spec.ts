import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  statSync,
  writeFileSync,
} from 'node:fs';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  MAX_FILE_ATTACHMENT_BYTES,
  MAX_IMAGE_ATTACHMENT_BYTES,
} from '@claude-remote-manager/shared-types';
import { testAppConfig } from '../config/app-config';
import { openDatabase, type AppDatabase } from '../db/database';
import { SessionRepository } from '../sessions/session.repository';
import { AttachmentStore, UNCLAIMED_TTL_MS } from './attachment.store';
import { sniffImageType } from './image-type';
import { JPEG_HEAD, pngImage } from './testing/images';

describe('AttachmentStore', () => {
  let dir: string;
  let db: AppDatabase;
  let store: AttachmentStore;
  const files = () => readdirSync(join(dir, 'files', 'attachments'));

  const session = (id: string) =>
    new SessionRepository(db).create({
      id,
      title: null,
      model: null,
      permissionMode: 'default',
      status: 'waiting',
      slug: id,
      pendingMessage: null,
      directories: [
        {
          path: join(dir, id),
          kind: 'scratch',
          repositoryId: null,
          branch: null,
          baseBranch: null,
          state: 'ready',
          setupStatus: 'none',
        },
      ],
    });

  beforeEach(async () => {
    dir = mkdtempSync(join(tmpdir(), 'crm-attachments-'));
    db = openDatabase(':memory:');
    store = new AttachmentStore(testAppConfig(dir), db);
    await store.onModuleInit();
    session('s1');
    session('s2');
  });

  afterEach(() => {
    store.onModuleDestroy();
    db.$client.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('recognizes image types by their content', () => {
    expect(sniffImageType(pngImage())).toBe('image/png');
    expect(sniffImageType(JPEG_HEAD)).toBe('image/jpeg');
    expect(sniffImageType(Buffer.from('GIF89a......'))).toBe('image/gif');
    expect(sniffImageType(Buffer.from('RIFF\0\0\0\0WEBPVP8 '))).toBe(
      'image/webp',
    );
    expect(sniffImageType(Buffer.from('<svg xmlns="..."/>'))).toBeNull();
  });

  it('stores checked images privately', async () => {
    const image = pngImage();
    const attachment = await store.create(
      image,
      'image/png',
      'dir/../shot\n.png',
    );
    expect(attachment).toEqual({
      id: expect.any(String),
      name: 'shot.png',
      mediaType: 'image/png',
      size: image.length,
      kind: 'image',
    });
    const path = join(dir, 'files', 'attachments', attachment.id);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(statSync(join(dir, 'files', 'attachments')).mode & 0o777).toBe(
      0o700,
    );

    for (const [data, type, message] of [
      [Buffer.alloc(0), 'image/png', 'empty'],
      [
        Buffer.alloc(MAX_FILE_ATTACHMENT_BYTES + 1),
        'text/csv',
        'larger than 25 MB',
      ],
    ] as const) {
      await expect(store.create(data, type, null)).rejects.toThrow(message);
    }
    expect(files()).toEqual([attachment.id]);
  });

  it('takes the type of an image from its content, anything else as a file', async () => {
    const image = pngImage();
    // Declared wrongly: its content decides.
    expect(await store.create(image, 'image/jpeg', null)).toMatchObject({
      mediaType: 'image/png',
      kind: 'image',
    });
    const large = Buffer.concat([
      image,
      Buffer.alloc(MAX_IMAGE_ATTACHMENT_BYTES),
    ]);
    for (const [data, type, mediaType] of [
      [Buffer.from('a;b\n1;2\n'), 'text/csv', 'text/csv'],
      [Buffer.from('<svg/>'), 'image/svg+xml', 'image/svg+xml'],
      // Too large for image content.
      [large, 'image/png', 'image/png'],
      // Claims to be an image but is none.
      [Buffer.from('not a png'), 'image/png', 'image/png'],
      [
        Buffer.from('x'),
        'text/html; charset=utf-8',
        'application/octet-stream',
      ],
      [Buffer.from('x'), '', 'application/octet-stream'],
    ] as const) {
      expect(await store.create(data, type, 'f')).toMatchObject({
        mediaType,
        kind: 'file',
        size: data.length,
      });
    }
  });

  it('copies a message’s files where the session can read them', async () => {
    const xlsx = Buffer.from('PK\u0003\u0004 workbook');
    const a = await store.create(
      xlsx,
      'application/vnd.ms-excel',
      'Budget.xlsx',
    );
    const b = await store.create(Buffer.from('1;2'), 'text/csv', 'budget.XLSX');
    const c = await store.create(Buffer.from('?'), 'text/plain', '..');
    const image = await store.create(pngImage(), 'image/png', 'shot.png');
    store.claim([a.id, image.id, b.id, c.id], 's1', 'm1');
    const copies = join(dir, 'workspace', 'attachments', 's1');
    expect(store.sessionFiles('s1')).toBe(copies);

    const agentFiles = await store.agentFiles('s1', 'm1');
    expect(agentFiles).toEqual([
      {
        path: join(copies, 'm1', 'Budget.xlsx'),
        name: 'Budget.xlsx',
        mediaType: 'application/vnd.ms-excel',
        size: xlsx.length,
      },
      {
        path: join(copies, 'm1', 'budget (2).XLSX'),
        name: 'budget (2).XLSX',
        mediaType: 'text/csv',
        size: 3,
      },
      {
        path: join(copies, 'm1', 'file'),
        name: 'file',
        mediaType: 'text/plain',
        size: 1,
      },
    ]);
    expect(readFileSync(agentFiles[0].path)).toEqual(xlsx);
    expect(statSync(agentFiles[0].path).mode & 0o777).toBe(0o644);
    expect(statSync(join(copies, 'm1')).mode & 0o777).toBe(0o755);
    expect(statSync(copies).mode & 0o777).toBe(0o755);
    // Images go as image content only.
    expect(await store.agentImages('s1', 'm1')).toHaveLength(1);
    // Again (a later process): the same copies, a changed one replaced.
    writeFileSync(agentFiles[0].path, 'changed');
    expect(await store.agentFiles('s1', 'm1')).toEqual(agentFiles);
    expect(readFileSync(agentFiles[0].path)).toEqual(xlsx);
    expect(await store.agentFiles('s1', 'm2')).toEqual([]);

    // Copies of removed sessions go with the sweep, a session's with it.
    mkdirSync(join(dir, 'workspace', 'attachments', 'gone'));
    store.sessionFiles('s2');
    await store.sweep();
    expect(readdirSync(join(dir, 'workspace', 'attachments')).sort()).toEqual([
      's1',
      's2',
    ]);
    await store.removeSession('s1');
    expect(existsSync(copies)).toBe(false);
  });

  it('gives uploads to one message for good', async () => {
    const a = await store.create(pngImage(), 'image/png', 'a.png');
    const b = await store.create(pngImage(2, 2), 'image/png', null);
    expect(() => store.check([a.id, b.id])).not.toThrow();
    expect(store.claim([b.id, a.id], 's1', 'm1')).toEqual([b, a]);
    // A repeated send of the same message is fine, another message is not.
    expect(store.claim([b.id, a.id], 's1', 'm1')).toEqual([b, a]);
    expect(() => store.claim([a.id], 's1', 'm2')).toThrow('another message');
    expect(() => store.claim([a.id], 's2', 'm1')).toThrow('another message');
    expect(() => store.check([a.id])).toThrow('another message');
    expect(() => store.claim(['not-an-id'], 's1', 'm3')).toThrow('distinct');
    expect(() => store.claim([a.id, a.id], 's1', 'm3')).toThrow('distinct');
    expect(store.forMessage('s1', 'm1')).toEqual([b, a]);
    expect(store.forSession('s1')).toEqual(new Map([['m1', [b, a]]]));
    expect(await store.agentImages('s1', 'm1')).toEqual([
      { mediaType: 'image/png', data: pngImage(2, 2).toString('base64') },
      { mediaType: 'image/png', data: pngImage().toString('base64') },
    ]);
    expect(store.content(a.id)).toEqual({
      path: join(dir, 'files', 'attachments', a.id),
      attachment: a,
    });
    expect(() => store.content('../../etc/passwd')).toThrow('No such');
  });

  it('removes a session’s images, stale uploads and stray files', async () => {
    const kept = await store.create(pngImage(), 'image/png', null);
    const claimed = await store.create(pngImage(), 'image/png', null);
    const stale = await store.create(pngImage(), 'image/png', null);
    store.claim([claimed.id], 's1', 'm1');
    writeFileSync(join(dir, 'files', 'attachments', 'stray'), 'x');
    await store.sweep(Date.now() + UNCLAIMED_TTL_MS / 2);
    expect(files().sort()).toEqual([kept.id, claimed.id, stale.id].sort());
    await store.sweep(Date.now() + UNCLAIMED_TTL_MS + 60_000);
    expect(files()).toEqual([claimed.id]);
    await store.removeSession('s1');
    expect(files()).toEqual([]);
    expect(store.forSession('s1').size).toBe(0);
    expect(existsSync(join(dir, 'files', 'attachments'))).toBe(true);
  });
});
