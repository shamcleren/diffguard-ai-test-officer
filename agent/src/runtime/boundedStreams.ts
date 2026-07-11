export class OutputLimitError extends Error {}

export class BoundedTextAccumulator {
  private readonly chunks: string[] = [];
  private byteLength = 0;

  constructor(private readonly maxBytes: number) {
    assertPositiveSafeInteger(maxBytes, 'Structured output maxBytes');
  }

  append(chunk: string): void {
    const nextByteLength = this.byteLength + Buffer.byteLength(chunk, 'utf8');
    if (nextByteLength > this.maxBytes) {
      throw new OutputLimitError(`Structured output exceeded ${this.maxBytes} bytes.`);
    }
    this.chunks.push(chunk);
    this.byteLength = nextByteLength;
  }

  text(): string {
    return this.chunks.join('');
  }
}

export function boundedNdJsonInput(
  input: ReadableStream<Uint8Array>,
  maxLineBytes: number,
  onLimitExceeded?: (error: Error) => void,
): ReadableStream<Uint8Array> {
  assertPositiveSafeInteger(maxLineBytes, 'ACP stdout maxLineBytes');
  let lineBytes = 0;
  const limiter = new TransformStream<Uint8Array, Uint8Array>({
    transform(chunk, controller) {
      for (const byte of chunk) {
        lineBytes = byte === 0x0a ? 0 : lineBytes + 1;
        if (lineBytes > maxLineBytes) {
          const error = new OutputLimitError(`ACP stdout line exceeded ${maxLineBytes} bytes.`);
          onLimitExceeded?.(error);
          throw error;
        }
      }
      controller.enqueue(chunk);
    },
  });
  return input.pipeThrough(limiter);
}

export function assertPositiveSafeInteger(value: number, name: string): void {
  if (!Number.isSafeInteger(value) || value <= 0) throw new Error(`${name} must be a positive safe integer.`);
}
