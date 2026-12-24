import { crc32, inflateRawSync } from "node:zlib";

/**
 * Test support: read back what `writeXlsx` wrote (docs/ADR-0024). Not used by the server.
 *
 * It is a reader written from the ZIP and SpreadsheetML specifications, not from the writer, so a
 * test that writes and then reads is a round trip through the formats and not through the same
 * code twice: entries are found through the central directory (as a spreadsheet does), every CRC is
 * checked, and the cells are read out of the sheet XML with their type and style.
 */

export interface ZipEntry {
  readonly name: string;
  readonly data: Buffer;
  readonly method: number;
  readonly dosDate: number;
  readonly dosTime: number;
}

/** Every entry, in central-directory order. Throws on a bad signature, a bad CRC or an unknown method. */
export function readZip(buf: Buffer): ZipEntry[] {
  let end = -1;
  for (let i = buf.length - 22; i >= 0; i -= 1) {
    if (buf.readUInt32LE(i) === 0x06054b50) {
      end = i;
      break;
    }
  }
  if (end < 0) throw new Error("no end-of-central-directory record");
  const count = buf.readUInt16LE(end + 10);
  let p = buf.readUInt32LE(end + 16);
  const out: ZipEntry[] = [];
  for (let n = 0; n < count; n += 1) {
    if (buf.readUInt32LE(p) !== 0x02014b50) throw new Error(`bad central header at ${String(p)}`);
    const method = buf.readUInt16LE(p + 10);
    const dosTime = buf.readUInt16LE(p + 12);
    const dosDate = buf.readUInt16LE(p + 14);
    const crc = buf.readUInt32LE(p + 16);
    const packedSize = buf.readUInt32LE(p + 20);
    const size = buf.readUInt32LE(p + 24);
    const nameLen = buf.readUInt16LE(p + 28);
    const extraLen = buf.readUInt16LE(p + 30);
    const commentLen = buf.readUInt16LE(p + 32);
    const localAt = buf.readUInt32LE(p + 42);
    const name = buf.subarray(p + 46, p + 46 + nameLen).toString("utf8");
    p += 46 + nameLen + extraLen + commentLen;

    if (buf.readUInt32LE(localAt) !== 0x04034b50) throw new Error(`bad local header for ${name}`);
    const dataAt = localAt + 30 + buf.readUInt16LE(localAt + 26) + buf.readUInt16LE(localAt + 28);
    const packed = buf.subarray(dataAt, dataAt + packedSize);
    let data: Buffer;
    if (method === 8) data = inflateRawSync(packed);
    else if (method === 0) data = Buffer.from(packed);
    else throw new Error(`${name}: compression method ${String(method)}`);
    if (data.length !== size) throw new Error(`${name}: size ${String(data.length)}, directory says ${String(size)}`);
    if (crc32(data) !== crc) throw new Error(`${name}: CRC mismatch`);
    out.push({ name, data, method, dosDate, dosTime });
  }
  return out;
}

export interface ReadCell {
  readonly ref: string;
  /** "s" for an inline string, "n" for a number. */
  readonly type: "s" | "n";
  readonly value: string;
  readonly style: number;
}

const unescape = (s: string): string =>
  s.replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", '"').replaceAll("&amp;", "&");

/** The cells of `xl/worksheets/sheet1.xml`, by reference (A1, B1, …). */
export function readSheetCells(xlsx: Buffer): Map<string, ReadCell> {
  const sheet = readZip(xlsx).find((e) => e.name === "xl/worksheets/sheet1.xml");
  if (sheet === undefined) throw new Error("no xl/worksheets/sheet1.xml");
  const xml = sheet.data.toString("utf8");
  const cells = new Map<string, ReadCell>();
  for (const m of xml.matchAll(/<c r="([A-Z]+\d+)"([^>]*)>(.*?)<\/c>/g)) {
    const ref = m[1]!;
    const attrs = m[2]!;
    const inner = m[3]!;
    const style = Number(/ s="(\d+)"/.exec(attrs)?.[1] ?? "0");
    if (/ t="inlineStr"/.test(attrs)) {
      const t = /<t(?: xml:space="preserve")?>(.*?)<\/t>/s.exec(inner);
      cells.set(ref, { ref, type: "s", value: unescape(t?.[1] ?? ""), style });
    } else {
      const v = /<v>(.*?)<\/v>/.exec(inner);
      cells.set(ref, { ref, type: "n", value: v?.[1] ?? "", style });
    }
  }
  return cells;
}
