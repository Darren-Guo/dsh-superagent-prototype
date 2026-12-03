/** Outbound Channel of the local Source: a worker's reply is relayed to the main Session. */
import type { OutboundMessage } from '../core/index.ts'
import type { LocalConfig } from '../deployment.ts'
import type { ChannelLink, SourceChannel } from './kind.ts'

export type LocalRelay = (requestId: string, text: string) => void
/**
 * Builds the local Channel. A send enqueues the durable relay effect that speaks in the main Session, so `sent` means
 * queued, not read; retries coalesce by the message ID.
 */
export function localChannel(relay: LocalRelay): SourceChannel<LocalConfig> {
  return {
    send: async (_host, message: OutboundMessage) => { relay(message.id, message.text); return 'sent' },
    link: () => localLink(),
  }
}
/** The local Channel has no deep link into the panel, so the label alone names the conversation. */
export const localLink = (): ChannelLink => ({ url: '', label: { zh: '本地对话', en: 'Local conversation' } })
