/**
 * Schema-less protobuf wire-format reading, for stores that keep protobuf
 * blobs without publishing their .proto (agy's conversation databases).
 *
 * Fail-closed: a truncated or malformed buffer yields null rather than a
 * partial field list, so a caller can never read a counter from bytes that
 * were not a message. Varints are decoded into a JS number (exact below
 * 2^53, which every token counter is).
 */

export type WireValue =
  | { wire: 0; value: number }
  | { wire: 1 | 5; value: Buffer }
  | { wire: 2; value: Buffer };

export type WireField = WireValue & { field: number };

function varint(buf: Buffer, at: number): [number, number] | null {
  let value = 0;
  let scale = 1;
  for (let i = 0; i < 10; i += 1) {
    if (at >= buf.length) return null;
    const b = buf[at];
    at += 1;
    value += (b & 0x7f) * scale;
    if ((b & 0x80) === 0) return [value, at];
    scale *= 128;
  }
  return null;
}

/** Every top-level field of `buf`, in order; null when it is not a message. */
export function fields(buf: Buffer): WireField[] | null {
  const out: WireField[] = [];
  let at = 0;
  while (at < buf.length) {
    const key = varint(buf, at);
    if (key === null) return null;
    at = key[1];
    const field = Math.floor(key[0] / 8);
    const wire = key[0] % 8;
    if (field === 0) return null;
    if (wire === 0) {
      const v = varint(buf, at);
      if (v === null) return null;
      out.push({ field, wire, value: v[0] });
      at = v[1];
    } else if (wire === 1 || wire === 5) {
      const size = wire === 1 ? 8 : 4;
      if (at + size > buf.length) return null;
      out.push({ field, wire, value: buf.subarray(at, at + size) });
      at += size;
    } else if (wire === 2) {
      const len = varint(buf, at);
      if (len === null) return null;
      at = len[1];
      if (at + len[0] > buf.length) return null;
      out.push({ field, wire, value: buf.subarray(at, at + len[0]) });
      at += len[0];
    } else {
      return null; // groups (3/4) and reserved wire types never occur here
    }
  }
  return out;
}

/** A decoded message: first-occurrence lookups by field number. */
export class Message {
  private constructor(private readonly list: WireField[]) {}

  static parse(buf: Buffer | null | undefined): Message | null {
    if (!buf) return null;
    const list = fields(buf);
    return list === null ? null : new Message(list);
  }

  has(field: number): boolean {
    return this.list.some((f) => f.field === field);
  }

  /** First varint value of `field`, else null. */
  int(field: number): number | null {
    const f = this.list.find((x) => x.field === field && x.wire === 0);
    return f ? (f.value as number) : null;
  }

  /** First length-delimited value of `field` as UTF-8, else null. */
  str(field: number): string | null {
    const f = this.list.find((x) => x.field === field && x.wire === 2);
    return f ? (f.value as Buffer).toString("utf8") : null;
  }

  /** First length-delimited value of `field` decoded as a message, else null. */
  msg(field: number): Message | null {
    const f = this.list.find((x) => x.field === field && x.wire === 2);
    return f ? Message.parse(f.value as Buffer) : null;
  }
}

/** A google.protobuf.Timestamp message ({1: seconds, 2: nanos}) as ISO-8601. */
export function timestamp(m: Message | null): string | null {
  const seconds = m?.int(1);
  if (seconds == null || seconds <= 0) return null;
  const ms = seconds * 1000 + Math.floor((m!.int(2) ?? 0) / 1e6);
  const d = new Date(ms);
  return Number.isNaN(d.getTime()) ? null : d.toISOString();
}
