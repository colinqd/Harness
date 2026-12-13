/**
 * Minimal Server-Sent-Events decoder: feeds `data:` payloads out in order and
 * drops comments, `event:` lines and keep-alives. Chunks may split anywhere.
 */
export class SseDecoder {
  private buffer = "";

  push(chunk: string): string[] {
    this.buffer = (this.buffer + chunk).replace(/\r/g, "");
    const payloads: string[] = [];
    for (;;) {
      const split = this.buffer.indexOf("\n\n");
      if (split < 0) break;
      const payload = takeData(this.buffer.slice(0, split));
      this.buffer = this.buffer.slice(split + 2);
      if (payload !== undefined) payloads.push(payload);
    }
    return payloads;
  }

  flush(): string[] {
    const payload = takeData(this.buffer.replace(/\r/g, ""));
    this.buffer = "";
    return payload === undefined ? [] : [payload];
  }
}

function takeData(block: string): string | undefined {
  const lines: string[] = [];
  for (const line of block.split("\n")) {
    if (!line.startsWith("data:")) continue;
    lines.push(line.slice(5).replace(/^ /, ""));
  }
  if (lines.length === 0) return undefined;
  return lines.join("\n");
}
