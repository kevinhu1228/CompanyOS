/**
 * A zip archive built in memory: each entry deflated (stored when deflate does
 * not make it smaller), UTF-8 names, unix modes, no ZIP64. For a small set of
 * files under a byte cap, such as the config volume download of the file
 * routes. A git repository archive streams from `git archive` instead.
 *
 * Deflate runs on zlib's thread pool, one entry at a time: a large archive
 * does not hold the API's event loop.
 */
import { promisify } from 'node:util';
import { crc32, deflateRaw } from 'node:zlib';

const deflateRawAsync = promisify(deflateRaw) as (bytes: Uint8Array) => Promise<Buffer>;

export interface ZipEntry {
  /** The name in the archive: a relative path with `/` separators. */
  path: string;
  bytes: Uint8Array;
  /** The unix mode, such as `0o100644`. */
  mode: number;
  modified: Date;
}

/** The most entries, and the largest offset, a zip without ZIP64 can name. */
export const ZIP_MAX_ENTRIES = 0xffff;
const ZIP_MAX_OFFSET = 0xffffffff;
/** Version 2.0: deflate. Made by unix (3), so readers apply the mode. */
const VERSION_NEEDED = 20;
const VERSION_MADE_BY = (3 << 8) | VERSION_NEEDED;
/** General purpose flag bit 11: the name is UTF-8. */
const UTF8_NAMES = 0x0800;

/** MS-DOS date and time (2 s resolution, 1980 to 2107), in UTC. */
function dosDateTime(at: Date): { time: number; date: number } {
  const year = Math.min(Math.max(at.getUTCFullYear(), 1980), 2107);
  return {
    time: (at.getUTCHours() << 11) | (at.getUTCMinutes() << 5) | Math.floor(at.getUTCSeconds() / 2),
    date: ((year - 1980) << 9) | ((at.getUTCMonth() + 1) << 5) | at.getUTCDate(),
  };
}

/** The zip of `entries`, in order. Rejects with a RangeError past the limits of a zip without ZIP64. */
export async function zipArchive(entries: readonly ZipEntry[]): Promise<Buffer<ArrayBuffer>> {
  if (entries.length > ZIP_MAX_ENTRIES) throw new RangeError(`A zip holds at most ${ZIP_MAX_ENTRIES} entries`);
  const parts: Uint8Array[] = [];
  const directory: Uint8Array[] = [];
  let offset = 0;
  for (const entry of entries) {
    const name = Buffer.from(entry.path, 'utf8');
    const deflated = await deflateRawAsync(entry.bytes);
    const stored = deflated.byteLength >= entry.bytes.byteLength;
    const data = stored ? entry.bytes : deflated;
    const method = stored ? 0 : 8;
    const crc = crc32(entry.bytes) >>> 0;
    const { time, date } = dosDateTime(entry.modified);

    const local = Buffer.alloc(30);
    local.writeUInt32LE(0x04034b50, 0);
    local.writeUInt16LE(VERSION_NEEDED, 4);
    local.writeUInt16LE(UTF8_NAMES, 6);
    local.writeUInt16LE(method, 8);
    local.writeUInt16LE(time, 10);
    local.writeUInt16LE(date, 12);
    local.writeUInt32LE(crc, 14);
    local.writeUInt32LE(data.byteLength, 18);
    local.writeUInt32LE(entry.bytes.byteLength, 22);
    local.writeUInt16LE(name.byteLength, 26);

    const central = Buffer.alloc(46);
    central.writeUInt32LE(0x02014b50, 0);
    central.writeUInt16LE(VERSION_MADE_BY, 4);
    central.writeUInt16LE(VERSION_NEEDED, 6);
    central.writeUInt16LE(UTF8_NAMES, 8);
    central.writeUInt16LE(method, 10);
    central.writeUInt16LE(time, 12);
    central.writeUInt16LE(date, 14);
    central.writeUInt32LE(crc, 16);
    central.writeUInt32LE(data.byteLength, 20);
    central.writeUInt32LE(entry.bytes.byteLength, 24);
    central.writeUInt16LE(name.byteLength, 28);
    // External attributes: the unix mode in the high 16 bits.
    central.writeUInt32LE(((entry.mode & 0xffff) << 16) >>> 0, 38);
    central.writeUInt32LE(offset, 42);

    parts.push(local, name, data);
    directory.push(central, name);
    offset += local.byteLength + name.byteLength + data.byteLength;
    if (offset > ZIP_MAX_OFFSET) throw new RangeError('A zip without ZIP64 holds at most 4 GiB');
  }
  const directoryBytes = Buffer.concat(directory);
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0);
  end.writeUInt16LE(entries.length, 8);
  end.writeUInt16LE(entries.length, 10);
  end.writeUInt32LE(directoryBytes.byteLength, 12);
  end.writeUInt32LE(offset, 16);
  return Buffer.concat([...parts, directoryBytes, end]);
}
