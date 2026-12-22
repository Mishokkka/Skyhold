import { MODULE_ID } from "../../data/constants.js";
import { SkyholdData } from "../../data/store.js";
import { canReadWorkTarget, findReadableHoldingEntry } from "../../data/access-guard.js";
import { SkyholdUniqueBuildingApp } from "./base-app.js";

export class SkyholdMedicalBuildingApp extends SkyholdUniqueBuildingApp {
  get title() {
    const data = SkyholdData.view?.();
    const { holding } = findReadableHoldingEntry(data, this.holdingId, { fallback: false });
    const building = holding?.buildings?.list?.find((row) => String(row?.id ?? "") === String(this.buildingId ?? ""));
    if (building && canReadWorkTarget(holding, { sourceId: building.id, visibility: building.visibility }, game.user)) {
      const name = String(building.name ?? "").trim();
      if (name) return name;
      if (building.templateId === "hospital") return "Больница";
    }
    return this.options?.window?.title ?? "Лазарет";
  }

  async _onRender(context, options) {
    await super._onRender(context, options);
    const heading = this.element?.querySelector?.(".window-title");
    if (heading) heading.textContent = this.title;
  }
}

SkyholdMedicalBuildingApp.DEFAULT_OPTIONS = {
  classes: ["fbl-skyhold", "fbl-skyhold-unique-building", "fbl-skyhold-medical-app"],
  tag: "section",
  window: {
    title: "Лазарет",
    icon: "fa-solid fa-kit-medical",
    resizable: true
  },
  position: {
    width: 920,
    height: 650
  }
};

SkyholdMedicalBuildingApp.PARTS = {
  body: {
    template: `modules/${MODULE_ID}/templates/unique-buildings/medical.hbs`
  }
};

