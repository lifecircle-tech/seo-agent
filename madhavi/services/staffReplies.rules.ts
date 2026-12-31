// Staff also write to caregivers, from the WhatsApp inbox and Chat Support. The WhatsApp service keeps only the
// agent's own messages, so without this she would say "no update yet" after staff had already answered.
import type { ChatMessage } from "../../MCPs/services/whatsapp.service";

export interface StaffReply { timestamp: string | null; by: string | null; text: string }

/** Puts the staff messages into the chat history (newest first, as the history is), marked as staff's words. */
export function withStaffReplies(history: ChatMessage[], staff: StaffReply[], limit = 20): ChatMessage[] {
  const time = (v: string) => { const t = Date.parse(v); return Number.isFinite(t) ? t : 0; };
  const known = new Set(history.map((m) => m.message.trim()));
  const extra: ChatMessage[] = staff
    .filter((s) => s.timestamp && s.text?.trim() && !known.has(s.text.trim()))
    .map((s) => ({ timestamp: s.timestamp as string, sender: "madhavi", message: `[Our staff member ${s.by || "from the office"} wrote:] ${s.text.trim()}` }));
  if (!extra.length) return history;
  return [...history, ...extra].sort((a, b) => time(b.timestamp) - time(a.timestamp)).slice(0, limit);
}
