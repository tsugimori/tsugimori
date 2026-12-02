import { SetupError } from '@tsugimori/plugin-sdk';
import { win32 } from 'node:path';
import { promisify } from 'node:util';
import { inflateRaw } from 'node:zlib';

const inflate = promisify(inflateRaw);
const entryLimit = 192 * 1024 * 1024;
const endRecordSize = 22;
const centralHeaderSize = 46;
const localHeaderSize = 30;

type Entry = {
  compressedSize: number;
  flags: number;
  localOffset: number;
  method: number;
  size: number;
};

function invalidArchive() {
  return new SetupError(
    'Could not extract the Bitwarden CLI from its ZIP archive.',
  );
}

function endRecord(archive: Buffer) {
  const start = archive.length - endRecordSize;
  const limit = Math.max(0, start - 0xffff);
  for (let offset = start; offset >= limit; offset--) {
    if (
      archive.readUInt32LE(offset) === 0x06054b50 &&
      offset + endRecordSize + archive.readUInt16LE(offset + 20) ===
        archive.length
    )
      return offset;
  }
  throw invalidArchive();
}

export async function extractBinary(archive: Buffer, filename: string) {
  const end = endRecord(archive);
  const count = archive.readUInt16LE(end + 10);
  const centralSize = archive.readUInt32LE(end + 12);
  const centralOffset = archive.readUInt32LE(end + 16);
  if (
    archive.readUInt32LE(end + 4) !== 0 ||
    archive.readUInt16LE(end + 8) !== count ||
    centralOffset + centralSize !== end
  )
    throw invalidArchive();

  let offset = centralOffset;
  let binary: Entry | undefined;
  for (let index = 0; index < count; index++) {
    const nameOffset = offset + centralHeaderSize;
    if (nameOffset > end || archive.readUInt32LE(offset) !== 0x02014b50)
      throw invalidArchive();
    const nameEnd = nameOffset + archive.readUInt16LE(offset + 28);
    const next =
      nameEnd +
      archive.readUInt16LE(offset + 30) +
      archive.readUInt16LE(offset + 32);
    if (next > end || archive.readUInt16LE(offset + 34) !== 0)
      throw invalidArchive();
    const name = archive.toString('utf8', nameOffset, nameEnd);
    if (
      !name ||
      win32.isAbsolute(name) ||
      name.includes(':') ||
      name.includes('\0') ||
      name.split(/[/\\]/).includes('..')
    )
      throw new SetupError(
        'Could not extract the Bitwarden CLI. The ZIP contains an unsafe entry path.',
      );

    const compressedSize = archive.readUInt32LE(offset + 20);
    const size = archive.readUInt32LE(offset + 24);
    if (compressedSize > entryLimit || size > entryLimit)
      throw new SetupError(
        'Could not extract the Bitwarden CLI. A ZIP entry exceeds the size limit.',
      );
    if (name === filename) {
      if (binary) throw invalidArchive();
      binary = {
        compressedSize,
        flags: archive.readUInt16LE(offset + 8),
        localOffset: archive.readUInt32LE(offset + 42),
        method: archive.readUInt16LE(offset + 10),
        size,
      };
    }
    offset = next;
  }
  if (offset !== end || !binary) throw invalidArchive();

  const { compressedSize, flags, localOffset, method, size } = binary;
  const nameOffset = localOffset + localHeaderSize;
  // Allow deflate options, a trailing data descriptor, and UTF-8 names.
  if (
    !size ||
    (flags & ~0x080e) !== 0 ||
    nameOffset > centralOffset ||
    archive.readUInt32LE(localOffset) !== 0x04034b50 ||
    archive.readUInt16LE(localOffset + 6) !== flags ||
    archive.readUInt16LE(localOffset + 8) !== method
  )
    throw invalidArchive();
  const nameEnd = nameOffset + archive.readUInt16LE(localOffset + 26);
  const dataOffset = nameEnd + archive.readUInt16LE(localOffset + 28);
  const dataEnd = dataOffset + compressedSize;
  if (
    dataEnd > centralOffset ||
    archive.toString('utf8', nameOffset, nameEnd) !== filename
  )
    throw invalidArchive();

  const data = archive.subarray(dataOffset, dataEnd);
  if (method === 0 && data.length === size) return data;
  if (method === 8) {
    try {
      const result = await inflate(data, { maxOutputLength: size });
      if (result.length === size) return result;
    } catch {
      // Report a fixed message for malformed ZIP data.
    }
  }
  throw invalidArchive();
}
