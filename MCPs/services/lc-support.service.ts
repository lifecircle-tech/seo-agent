import {
  createSupportTicketModel,
  getCaregiversSupportTicketListModel,
  getSupportTypeModel,
} from "../models/lc-support.model";

import { linkTicketToChat } from "../../madhavi/services/triage.backends";
import {
  ticketForAgent,
  ticketPayload,
  type SupportTicketInput,
} from "./lc-support.rules";

async function getSupportTypes() {
  const support_list = await getSupportTypeModel("hpapp");
  const support_types = support_list
    .map((type: any) => ({
      support_id: type.id,
      name: type.name,
    }))
    .filter((type: any) => type.support_id != -2);

  return support_types;
}

async function createSupportTicket(data: SupportTicketInput) {
  try {
    const result = await createSupportTicketModel(ticketPayload(data));
    if (result) {
      // Owner, due date and the chat it came from (hp-backend app/cg-cases). Off or failing: the ticket is raised all the same.
      const followed = await linkTicketToChat({ ticket_id: Number(result), channel: "wa_business" });
      return {
        ticket_id: result, status: "success",
        ...(followed?.due_at ? { reply_by: followed.due_at.slice(0, 10), owner: followed.owner_queue ?? undefined } : {}),
      };
    }

    throw new Error("Something went wrong");
  } catch (err) {
    console.log("create_support_ticket", err);
    return { status: "failed" };
  }
}

async function getCaregiverSupportTickets(cg_user_id: number) {
  try {
    const tickets = await getCaregiversSupportTicketListModel(cg_user_id);

    return tickets.map(ticketForAgent);
  } catch (err: any) {
    console.log("get_caregiver_support_requests", err);
    return "error fetching support tickets";
  }
}

export { getSupportTypes, createSupportTicket, getCaregiverSupportTickets };
