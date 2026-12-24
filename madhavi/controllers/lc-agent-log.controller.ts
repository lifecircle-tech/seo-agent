import { Request, Response } from "express";
import { logger } from "../utils/logger";
import {
  agentLabel,
  agentOptions,
  applyFilters,
  buildOverview,
  byTime,
  chatAgent,
  conversationsCsv,
  deliveryByWamid,
  deliveryOf,
  istDayStart,
  istDays,
  istToday,
  istWallClock,
  parseConversationKey,
  parseLogFilters,
  parseOverviewRange,
  phoneKey,
  runNote,
  shiftIstDate,
  sortConversations,
  summarize,
  topicOptions,
  TRIAGE_AGENT_KEY,
  triageChannel,
  triageConversations,
  triageItemMessages,
  waConversations,
  windowClosesAt,
  type Delivery,
  type LogConversation,
  type LogMessage,
} from "../services/lc-agent-log.rules";
import {
  findAgentNames,
  findCandidateAttribution,
  findChatRuns,
  findLastActive,
  findRecruitment,
  findRunAttribution,
  findRunsInRange,
  findRunTools,
  findStatusEvents,
  findTriageConversations,
  findTriageInRange,
  findTriageItems,
  findTriageTexts,
  findWaChat,
  findWaChats,
  findWaitingSince,
  findWaMessages,
  findWaMessagesInRange,
  findWaMessageTime,
  findWaTexts,
  waChatHasAgent,
  type RecruitmentRow,
} from "../models/lc-agent-log.model";

const PAGE_MESSAGES = 100;
const MAX_CSV_ROWS = 5000;

const noNames = () => new Map<string, string>();
const errCode = (err: any) => err?.code ?? err?.name ?? "error";

function publicConversation(c: LogConversation, names: Map<string, string>) {
  const { text_hit: _hit, last_out_wamid: _wamid, ...rest } = c;
  return { ...rest, agent_label: agentLabel(c.agent_key, names) };
}

/** Meta's delivery per wamid; on a read error, nothing (the caller marks the result partial). */
async function deliveries(wamids: string[], partial: string[]): Promise<Map<string, Delivery>> {
  if (!wamids.length) return new Map();
  try {
    return deliveryByWamid(await findStatusEvents(wamids));
  } catch (err) {
    logger.error("[agent-log] delivery statuses not read", errCode(err));
    partial.push("delivery");
    return new Map();
  }
}

/** Last text, delivery, waiting-since and the newest job offer, for the rows shown (or exported). */
async function enrich(rows: LogConversation[], partial: string[]) {
  const wa = rows.filter((c) => c.source === "whatsapp");
  const tr = rows.filter((c) => c.source === "triage");
  const chatId = (c: LogConversation) => c.key.slice(3);
  const [waTexts, triageTexts, delivery, waiting, offers] = await Promise.all([
    findWaTexts(wa.map((c) => c.last_id)),
    findTriageTexts(tr.map((c) => c.last_id)),
    deliveries(wa.map((c) => c.last_out_wamid).filter((w): w is string => !!w), partial),
    findWaitingSince(wa.filter((c) => c.last_by === "person").map(chatId)).catch(() => new Map<string, Date>()),
    findRecruitment(wa.map((c) => phoneKey(chatId(c))).filter((k): k is string => !!k)).catch(
      () => new Map<string, RecruitmentRow[]>(),
    ),
  ]);
  for (const c of wa) {
    c.last_text = waTexts.get(c.last_id) ?? null;
    if (c.last_out_wamid) c.delivery = delivery.get(c.last_out_wamid) ?? { status: "pending", error: null };
    c.waiting_since = waiting.get(chatId(c)) ?? null;
    const offer = offers.get(phoneKey(chatId(c)) ?? "")?.[0];
    if (offer) {
      c.recruitment = {
        booking_id: Number(offer.booking_id),
        status: offer.status,
        lead_status: offer.lead_status,
        contacted_at: offer.contacted_at,
      };
    }
  }
  for (const c of tr) {
    c.last_text = triageTexts.get(c.last_id) ?? null;
    if (c.last_by === "person") c.waiting_since = c.last_at;
  }
}

/**
 * GET /madhavi/agent-log/conversations
 *   ?agent=&channel=whatsapp|wa_group|app_chat&from=YYYY-MM-DD&to=YYYY-MM-DD
 *   &last_by=agent|person&status=failed|handed_off&severity=low|medium|high|critical&topic=&q=
 *   &limit=&offset=&format=csv
 *
 * One row per conversation whose LAST message is between from and to (IST
 * days, inclusive; from defaults to 7 days ago). Messages counted are those
 * since `from`. severity = that severity or worse. format=csv exports every
 * matching row (up to 5,000). A source that cannot be read is skipped and
 * named in `partial` (whatsapp, delivery).
 */
export async function getConversations(req: Request, res: Response) {
  const parsed = parseLogFilters(req.query as Record<string, unknown>);
  if (!parsed.ok) {
    res.status(400).json({ message: parsed.error });
    return;
  }
  const f = parsed.filters;
  const since = istDayStart(f.from);
  const since_ist = istWallClock(f.from);

  // Both sources are read even when one agent is picked: the agent dropdown lists every agent in the range.
  const partial: string[] = [];
  const [waList, triageList, names] = await Promise.all([
    (async () => {
      const chats = await findWaChats(since, f.q);
      const ids = chats.map((c) => String(c.chat_id));
      const keys = [...new Set(ids.map(phoneKey).filter((k): k is string => !!k))];
      const [runs, candidates] = await Promise.all([
        findRunAttribution(ids, since_ist),
        findCandidateAttribution(keys),
      ]);
      return waConversations(chats, runs, candidates);
    })().catch((err) => {
      logger.error("[agent-log] WhatsApp chats not read", errCode(err));
      partial.push("whatsapp");
      return [] as LogConversation[];
    }),
    findTriageConversations(since_ist, f.q).then(triageConversations),
    findAgentNames().catch(noNames),
  ]);

  const inRange = applyFilters([...waList, ...triageList], { ...f, agent: undefined });
  const list = sortConversations(f.agent ? inRange.filter((c) => c.agent_key === f.agent) : inRange);

  if (f.format === "csv") {
    const rows = list.slice(0, MAX_CSV_ROWS);
    await enrich(rows, partial);
    res.setHeader("Content-Type", "text/csv; charset=utf-8");
    res.setHeader("Content-Disposition", `attachment; filename="agent-log-${f.from}-to-${f.to ?? istToday()}.csv"`);
    res.send(`\uFEFF${conversationsCsv(rows, names)}`); // BOM: Excel reads Hindi and emoji as UTF-8
    return;
  }

  const page = list.slice(f.offset, f.offset + f.limit);
  await enrich(page, partial);

  res.json({
    from: f.from,
    to: f.to ?? null,
    total: list.length,
    limit: f.limit,
    offset: f.offset,
    partial,
    summary: summarize(list),
    agents: agentOptions(inRange, names),
    topics: topicOptions(inRange),
    conversations: page.map((c) => publicConversation(c, names)),
  });
}

/**
 * GET /madhavi/agent-log/overview?from=YYYY-MM-DD&to=YYYY-MM-DD
 * Activity in the range (not "last message in the range"): one scorecard per
 * agent and messages per IST day per agent. At most 92 days (`clamped`).
 */
export async function getOverview(req: Request, res: Response) {
  const range = parseOverviewRange(req.query as Record<string, unknown>);
  if (!range.ok) {
    res.status(400).json({ message: range.error });
    return;
  }
  const untilDay = shiftIstDate(range.to, 1);
  const partial: string[] = [];

  const [wa, runs, triage, lastActive, names] = await Promise.all([
    (async () => {
      const messages = await findWaMessagesInRange(istDayStart(range.from), istDayStart(untilDay));
      const ids = [...new Set(messages.map((m) => m.chat_id))];
      const keys = [...new Set(ids.map(phoneKey).filter((k): k is string => !!k))];
      const [attribution, candidates, delivery] = await Promise.all([
        findRunAttribution(ids, istWallClock(range.from)),
        findCandidateAttribution(keys),
        deliveries(messages.filter((m) => m.direction === "outbound" && m.wamid).map((m) => m.wamid!), partial),
      ]);
      return { messages, attribution, candidates, delivery };
    })().catch((err) => {
      logger.error("[agent-log] WhatsApp messages not read", errCode(err));
      partial.push("whatsapp");
      return { messages: [], attribution: new Map(), candidates: new Map(), delivery: new Map<string, Delivery>() };
    }),
    findRunsInRange(istWallClock(range.from), istWallClock(untilDay)),
    findTriageInRange(istWallClock(range.from), istWallClock(untilDay)),
    findLastActive(),
    findAgentNames().catch(noNames),
  ]);

  const { agents, daily } = buildOverview({
    days: istDays(range.from, range.to),
    messages: wa.messages,
    agentOfChat: (chat_id, hasOutbound) => chatAgent(chat_id, hasOutbound, wa.attribution, wa.candidates),
    delivery: wa.delivery,
    runs,
    triage,
    lastActive,
    names,
  });

  const totals = agents.reduce(
    (t, a) => ({
      conversations: t.conversations + a.conversations,
      agent_messages: t.agent_messages + a.agent_messages,
      person_messages: t.person_messages + a.person_messages,
      waiting: t.waiting + a.waiting,
      failed_sends: t.failed_sends + a.delivery.failed,
      delivered: t.delivered + a.delivery.delivered + a.delivery.read,
      read: t.read + a.delivery.read,
      /** WhatsApp sends with a known outcome (excludes pending) */
      tracked: t.tracked + a.delivery.sent + a.delivery.delivered + a.delivery.read + a.delivery.failed,
      handed_off: t.handed_off + a.handed_off + a.escalated,
    }),
    { conversations: 0, agent_messages: 0, person_messages: 0, waiting: 0, failed_sends: 0, delivered: 0, read: 0, tracked: 0, handed_off: 0 },
  );

  res.json({ from: range.from, to: range.to, clamped: range.clamped, partial, totals, agents, daily });
}

/**
 * GET /madhavi/agent-log/conversations/:key/messages?before=
 * :key is wa:<chat_id> or triage:<channel>:<conversation_ref>, as the list returns it.
 * Oldest first; `next_before` loads older messages. WhatsApp messages carry
 * their delivery, run notes the tools the agent used.
 */
export async function getConversationMessages(req: Request, res: Response) {
  const key = parseConversationKey(req.params.key);
  if (!key) {
    res.status(400).json({ message: "Unknown conversation" });
    return;
  }
  const before = Number(req.query.before) || undefined;
  const names = await findAgentNames().catch(noNames);
  const partial: string[] = [];

  if (key.source === "whatsapp") {
    // Only chats an agent took part in: this is not a reader for the whole business number.
    if (!(await waChatHasAgent(key.chat_id))) {
      res.status(404).json({ message: "No agent conversation with this number" });
      return;
    }
    const [chat, rows] = await Promise.all([
      findWaChat(key.chat_id),
      findWaMessages(key.chat_id, PAGE_MESSAGES, before),
    ]);

    // The agent runs inside the window these messages cover (to now, on the newest page).
    // An older page reaches up to the message it was loaded before, so no run falls between pages.
    let runs: Awaited<ReturnType<typeof findChatRuns>> = [];
    if (rows.length) {
      const oldest = new Date(rows[rows.length - 1].message_at);
      const newest = before ? ((await findWaMessageTime(before)) ?? new Date(rows[0].message_at)) : new Date();
      const from = rows.length < PAGE_MESSAGES ? new Date(0) : oldest;
      runs = await findChatRuns(key.chat_id, from, newest);
    }
    const pk = phoneKey(key.chat_id);
    const [delivery, tools, offers] = await Promise.all([
      deliveries(rows.filter((m) => m.direction === "outbound" && m.wamid).map((m) => m.wamid!), partial),
      findRunTools(runs.map((r) => Number(r.id))).catch(() => new Map<number, { tool_name: string; is_error: number }[]>()),
      pk ? findRecruitment([pk]).catch(() => new Map<string, RecruitmentRow[]>()) : Promise.resolve(new Map<string, RecruitmentRow[]>()),
    ]);
    const myOffers = offers.get(pk ?? "") ?? [];

    const messages: LogMessage[] = rows.map((m) => {
      const out = m.direction === "outbound";
      const dl = out ? deliveryOf(m, delivery) : null;
      return {
        id: `m${m.id}`,
        at: new Date(m.message_at),
        by: out ? "agent" : "person",
        text: m.text ?? `[${m.type}]`,
        type: m.type,
        status: dl ? dl.status : m.status,
        error: dl?.error ?? m.error_message ?? (m.error_code ? `WhatsApp error ${m.error_code}` : null),
      };
    });
    const latestRun = runs[0] as (typeof runs)[number] & { caregiver_name?: string | null; hp_unique_id?: number | null };
    const hp = latestRun?.hp_unique_id ?? myOffers[0]?.hp_unique_id ?? null;

    res.json({
      key: req.params.key,
      source: "whatsapp",
      agent_key: latestRun?.agent_key ?? null,
      agent_label: latestRun ? agentLabel(latestRun.agent_key, names) : null,
      person: {
        name: latestRun?.caregiver_name || chat?.profile_name || null,
        phone: chat?.phone ?? `+${key.chat_id}`,
        ref: hp ? String(hp) : null,
      },
      window_closes_at: windowClosesAt(chat?.last_inbound_at),
      recruitment: myOffers.slice(0, 10).map(({ phone_key: _k, ...o }) => o),
      partial,
      messages: [...messages, ...runs.map((r) => runNote(r, names, tools.get(Number(r.id))))].sort(byTime),
      next_before: rows.length === PAGE_MESSAGES ? Number(rows[rows.length - 1].id) : null,
    });
    return;
  }

  const items = await findTriageItems(key.channel, key.conversation_ref, PAGE_MESSAGES, before);
  if (!items.length && !before) {
    res.status(404).json({ message: "Conversation not found" });
    return;
  }
  const first = items.find((i) => i.name) ?? items[0];
  res.json({
    key: req.params.key,
    source: "triage",
    channel: triageChannel(key.channel),
    agent_key: TRIAGE_AGENT_KEY,
    agent_label: agentLabel(TRIAGE_AGENT_KEY, names),
    person: {
      name: first?.name ?? null,
      phone: first?.from_phone ?? null,
      ref: first?.sender_ref ?? null,
      type: first?.sender_type ?? null,
    },
    window_closes_at: null,
    recruitment: [],
    partial,
    // Oldest item first, so lines of the same second keep message → reply → note order.
    messages: [...items].reverse().flatMap(triageItemMessages).sort(byTime),
    next_before: items.length === PAGE_MESSAGES ? Number(items[items.length - 1].id) : null,
  });
}
