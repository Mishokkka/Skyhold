import { assertCrewLaborWithdrawal, CREW_LABOR_CONFIRMATION_REQUIRED } from "../../engines/ships/crew.js";
import { foundryDialogV2 } from "../../integrations/foundry-runtime.js";

export async function reviewCrewLaborWithdrawal(holding, people, operation) {
  try {
    assertCrewLaborWithdrawal(holding, people, game.user, operation.confirmedLaborWithdrawal);
    return true;
  } catch (error) {
    if (error.code !== CREW_LABOR_CONFIRMATION_REQUIRED) throw error;
    const confirmed = await foundryDialogV2().confirm({
      classes: ["fbl-skyhold"], window: { title: "Освободить назначения экипажа" }, modal: true,
      content: `<p>${error.message}</p>`
    });
    if (confirmed) operation.confirmedLaborWithdrawal = true;
    return confirmed;
  }
}
