import { xid, z } from "zod";
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import {
  getCaregiverProfileStatus,
  getCaregiverWorkingStatus,
  getCaregiverWorkingHistory,
  getCaregiverPaymentInfo,
} from "../services/lc-caregivers.service.js";
import { searchCaregiverLLM } from "../services/LLM.service.js";
import { getCareManagerDetails } from "../services/lc-caremanager.service.js";
import {
  getPatientDetail,
  getPatientCarePlan,
} from "../services/lc-client.service.js";
import {
  createSupportTicket,
  getSupportTypes,
  getCaregiverSupportTickets,
} from "../services/lc-support.service.js";
import { getBookingDetails } from "../services/lc-booking.service.js";
import { getCarejobsCandidates } from "../services/lc_booking.service.js";
import { logger } from "../../madhavi/utils/logger.js";
import { lookupRecords } from "../../madhavi/services/triage.backends.js";

const CAREGIVER_RECORD_TOPICS = [
  "salary_payment", "my_attendance", "reward_status", "bank_account", "tds_status", "increment_review",
  "leave_request", "advance_request",
] as const;

// Caregiver tools
export function registerCaregiver(server: McpServer) {
  server.registerTool(
    "caregiver_profile_status",
    {
      title: "Caregiver Profile Status",
      description:
        "Get caregiver's profile status like completed/incompleted, missing information, preferences, qualification and pay. Pay is agreed monthly: monthly_livein_pay / monthly_liveout_pay is the figure to offer; livein_pay / liveout_pay are the same pay per day",
      inputSchema: {
        cg_id: z.number(),
      },
      outputSchema: z.object({
        caregiver_profile: z.union([
          z.object({
            profile_status: z.string(),
            cre_id: z.number().optional(),
            cre_name: z.string().optional(),
            cg_id: z.number(),
            hp_unique_id: z.number(),
            reason: z.string(),
            onboarding_status: z.string(),
            livein_pay: z.string().optional().describe("Per day (monthly / 30)"),
            liveout_pay: z.string().optional().describe("Per day (monthly / 30)"),
            monthly_livein_pay: z
              .number()
              .optional()
              .describe("Monthly live-in pay: the caregiver's pay figure"),
            monthly_liveout_pay: z
              .number()
              .optional()
              .describe("Monthly live-out pay: the caregiver's pay figure"),
            missing_data: z.array(z.string()).optional(),
            current_stage: z.string(),
            missing_documents: z.array(z.string()).optional(),
            background_verification_status: z.string().nullable(),
          }),
          z.object({
            profile_status: z.string(),
            cm_id: z.number().optional(),
            cm_name: z.string().optional(),
            cre_id: z.number().optional(),
            cre_name: z.string().optional(),
            cg_id: z.number(),
            cg_user_id: z.number(),
            hp_unique_id: z.number(),
            name: z.string(),
            gender: z.string(),
            age: z.number(),
            dob: z.string(),
            address: z.string(),
            languages: z.string().optional(),
            marital_status: z.string().optional(),
            livein_pay: z.string().optional().describe("Per day (monthly / 30)"),
            liveout_pay: z.string().optional().describe("Per day (monthly / 30)"),
            monthly_livein_pay: z
              .number()
              .optional()
              .describe("Monthly live-in pay: the caregiver's pay figure"),
            monthly_liveout_pay: z
              .number()
              .optional()
              .describe("Monthly live-out pay: the caregiver's pay figure"),
            preferred_locations: z.array(
              z.object({
                city: z.string(),
                area: z.string(),
                preference_order: z.number(),
              }),
            ),
            preferred_shift: z.array(
              z.object({ name: z.string(), preference_order: z.number() }),
            ),
            qualifications: z.array(z.string()).optional(),
            references: z.array(
              z.object({ name: z.string(), relation: z.string() }),
            ),
            current_stage: z.string(),
            background_verification_status: z.string().nullable(),
            created_on: z.string(),
          }),
          z.null(),
        ]),
      }),
    },
    async ({ cg_id }) => {
      const profile = await getCaregiverProfileStatus(cg_id);
      logger.debug("[caregiver_profile_status] " + cg_id, profile);

      return {
        content: [{ type: "text", text: JSON.stringify({ result: profile }) }],
        structuredContent: { caregiver_profile: profile },
      };
    },
  );

  server.registerTool(
    "caregiver_working_status",
    {
      title: "Caregiver Working Status",
      description:
        "Get caregiver's current working status like working, on leave, terminated or on bench (ready to work), with related booking/leave/termination details",
      inputSchema: {
        cg_id: z.number(),
      },
      outputSchema: z.object({
        working_status: z
          .object({
            status: z.string(),
            from_date: z.string().optional(),
            reason: z.string().optional(),
            expected_return: z.string().optional(),
            cg_id: z.number().optional(),
            hp_unique_id: z.number().optional(),
            cm_id: z.number().optional(),
            client_id: z.number().optional(),
            patient_id: z.number().optional(),
            booking_id: z.number().optional(),
            cm_name: z.string().optional(),
            client_name: z.string().optional(),
            patient_name: z.string().optional(),
            patient_health_condition: z.string().optional(),
          })
          .or(z.null()),
      }),
    },
    async ({ cg_id }) => {
      const status = await getCaregiverWorkingStatus(cg_id);
      // Round-trip so DB Date values serialize to ISO strings for schema validation
      const working_status = status;
      logger.debug("[caregiver_working_status] " + cg_id, working_status);

      return {
        content: [{ type: "text", text: JSON.stringify({ working_status }) }],
        structuredContent: { working_status },
      };
    },
  );

  server.registerTool(
    "caregiver_working_history",
    {
      title: "Caregiver Working History",
      description:
        "Get caregiver's working history: past and current assignments with client name, patient name, patient condition and from/to dates (no to_date means currently working)",
      inputSchema: {
        cg_id: z.number(),
      },
      outputSchema: z.object({
        working_history: z
          .array(
            z.object({
              cg_id: z.number(),
              hp_unique_id: z.number(),
              cm_id: z.number().optional(),
              patient_id: z.number().optional(),
              cm_name: z.string().optional(),
              client_name: z.string().optional(),
              patient_name: z.string().optional(),
              patient_condition: z.string().optional(),
              from_date: z.string(),
              to_date: z.string().optional(),
            }),
          )
          .or(z.null()),
      }),
    },
    async ({ cg_id }) => {
      const working_history = await getCaregiverWorkingHistory(cg_id);
      logger.debug("[caregiver_working_history] " + cg_id, working_history);

      return {
        content: [{ type: "text", text: JSON.stringify({ working_history }) }],
        structuredContent: { working_history },
      };
    },
  );

  server.registerTool(
    "caregiver_llm_search",
    {
      title: "Caregiver LLM Search",
      description:
        "Answer a natural-language question about caregivers by generating a read-only SQL query and running it. Returns the matching rows, or an error if the question can't be answered",
      inputSchema: {
        query: z.string(),
      },
      outputSchema: z.object({
        rows: z.array(z.record(z.string(), z.any())).optional(),
        error: z.string().optional(),
      }),
    },
    async ({ query }) => {
      const result = await searchCaregiverLLM(query);
      // The service returns rows on success and an error message string on failure
      const structuredContent = Array.isArray(result)
        ? { rows: result }
        : { error: result || "Query could not be answered from the schema" };

      return {
        content: [{ type: "text", text: JSON.stringify(structuredContent) }],
        structuredContent,
        isError: !Array.isArray(result),
      };
    },
  );
  
  server.registerTool(
    "search_carejobs_profile",
    {
      title: "Search CareJobs Profiles",
      description:
        "Get CareJobs applicants still in the hiring pipeline (stage NEW_LEAD, SCREENING or SUPERVISOR_REVIEW) to find a potential caregiver for a lead: name, gender, date of birth, marital status, phone, current city, languages, shift preference, willingness to relocate, current stage and screening score/result. These are applicants, not onboarded caregivers, so they have no cg_id",
      outputSchema: z.object({
        carejobs_candidates: z
          .array(
            z.object({
              name: z.string().nullable(),
              date_of_birth: z.string().nullable(),
              age: z.number().nullable(),
              gender: z.string().nullable(),
              marital_status: z.string().nullable(),
              phone_number: z.string().nullable(),
              current_city: z.string().nullable(),
              languages: z.string().nullable(),
              shift_preference: z.string().nullable(),
              service_type: z.string().nullable(),
              willing_to_relocate: z.string().nullable(),
              current_stage: z.string().nullable(),
              refered_by: z.string().nullable(),
            }),
          )
          .nullable(),
      }),
    },
    async () => {
      const result = await getCarejobsCandidates();
      const toIso = (d: unknown) =>
        d ? new Date(d as string).toISOString() : null;
      const candidates = result
        ? result.map((c) => ({
            ...c,
            date_of_birth: toIso(c.date_of_birth),
            willing_to_relocate: c.willing_to_relocate,
          }))
        : null;
      logger.debug("[search_carejobs_candidates]", candidates?.length);

      return {
        content: [{ type: "text", text: JSON.stringify({ carejobs_candidates: candidates }) }],
        structuredContent: { carejobs_candidates: candidates },
      };
    },
  );
}

// Get care manager details
export function registerCareManager(server: McpServer) {
  server.registerTool(
    "get_care_manager",
    {
      title: "Care Manager details",
      description: "Get Care Manager details by care manager id",
      inputSchema: {
        cm_id: z.number(),
      },
      outputSchema: z.object({
        care_manager: z
          .object({
            cm_id: z.number(),
            name: z.string(),
            phone: z.string(),
            gender: z.string(),
          })
          .optional(),
      }),
    },
    async ({ cm_id }) => {
      const cm_data = await getCareManagerDetails(cm_id);
      const structuredContent = cm_data ?? {};

      return {
        content: [{ type: "text", text: JSON.stringify(structuredContent) }],
        structuredContent,
      };
    },
  );
}

// Get clients details
export function registerClients(server: McpServer) {
  server.registerTool(
    "get_patient",
    {
      title: "Care Patient details",
      description: "Get Caregiver's patient details using patient id",
      inputSchema: {
        patient_id: z.number(),
      },
      outputSchema: z.object({
        patient: z
          .object({
            name: z.string().nullable(),
            age: z.number().nullable(),
            gender: z.string().nullable(),
            relation_with_client: z.string().nullable(),
            health_conditions: z.string().nullable(),
          })
          .optional(),
      }),
    },
    async ({ patient_id }) => {
      const patient_data = await getPatientDetail(patient_id);
      const structuredContent = patient_data ?? {};

      return {
        content: [{ type: "text", text: JSON.stringify(structuredContent) }],
        structuredContent,
      };
    },
  );

  server.registerTool(
    "patient_care_plan",
    {
      title: "Patient Care Plan",
      description:
        "Get patient's active care plan: list of care activities with how to perform them and their category",
      inputSchema: {
        patient_id: z.number(),
      },
      outputSchema: z.object({
        care_plan: z
          .object({
            care_remark: z.string(),
            notes: z.string(),
            medicines: z.array(
              z.object({
                med_name: z.string().optional(),
                dose: z.string().optional(),
                frequency: z.string().optional(),
                instruction: z.string().optional(),
              }),
            ),
            care_schedule: z.array(
              z.object({
                frequency: z.string(),
                activity_name: z.string(),
                how_to: z.string(),
                category_name: z.string(),
              }),
            ),
          })
          .or(z.string()),
      }),
    },
    async ({ patient_id }) => {
      const care_plan = await getPatientCarePlan(patient_id);

      return {
        content: [{ type: "text", text: JSON.stringify({ care_plan }) }],
        structuredContent: { care_plan },
      };
    },
  );
}

// Tools related to caregiver's payment
export function registerCaregiversPayment(server: McpServer) {
  // DECIMAL columns come back from mysql2 as strings
  const amount = z.union([z.number(), z.string()]).nullable();
  const adjustment = z.object({
    amount,
    reason: z.string().nullable(),
  });

  server.registerTool(
    "get_caregiver_payment_history",
    {
      title: "Caregiver Payment History",
      description:
        "Get the caregiver's payment history (payments for work done — caregivers are independent contractors: in replies say 'payment', never 'salary') per pay period: expected vs worked days, worked earning, additional earnings and deductions with reasons, net payable, paid date, pay mode and TDS percentage",
      inputSchema: {
        cg_id: z.number(),
      },
      outputSchema: z.object({
        payment_history: z
          .array(
            z.object({
              from_date: z.string().nullable(),
              to_date: z.string().nullable(),
              expected_work_days: amount,
              days_worked: amount,
              worked_earning: amount,
              additional_earning: z.array(adjustment).optional(),
              deductions: z.array(adjustment).optional(),
              net_payable: amount,
              paid_on: z.string().nullable(),
              pay_mode: z.string().nullable(),
              tds_percentage: amount,
            }),
          )
          .nullable(),
      }),
    },
    async ({ cg_id }) => {
      const result = await getCaregiverPaymentInfo(cg_id);
      const toIso = (d: unknown) =>
        d ? new Date(d as string).toISOString() : null;

      const payment_history = result
        ? result.map((p) => ({
            ...p,
            from_date: toIso(p.from_date),
            to_date: toIso(p.to_date),
            paid_on: toIso(p.paid_on),
          }))
        : null;
      logger.debug("[get_caregiver_payment_history] " + cg_id, payment_history);

      return {
        content: [{ type: "text", text: JSON.stringify({ payment_history }) }],
        structuredContent: { payment_history },
      };
    },
  );
}

/** Answers from the caregiver's own records: the same lookups support triage uses (hp-backend chatTriage.lookup.js). */
export function registerCaregiverRecords(server: McpServer) {
  server.registerTool(
    "get_caregiver_records",
    {
      title: "Caregiver Records",
      description:
        "What our records say on one topic, for the caregiver you are chatting with. " +
        "salary_payment: payments made, and where a payment not made yet stands (use this for 'my payment has not come'). " +
        "my_attendance: days present, absent, not marked, this month and last. " +
        "reward_status: incentive, milestone and referral rewards. bank_account: the account we have, last 4 digits. " +
        "tds_status: TDS taken per year and its filing. increment_review: the yearly pay review month. " +
        "leave_request, advance_request: requests already made and their status. " +
        "Say what the records show and the date in them. Never give the amount of a payment not made yet, a date that is not in the facts, or an increment amount. " +
        "needs_person set, or facts null: also report it to the team with report_to_slack; needs_person is for the team, never quote it to the caregiver. " +
        "reachable false: say you cannot see the records just now, and report it.",
      inputSchema: {
        cg_id: z.number().describe("hp_unique_id of the caregiver in this chat, never anyone else"),
        topic: z.enum(CAREGIVER_RECORD_TOPICS),
      },
      outputSchema: z.object({
        topic: z.string(),
        reachable: z.boolean(),
        facts: z.array(z.record(z.string(), z.unknown())).nullable(),
        needs_person: z.string().nullable(),
      }),
    },
    async ({ cg_id, topic }) => {
      const r = await lookupRecords("caregiver", topic, cg_id);
      const out = {
        topic,
        reachable: r !== undefined,
        facts: Array.isArray(r?.facts) ? r.facts : null,
        needs_person: r?.needs_person ?? null,
      };
      return { content: [{ type: "text", text: JSON.stringify(out) }], structuredContent: out };
    },
  );
}

// Tools for support ticket
export function registerSupportTicket(server: McpServer) {
  server.registerTool(
    "get_support_types",
    {
      title: "Support types option",
      description: "Get list of support types options",
      outputSchema: z.object({
        supportTypes: z
          .array(
            z.object({
              support_id: z.number(),
              name: z.string(),
            }),
          )
          .optional(),
      }),
    },
    async () => {
      const support_types = await getSupportTypes();
      const structured = {
        supportTypes: support_types,
      };
      return {
        content: [{ type: "text", text: JSON.stringify(structured) }],
        structuredContent: structured,
      };
    },
  );

  server.registerTool(
    "create_support_ticket",
    {
      title: "Create Support ticket",
      description:
        "Create Support ticket for caregiver like leave request, payment",
      inputSchema: {
        cg_user_id: z.number(),
        support_id: z.number(),
        title: z.string(),
        description: z.string(),
        from_date: z.string().optional(),
        to_date: z.string().optional(),
        amount: z.number().optional(),
      },
      outputSchema: z.object({
        ticket_id: z.number().optional(),
        status: z.string(),
        reply_by: z.string().optional().describe("Date (YYYY-MM-DD) by which they get an answer: tell them this date, and no other"),
        owner: z.string().optional().describe("Who answers: accounts, cm (Care Manager), caregiver_team, rrr (Replacement team), placement or support"),
      }),
    },
    async ({
      cg_user_id,
      support_id,
      title,
      description,
      from_date,
      to_date,
      amount,
    }) => {
      const result = await createSupportTicket({
        user_id: cg_user_id,
        support_id,
        title,
        description,
        from_date,
        to_date,
        amount,
      });

      const structured = {
        ticket_id: "ticket_id" in result ? result.ticket_id || undefined : undefined,
        status: result.status,
        reply_by: "reply_by" in result ? result.reply_by : undefined,
        owner: "owner" in result ? result.owner : undefined,
      };

      return {
        content: [{ type: "text", text: JSON.stringify(structured) }],
        structuredContent: structured,
      };
    },
  );

  server.registerTool(
    "get_caregiver_support_requests",
    {
      title: "Get Caregiver Support Requests",
      description:
        "Get the caregiver's last 5 support requests/tickets: title, description, status and created date. status: open = nobody has started, in_progress = the team is working on it (NOT closed), closed = the team finished it. staff_note is the team's internal note: use it to know the result and tell it politely in your own words. Never quote it, and leave out client names, accusations, health details and amounts that are not in the caregiver's records",
      inputSchema: {
        cg_user_id: z.number(),
      },
      outputSchema: z.object({
        support_requests: z
          .array(
            z.object({
              ticket_id: z.number(),
              support_id: z.number(),
              title: z.string(),
              description: z.string(),
              status: z.enum(["open", "in_progress", "closed", "unknown"]),
              staff_note: z.string().optional(),
              from: z.string().optional(),
              to: z.string().optional(),
              amount: z.string().optional(),
              created_on: z.string(),
            }),
          )
          .optional(),
        error: z.string().optional(),
      }),
    },
    async ({ cg_user_id }) => {
      const result = await getCaregiverSupportTickets(cg_user_id);
      // The service returns a list on success and an error message string on failure
      const structuredContent = Array.isArray(result)
        ? {
            support_requests: result.map((ticket) => ({
              ...ticket,
              created_on: new Date(ticket.created_on).toISOString(),
            })),
          }
        : { error: result };

      return {
        content: [{ type: "text", text: JSON.stringify(structuredContent) }],
        structuredContent,
        isError: !Array.isArray(result),
      };
    },
  );
}

// Booking tools
export function registerBookings(server: McpServer) {
  // DECIMAL columns come back from mysql2 as strings
  const rate = z.union([z.number(), z.string()]).nullable();

  server.registerTool(
    "get_booking_details",
    {
      title: "Get Booking Details",
      description:
        "Get booking details by booking id: patient (age, weight, languages, conditions), client, care manager, client's price per day (final rate), the caregiver pay ceiling worked out from it, start date, duty timings, client's locality, pincode and landmark, special care requirements, booking status (and whether the client still needs a caregiver), and the enquired service, caregiver gender, shift and city. At lead stage the end date is not known. Fields that were not entered are null",
      inputSchema: {
        booking_id: z.number(),
      },
      outputSchema: z.object({
        booking: z
          .object({
            booking_id: z.number(),
            client_name: z.string().nullable(),
            cm_id: z.number().nullable(),
            cm_name: z.string().nullable(),
            base_rate: rate,
            final_rate: rate,
            pay_type: z.string().nullable(),
            pay_ceiling: z
              .object({
                client_price_per_day: z.number(),
                client_price_per_month: z.number(),
                caregiver_pay_per_day: z.number(),
                caregiver_pay_per_month: z.number(),
              })
              .nullable()
              .describe(
                "Most a caregiver may be paid for this lead: 70% of the client's price. Null when the booking has no daily price",
              ),
            booking_date: z.string().nullable(),
            service_start_date: z.string().nullable(),
            service_end_date: z.string().nullable(),
            duty_timings: z
              .object({ from: z.string(), to: z.string() })
              .nullable()
              .describe("Duty hours (HH:MM), null when not entered"),
            client_area: z
              .object({
                locality: z.string().nullable(),
                pincode: z.string().nullable(),
                landmark: z.string().nullable().optional(),
              })
              .nullable()
              .describe(
                "Client's locality, pincode and the landmark the advisor entered, never the full address. Null when none is known: never guess a place or pincode",
              ),
            special_care_requirements: z.string().nullable(),
            other_conditions: z.string().nullable(),
            booking_status: z.string().nullable(),
            still_looking_for_caregiver: z
              .boolean()
              .optional()
              .describe(
                "False when the booking is marked Lost, cancelled or already started: the client no longer needs a caregiver from this search",
              ),
            patient_details: z.record(z.string(), z.any()),
            enquired_caregiver: z.record(z.string(), z.any()),
          })
          .nullable(),
      }),
    },
    async ({ booking_id }) => {
      const result = await getBookingDetails(booking_id);
      const toIso = (d: unknown) =>
        d ? new Date(d as string).toISOString() : null;
      const booking = result
        ? {
            ...result,
            booking_date: toIso(result.booking_date),
            service_start_date: toIso(result.service_start_date),
            service_end_date: toIso(result.service_end_date),
          }
        : null;

      return {
        content: [{ type: "text", text: JSON.stringify({ booking }) }],
        structuredContent: { booking },
      };
    },
  );
}
