/** Zip sans compression : assez pour `parseGtfs`. */
export function zipOf(files: Record<string, string>) {
  const enc = new TextEncoder(), local: number[] = [], central: number[] = [];
  const u16 = (n: number) => [n & 255, n >> 8 & 255];
  const u32 = (n: number) => [...u16(n & 65535), ...u16(n >>> 16)];
  for (const [name, text] of Object.entries(files)) {
    const n = enc.encode(name), d = enc.encode(text), at = local.length;
    const sizes = [...u32(d.length), ...u32(d.length), ...u16(n.length)];
    local.push(...u32(0x04034b50), ...Array(14).fill(0), ...sizes, 0, 0);
    local.push(...n, ...d);
    central.push(...u32(0x02014b50), ...Array(16).fill(0), ...sizes);
    central.push(...Array(12).fill(0), ...u32(at), ...n);
  }
  const count = u16(Object.keys(files).length);
  const end = [...u32(0x06054b50), 0, 0, 0, 0, ...count, ...count];
  end.push(...u32(central.length), ...u32(local.length), 0, 0);
  return new Uint8Array([...local, ...central, ...end]);
}
