// Pure rules for caregiver support tickets: what is stored, and how a ticket is read back to the agent.
// Tests: lc-support.rules.test.ts

export interface SupportTicketInput {
  user_id: number;
  support_id: number;
  from_date?: string;
  to_date?: string;
  amount?: number;
  title: string;
  description: string;
}

const ADVANCE = 7;
const LEAVE = 8;
const RESUME_DUTY = 9;

/** The caregiver app stores dates as DD-MM-YYYY; the agent sends YYYY-MM-DD. Anything else is kept as it is. */
export function ticketDate(value: string | null | undefined): string | null {
  const v = String(value ?? "").trim();
  const iso = /^(\d{4})-(\d{2})-(\d{2})(?:$|T)/.exec(v);
  return iso ? `${iso[3]}-${iso[2]}-${iso[1]}` : v || null;
}

export function ticketPayload(data: SupportTicketInput) {
  const params: [unknown, unknown] =
    data.support_id === ADVANCE ? [data.amount ?? null, null]
    : data.support_id === LEAVE ? [ticketDate(data.from_date), ticketDate(data.to_date)]
    : data.support_id === RESUME_DUTY ? [ticketDate(data.from_date), null]
    : [null, null];
  return {
    user_id: data.user_id, support_id: data.support_id, title: data.title, description: data.description,
    request_param1: params[0], request_param2: params[1],
  };
}

export type TicketStatus = "open" | "in_progress" | "closed" | "unknown";

/** n_master_status: 18 open, 19 closed, 20 inprocess. A status we do not know is never called closed. */
export function ticketStatus(status: unknown): TicketStatus {
  return ({ 18: "open", 19: "closed", 20: "in_progress" } as Record<number, TicketStatus>)[Number(status)] ?? "unknown";
}

/** Empty, null and the text 'null' (the app writes it) are left out. */
function filled(value: unknown): string | undefined {
  const v = String(value ?? "").trim();
  return v && v.toLowerCase() !== "null" ? v : undefined;
}

export function ticketForAgent(s: Record<string, any>) {
  const type = Number(s.support_type_id);
  const p1 = filled(s.request_param1);
  const p2 = filled(s.request_param2);
  const note = filled(s.comments);
  return {
    ticket_id: Number(s.id),
    support_id: type,
    title: String(s.title ?? ""),
    description: String(s.description ?? ""),
    status: ticketStatus(s.status),
    created_on: s.created_on,
    ...(type === ADVANCE && p1 ? { amount: p1 } : {}),
    ...((type === LEAVE || type === RESUME_DUTY) && p1 ? { from: p1 } : {}),
    ...(type === LEAVE && p2 ? { to: p2 } : {}),
    ...(note ? { staff_note: note.slice(0, 1000) } : {}),
  };
}
