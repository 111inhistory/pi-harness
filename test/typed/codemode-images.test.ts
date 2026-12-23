import assert from 'node:assert/strict';
import { lstat, mkdir, mkdtemp, open, readdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { basename, dirname, join, win32 } from 'node:path';
import test from 'node:test';
import type { ImageContent, TextContent } from '@earendil-works/pi-ai';
import {
  MAX_IMAGE_BYTES,
  decodeImage,
  displayImages,
  saveImage,
} from '../../src/capability/codemode-images.ts';

// The same 2x2 solid color encoded in each accepted format.
const PNG_BYTES = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAIAAAACCAIAAAD91JpzAAAAFklEQVR42mOMXHOIgYGBiYGBgYGBAQAVFQHL+ze5ywAAAABJRU5ErkJggg==', 'base64');
const JPEG_BYTES = Buffer.from(
  '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAgGBgcGBQgHBwcJCQgKDBQNDAsLDBkSEw8UHRofHh0aHBwgJC4nICIsIxwcKDcpLDAxNDQ0Hyc5PTgyPC4zNDL/'
  + '2wBDAQkJCQwLDBgNDRgyIRwhMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjIyMjL/wAARCAACAAIDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/'
  + 'xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAABQb/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCsAWTL/9k=', 'base64');
const GIF_BYTES = Buffer.from('R0lGODdhAgACAIEAAFmswgAAAAAAAAAAACwAAAAAAgACAAAIBgABCAQQEAA7', 'base64');
const WEBP_BYTES = Buffer.from('UklGRjYAAABXRUJQVlA4ICoAAACQAQCdASoCAAIAAUAmJaACdLoAA5gA/ukiH6uxPhQgn/zYH7efbzwsAAA=', 'base64');

function imageBlock(bytes: Buffer, mimeType: string): ImageContent {
  return { type: 'image', data: bytes.toString('base64'), mimeType };
}

function savedPathOf(label: string): string | undefined {
  const prefix = '[Image saved to ';
  if (!label.startsWith(prefix)) return undefined;
  const suffix = label.lastIndexOf(' (');
  return suffix > prefix.length ? label.slice(prefix.length, suffix) : undefined;
}

function collectSavedPaths(result: readonly (TextContent | ImageContent)[]): string[] {
  const paths: string[] = [];
  for (const item of result) {
    if (item.type !== 'text') continue;
    const saved = savedPathOf(item.text);
    if (saved !== undefined) paths.push(saved);
  }
  return paths;
}

async function removeSaved(result: readonly (TextContent | ImageContent)[]): Promise<void> {
  for (const filePath of new Set(collectSavedPaths(result))) {
    await rm(filePath, { force: true });
  }
}

test('displayImages labels each image, writes one private temp file per distinct image, and dedupes in-result', async (t) => {
  const png = imageBlock(PNG_BYTES, 'image/png');
  const jpeg = imageBlock(JPEG_BYTES, 'image/jpeg');
  const result = await displayImages([png, jpeg, png], new AbortController().signal);
  t.after(() => removeSaved(result));

  assert.equal(result.length, 6);
  for (let index = 0; index < 3; index++) {
    const label = result[index * 2]!;
    const image = result[index * 2 + 1]!;
    assert.equal(label.type, 'text');
    assert.equal(image.type, 'image');
    assert.equal(image, [png, jpeg, png][index]);
  }

  const labels = result.filter((item): item is TextContent => item.type === 'text').map((item) => item.text);
  const pngPaths = [labels[0]!, labels[2]!].map((label) => savedPathOf(label));
  const jpegPath = savedPathOf(labels[1]!);
  assert.ok(pngPaths[0]);
  assert.equal(pngPaths[1], pngPaths[0], 'duplicate data reuses one label and file');
  assert.ok(jpegPath);
  assert.notEqual(pngPaths[0], jpegPath);

  assert.match(labels[0]!, new RegExp(`^\\[Image saved to .+ \\(image/png, ${PNG_BYTES.length}B\\)\\]$`));
  assert.match(labels[1]!, new RegExp(`^\\[Image saved to .+ \\(image/jpeg, ${JPEG_BYTES.length}B\\)\\]$`));
  assert.doesNotMatch(labels[0]!, new RegExp(png.data.slice(0, 24)));

  assert.equal(dirname(pngPaths[0]!), tmpdir());
  assert.match(basename(pngPaths[0]!), /^pi-codemode-[0-9a-f]{16}\.png$/);
  assert.match(basename(jpegPath!), /^pi-codemode-[0-9a-f]{16}\.jpg$/);
  assert.deepEqual(await readFile(pngPaths[0]!), PNG_BYTES);
  assert.deepEqual(await readFile(jpegPath!), JPEG_BYTES);

  const files = new Set([pngPaths[0]!, jpegPath!]);
  assert.equal(files.size, 2);
  if (process.platform !== 'win32') {
    for (const filePath of files) {
      const info = await stat(filePath);
      assert.equal(info.mode & 0o777, 0o600);
    }
  }
});

test('displayImages dedupes only within one result', async (t) => {
  const png = imageBlock(PNG_BYTES, 'image/png');
  const signal = new AbortController().signal;
  const first = await displayImages([png], signal);
  const second = await displayImages([png], signal);
  t.after(() => Promise.all([removeSaved(first), removeSaved(second)]));

  const firstPath = savedPathOf((first[0] as TextContent).text);
  const secondPath = savedPathOf((second[0] as TextContent).text);
  assert.ok(firstPath);
  assert.ok(secondPath);
  assert.notEqual(firstPath, secondPath);
  assert.deepEqual(await readFile(firstPath), PNG_BYTES);
  assert.deepEqual(await readFile(secondPath), PNG_BYTES);
});

test('displayImages preserves the image when temporary saving fails', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-codemode-images-fail-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const missing = join(root, 'missing-temp-dir');
  const previous = {
    TMPDIR: process.env['TMPDIR'],
    TEMP: process.env['TEMP'],
    TMP: process.env['TMP'],
  };
  process.env['TMPDIR'] = missing;
  process.env['TEMP'] = missing;
  process.env['TMP'] = missing;
  try {
    const png = imageBlock(PNG_BYTES, 'image/png');
    const jpeg = imageBlock(JPEG_BYTES, 'image/jpeg');
    const result = await displayImages([png, jpeg], new AbortController().signal);
    assert.equal(result.length, 4);
    const label = result[0]!;
    assert.equal(label.type, 'text');
    if (label.type === 'text') {
      assert.match(label.text, /^\[Image \(image\/png, \d+B\) could not be saved: .+\]$/);
    }
    assert.equal(result[1], png);
    assert.equal(result[2]!.type, 'text');
    assert.equal(result[3], jpeg);
    assert.deepEqual(collectSavedPaths(result), []);
  } finally {
    for (const [key, value] of Object.entries(previous)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  }
});

test('displayImages preserves invalid image blocks and reports the decode failure', async () => {
  const invalid: ImageContent = {
    type: 'image',
    data: Buffer.from('not an image').toString('base64'),
    mimeType: 'image/png',
  };
  const result = await displayImages([invalid], new AbortController().signal);
  assert.equal(result.length, 2);
  const label = result[0]!;
  assert.equal(label.type, 'text');
  if (label.type === 'text') {
    assert.match(label.text, /^\[Image could not be saved: Image data is not a supported PNG, JPEG, GIF, or WebP image\.\]$/);
  }
  assert.equal(result[1], invalid);
});

test('displayImages honors an aborted signal without writing a temp file', async () => {
  const controller = new AbortController();
  controller.abort();
  const png = imageBlock(PNG_BYTES, 'image/png');
  const result = await displayImages([png], controller.signal);
  assert.equal(result.length, 2);
  const label = result[0]!;
  assert.equal(label.type, 'text');
  if (label.type === 'text') {
    assert.match(label.text, /^\[Image \(image\/png, \d+B\) could not be saved: .*abort.*\]$/i);
  }
  assert.equal(result[1], png);
  assert.deepEqual(collectSavedPaths(result), []);
});

test('saveImage writes exact bytes to relative and absolute targets with default mode', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-codemode-save-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const nested = join(root, 'nested');
  await mkdir(nested);
  const signal = new AbortController().signal;

  const relative = join('nested', 'cover.PNG');
  const pngResult = await saveImage(root, relative, imageBlock(PNG_BYTES, 'image/png'), signal);
  assert.deepEqual(pngResult, {
    path: join(root, relative),
    mimeType: 'image/png',
    bytes: PNG_BYTES.length,
  });
  assert.deepEqual(await readFile(pngResult.path), PNG_BYTES);
  if (process.platform !== 'win32') {
    const info = await stat(pngResult.path);
    assert.equal(info.mode & 0o777, 0o666 & ~process.umask());
  }

  const absolute = join(root, 'absolute.jpeg');
  const jpegResult = await saveImage(root, absolute, imageBlock(JPEG_BYTES, 'image/jpeg'), signal);
  assert.deepEqual(jpegResult, {
    path: absolute,
    mimeType: 'image/jpeg',
    bytes: JPEG_BYTES.length,
  });
  assert.deepEqual(await readFile(absolute), JPEG_BYTES);
});

test('saveImage requires an existing parent and validates path and block before writing', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-codemode-save-invalid-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const png = imageBlock(PNG_BYTES, 'image/png');

  await assert.rejects(saveImage(root, join('missing', 'cover.png'), png, signal), { code: 'ENOENT' });
  await assert.rejects(stat(join(root, 'missing')), { code: 'ENOENT' });

  for (const invalid of ['', '   ', null, 17, {}, '\0.png']) {
    await assert.rejects(saveImage(root, invalid, png, signal), /path/i);
  }

  await assert.rejects(saveImage(root, 'cover.jpg', png, signal), /must end with \.png/);
  await assert.rejects(stat(join(root, 'cover.jpg')), { code: 'ENOENT' });

  await assert.rejects(
    saveImage(root, 'cover.png', { type: 'image', data: '***', mimeType: 'image/png' }, signal),
    /not valid base64/,
  );
  await assert.rejects(stat(join(root, 'cover.png')), { code: 'ENOENT' });
});

test('saveImage never overwrites and competing exclusive creates have one winner', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-codemode-save-race-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const firstBytes = Buffer.concat([PNG_BYTES, Buffer.from('first')]);
  const secondBytes = Buffer.concat([PNG_BYTES, Buffer.from('second')]);
  const target = join(root, 'race.png');

  const [first, second] = await Promise.allSettled([
    saveImage(root, 'race.png', imageBlock(firstBytes, 'image/png'), signal),
    saveImage(root, 'race.png', imageBlock(secondBytes, 'image/png'), signal),
  ]);
  const outcomes = [first, second];
  assert.equal(outcomes.filter((outcome) => outcome.status === 'fulfilled').length, 1);
  const rejected = outcomes.find((outcome) => outcome.status === 'rejected');
  assert.ok(rejected && rejected.status === 'rejected');
  assert.equal(rejected.reason.code, 'EEXIST');

  const expected = first.status === 'fulfilled' ? firstBytes : secondBytes;
  assert.deepEqual(await readFile(target), expected);

  await assert.rejects(saveImage(root, 'race.png', imageBlock(PNG_BYTES, 'image/png'), signal), { code: 'EEXIST' });
  assert.deepEqual(await readFile(target), expected);
});

test('saveImage does not follow or overwrite symlinks', { skip: process.platform === 'win32' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-codemode-save-link-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const original = join(root, 'original.png');
  await writeFile(original, PNG_BYTES);
  const link = join(root, 'link.png');
  await symlink(original, link);

  await assert.rejects(
    saveImage(root, 'link.png', imageBlock(Buffer.concat([PNG_BYTES, Buffer.from('x')]), 'image/png'), signal),
    { code: 'EEXIST' },
  );
  assert.deepEqual(await readFile(original), PNG_BYTES);
  assert.equal((await lstat(link)).isSymbolicLink(), true);

  const danglingTarget = join(root, 'missing-target.png');
  const danglingLink = join(root, 'dangling.png');
  await symlink(danglingTarget, danglingLink);
  await assert.rejects(saveImage(root, 'dangling.png', imageBlock(PNG_BYTES, 'image/png'), signal), { code: 'EEXIST' });
  assert.equal((await lstat(danglingLink)).isSymbolicLink(), true);
  await assert.rejects(stat(danglingTarget), { code: 'ENOENT' });
});

test('saveImage accepts special path characters', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-codemode-save-paths-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const directory = '目录 一';
  await mkdir(join(root, directory));
  const special = join(directory, '雪山 图 (1).png');
  const saved = await saveImage(root, special, imageBlock(PNG_BYTES, 'image/png'), signal);
  assert.equal(saved.path, join(root, special));
  assert.deepEqual(await readFile(saved.path), PNG_BYTES);
});

test('saveImage rejects Windows device names, streams, and namespaces', { skip: process.platform !== 'win32' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-codemode-save-paths-win-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const png = imageBlock(PNG_BYTES, 'image/png');
  for (const dangerous of [
    'image.png:stream.png',
    'CON.png',
    join('nested', 'nul.png'),
    '\\\\?\\C:\\tmp\\image.png',
    '\\\\.\\C:\\tmp\\image.png',
    '\\??\\C:\\tmp\\image.png',
  ]) {
    await assert.rejects(saveImage(root, dangerous, png, signal), /device|stream|namespace/i);
  }
  assert.deepEqual(await readdir(root), []);
});

test('saveImage allows POSIX names that resemble Windows devices or streams', { skip: process.platform === 'win32' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-codemode-save-paths-posix-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = new AbortController().signal;
  const png = imageBlock(PNG_BYTES, 'image/png');
  for (const name of ['CON.png', 'image.png:stream.png']) {
    const saved = await saveImage(root, name, png, signal);
    assert.equal(saved.path, join(root, name));
    assert.deepEqual(await readFile(saved.path), PNG_BYTES);
  }
});

test('saveImage checks cancellation and removes its own partial file', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-codemode-save-abort-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const png = imageBlock(PNG_BYTES, 'image/png');
  const isAbort = (error: unknown) => (error as { name?: unknown }).name === 'AbortError';

  const cancelledBefore = new AbortController();
  cancelledBefore.abort();
  await assert.rejects(saveImage(root, 'before.png', png, cancelledBefore.signal), isAbort);
  await assert.rejects(stat(join(root, 'before.png')), { code: 'ENOENT' });

  const cancelledDuring = new AbortController();
  const pending = saveImage(root, 'during.png', png, cancelledDuring.signal);
  cancelledDuring.abort();
  await assert.rejects(pending, isAbort);
  await assert.rejects(stat(join(root, 'during.png')), { code: 'ENOENT' });
});

test('saveImage cleanup leaves a replacement file untouched', { skip: process.platform === 'win32' }, async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'pi-codemode-save-owner-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const target = join(root, 'owned.png');
  const probe = await open(join(root, 'probe'), 'w');
  const proto = Object.getPrototypeOf(probe) as {
    writeFile: (...args: unknown[]) => Promise<void>;
  };
  await probe.close();
  await rm(join(root, 'probe'));
  const originalWriteFile = proto.writeFile;
  const replacement = Buffer.from('replacement image bytes');
  try {
    proto.writeFile = async function (this: unknown) {
      await rm(target, { force: true });
      await writeFile(target, replacement);
      throw new Error('simulated write failure');
    };
    await assert.rejects(
      saveImage(root, 'owned.png', imageBlock(PNG_BYTES, 'image/png'), new AbortController().signal),
      /simulated write failure/,
    );
  } finally {
    proto.writeFile = originalWriteFile;
  }
  assert.deepEqual(await readFile(target), replacement);
});

test('decodeImage validates PNG, JPEG, GIF, and WebP bytes and returns canonical metadata', () => {
  const cases = [
    { bytes: PNG_BYTES, mimeType: 'image/png', extension: '.png' },
    { bytes: JPEG_BYTES, mimeType: 'image/jpeg', extension: '.jpg' },
    { bytes: GIF_BYTES, mimeType: 'image/gif', extension: '.gif' },
    { bytes: WEBP_BYTES, mimeType: 'image/webp', extension: '.webp' },
  ];
  for (const entry of cases) {
    const decoded = decodeImage(imageBlock(entry.bytes, entry.mimeType));
    assert.deepEqual(decoded.bytes, entry.bytes);
    assert.equal(decoded.mimeType, entry.mimeType);
    assert.equal(decoded.extension, entry.extension);
  }

  const wrapped = imageBlock(PNG_BYTES, 'image/png');
  const withWhitespace: ImageContent = {
    ...wrapped,
    data: `${wrapped.data.slice(0, 12)}\n${wrapped.data.slice(12)}`,
  };
  assert.deepEqual(decodeImage(withWhitespace).bytes, PNG_BYTES);
});

test('decodeImage validates target path extensions including jpg and jpeg without writing', () => {
  const png = imageBlock(PNG_BYTES, 'image/png');
  const jpeg = imageBlock(JPEG_BYTES, 'image/jpeg');
  assert.equal(decodeImage(png, join('assets', 'mascot.png')).mimeType, 'image/png');
  assert.equal(decodeImage(png, join('assets', 'mascot.PNG')).extension, '.png');
  assert.equal(decodeImage(jpeg, join('assets', 'mascot.jpg')).extension, '.jpg');
  assert.equal(decodeImage(jpeg, join('assets', 'mascot.jpeg')).extension, '.jpg');
  assert.equal(decodeImage(jpeg, join('assets', 'mascot.JPEG')).extension, '.jpg');

  assert.throws(
    () => decodeImage(png, join('assets', 'mascot.jpg')),
    /must end with \.png/,
  );
  assert.throws(
    () => decodeImage(jpeg, join('assets', 'mascot.png')),
    /must end with \.jpg or \.jpeg/,
  );
  assert.throws(() => decodeImage(png, join('assets', 'mascot')), /must end with \.png/);
  assert.throws(() => decodeImage(png, join('assets', 'mascot.bmp')), /must end with \.png/);
});

test('decodeImage validates Windows target path extensions on Windows', { skip: process.platform !== 'win32' }, () => {
  const jpeg = imageBlock(JPEG_BYTES, 'image/jpeg');
  assert.equal(decodeImage(jpeg, win32.join('C:\\temp\\dir.v1', 'mascot.jpeg')).extension, '.jpg');
  assert.throws(() => decodeImage(jpeg, win32.join('C:\\temp\\dir.v1', 'mascot.png')), /must end with/);
});

test('decodeImage rejects unsupported formats, mismatched types, malformed blocks, and oversized data', () => {
  const png = imageBlock(PNG_BYTES, 'image/png');
  const jpeg = imageBlock(JPEG_BYTES, 'image/jpeg');

  assert.throws(() => decodeImage(null), /must be an object/);
  assert.throws(() => decodeImage([]), /must be an object/);
  assert.throws(() => decodeImage({ type: 'text', text: 'x' }), /type "image"/);
  assert.throws(() => decodeImage({ type: 'image', data: '', mimeType: 'image/png' }), /non-empty base64/);
  assert.throws(() => decodeImage({ type: 'image', data: png.data }), /mimeType/);
  assert.throws(() => decodeImage({ ...png, data: '***' }), /not valid base64/);
  assert.throws(() => decodeImage({ ...png, data: 'AAA' }), /not valid base64/);

  const jpegLs = Buffer.from('ffd8fff7e0000000ffd9', 'hex');
  assert.throws(
    () => decodeImage(imageBlock(jpegLs, 'image/jpeg')),
    /not a supported PNG, JPEG, GIF, or WebP/,
  );
  assert.throws(
    () => decodeImage({ ...png, mimeType: 'image/jpeg' }),
    /does not match the detected image\/png/,
  );
  assert.throws(
    () => decodeImage({ ...jpeg, mimeType: 'image/jpg' }),
    /does not match the detected image\/jpeg/,
  );
  assert.throws(
    () => decodeImage({ ...png, data: Buffer.from('plain text').toString('base64') }),
    /not a supported PNG, JPEG, GIF, or WebP/,
  );

  const tooLargeBase64Length = 4 * Math.ceil(MAX_IMAGE_BYTES / 3) + 4;
  assert.throws(
    () => decodeImage({ ...png, data: 'A'.repeat(tooLargeBase64Length) }),
    /maximum decoded size/,
  );
});
