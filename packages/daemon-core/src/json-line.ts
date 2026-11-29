import { StringDecoder } from "node:string_decoder"
export function encodeJsonLine(message: unknown): string {
  return `${JSON.stringify(message)}\n`
}
export function createLineDecoder(
  onMessage: (value: unknown) => void,
  onParseError?: (raw: string, error: unknown) => void,
  bounds?: { maxBufferBytes: number; onOverflow: () => void },
) {
  const utf8 = new StringDecoder("utf8")
  let pending = "",
    bytes = 0,
    overflow = false
  return {
    push(chunk: Buffer | string) {
      if (overflow) return
      const data = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      let offset = 0
      while (offset < data.length) {
        const newline = data.indexOf(10, offset),
          end = newline < 0 ? data.length : newline
        bytes += end - offset
        if (bounds && bytes > bounds.maxBufferBytes) {
          overflow = true
          pending = ""
          bounds.onOverflow()
          return
        }
        pending += utf8.write(data.subarray(offset, end))
        offset = end + 1
        if (newline < 0) break
        const raw = (pending + utf8.end()).trim()
        pending = ""
        bytes = 0
        if (!raw) continue
        let value: unknown
        try {
          value = JSON.parse(raw)
        } catch (error) {
          onParseError?.(raw, error)
          continue
        }
        onMessage(value)
      }
    },
  }
}
