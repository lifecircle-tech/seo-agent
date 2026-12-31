// One caregiver message, one answer. The WhatsApp Business number feeds two readers in this process: the caregiver
// agent (POST /digital-manager) and support triage (POST /madhavi/agents/triage/inbound). Both used to reply to the
// same message a few seconds apart. When the agent takes a message it is noted here, and triage then says nothing:
// a routine question is left to the agent; a hand-off or an emergency still reaches the team, without a second reply.
// In memory on purpose: only a run really scheduled in this process counts, so a message is never left unanswered.
const TURN_MS = 5 * 60 * 1000;
const taken = new Map<string, number>();

const keyOf = (phone: unknown) => String(phone ?? "").replace(/\D/g, "").slice(-10);

export function agentTakesTurn(phone: unknown, now = Date.now()): void {
  const key = keyOf(phone);
  if (key.length < 10) return;
  for (const [k, at] of taken) if (now - at > TURN_MS) taken.delete(k);
  taken.set(key, now);
}

export function agentHasTurn(phone: unknown, now = Date.now()): boolean {
  const at = taken.get(keyOf(phone));
  return at !== undefined && now - at <= TURN_MS;
}

/**
 * What triage does with a message the agent also has.
 *   normal  the agent does not have it, or the AI could not read it (the agent may be down too)
 *   leave   routine or a refusal: the agent answers
 *   quiet   a person is needed: hand off as usual, no acknowledgement
 */
export function triageTurn(x: { channel: string; agentHasIt: boolean; aiFailed: boolean; textual: boolean; route: string }): "normal" | "leave" | "quiet" {
  if (x.channel !== "wa_business" || !x.agentHasIt || x.aiFailed) return "normal";
  if (x.route === "CLOSE") return "normal";
  return x.route === "HUMAN" || !x.textual ? "quiet" : "leave";
}
