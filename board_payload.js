import { BOARD_ENVELOPE_MAX_BYTES } from './media_limits.js'

// The browser does not know its final federation hostname, id, timestamp, or
// signature. Use their largest valid shapes so passing here guarantees that
// the signed request assembled by the service fits the receiver's cap.
const MAX_HOST = `${'h'.repeat(251)}:65535`
const MAX_ID = '0'.repeat(64)
const SIGNATURE = 'A'.repeat(88)
const MAX_TIMESTAMP = Number.MAX_VALUE

export function boardPostWireBytes({ text = '', attachment, attachments, thumbnails }) {
  const envelope = {
    v: 0,
    type: 'board_post',
    id: MAX_ID,
    from: MAX_HOST,
    text,
    sent_at: MAX_TIMESTAMP,
  }
  if (Array.isArray(attachments) && attachments.length) {
    envelope.attachments = attachments
    envelope.attachment = attachments[0]
  } else if (attachment) {
    envelope.attachment = attachment
  }
  if (Array.isArray(thumbnails) && thumbnails.length) envelope.thumbnails = thumbnails
  envelope.sig = SIGNATURE
  // The media is already encoded as ASCII. Count it once per occurrence
  // (including the compatibility copy), leaving just the JSON quotes in
  // the metadata. Other strings still go through normal escaping and UTF-8.
  let mediaBytes = 0
  const metadata = JSON.stringify(envelope, (key, value) => {
    if (key === 'data_b64' && typeof value === 'string' && !/[^A-Za-z0-9+/=]/.test(value)) {
      mediaBytes += value.length
      return ''
    }
    return value
  })
  return new TextEncoder().encode(metadata).byteLength + mediaBytes
}

export function boardPostFitsWireLimit(payload) {
  return boardPostWireBytes(payload) <= BOARD_ENVELOPE_MAX_BYTES
}

export { BOARD_ENVELOPE_MAX_BYTES }
