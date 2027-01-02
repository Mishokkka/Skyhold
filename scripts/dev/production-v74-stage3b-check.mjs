import { constructionRefundName } from "../apps/domains/building-commands/construction.js";
import { normalizeConstructionCosts } from "../engines/economy/construction-stages.js";
import { storageEffectiveShelfLifeQd } from "../engines/storage/specialization.js";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Handlebars from "handlebars";
import { createBuildingOperationExecutor } from "../apps/building-operation-executor.js";
import { createBuildingCommandClient } from "../apps/buildings/command-client.js";
import { AssignmentDomain } from "../apps/domains/assignment-domain.js";
import { BUILDING_FIELD_POLICY } from "../apps/domains/building-commands/field-policy.js";
import { describeBuildingWindowV74, visibleBuildingProduction } from "../apps/domains/building/building-window-model-v74.js";
import { describeBuildingCardV74 } from "../apps/domains/building/card-model-v74.js";
import { planBuildingDemolitionV74 } from "../engines/production/demolition.js";
import { describeBuildingWorkTargets } from "../engines/production/work-targets.js";
import { parseBuildingFields } from "../apps/domains/building/edit-fields-v74.js";
import { updateNativeDraft, nativePatch } from "../apps/domains/building/native-draft.js";
import { describeBuildingPreview } from "../apps/domains/building/preview-model-v74.js";
import { describeBuildingsTabV74 } from "../apps/domains/building/tab-model-v74.js";
import { describeBlueprintPassportV74, describeTemplateBrowserV74, describeTemplateEditorV74 } from "../apps/domains/building/template-model-v74.js";
import { skyholdTemplatePaths } from "../apps/template-preload.js";
import { COMMAND_ERROR } from "../data/command-result.js";
import { BUILDING_CATALOG_V74, instantiateBuildingV74 } from "../data/v74/building-catalog.js";
import { LAPUTA_IMPORT, MAGNIFIC_PRESET, RESTORATION_SETTLEMENT_PRESET } from "../data/v74/presets.js";
import { normalizeBuildingProduction } from "../engines/production/operations.js";
import { prepareTendaysV74 } from "../engines/production/tenday-v74.js";

const gm = { id: "gm", isGM: true }, player = { id: "player", isGM: false };
const forbiddenJargon = /операци[яиюй]|runLimit|drainOnly|functionId|fulfillsFunctions|sourceId/i;
const hidden = /PRIVATE-OP|PRIVATE-RECIPE|PRIVATE-SITE|PRIVATE-PLAN/;
const renderer = Handlebars.create();
const templatePath = (name) => `modules/fbl-skyhold/templates/buildings/${name}.hbs`;
for (const path of skyholdTemplatePaths("buildingsV74")) {
  const file = new URL(`../../${path.replace("modules/fbl-skyhold/", "")}`, import.meta.url);
  renderer.registerPartial(path, renderer.compile(readFileSync(file, "utf8")));
}
const render = (name, context) => renderer.partials[templatePath(name)](context);

for (const [templateId, lineId] of [["lumbermill", "line-rare-wood"], ["quarry", "line-marble"]]) {
  const building = instantiateBuildingV74(templateId, { id: `test-${templateId}`, lifecycle: "active" });
  const holding = { ...LAPUTA_IMPORT.holding, buildings: { list: [building] } };
  const rare = building.production.operations.find((op) => op.id === lineId);
  assert.equal(rare.visibility, "gm");
  for (const user of [player, gm]) {
    const snapshot = { holding, user, catalog: { buildings: BUILDING_CATALOG_V74 } };
    const passport = render("blueprint-passport", describeBlueprintPassportV74(snapshot, templateId));
    const card = describeBuildingCardV74(holding, building, user);
    const production = visibleBuildingProduction(holding, building, user);
    const targets = describeBuildingWorkTargets(holding, building, { user });
    for (const op of building.production.operations) {
      const visible = user.isGM || op.id !== lineId;
      assert.equal(passport.includes(op.label), visible, `passport: ${op.id}`);
      assert.equal(card.targets.some((target) => target.functionId === `craft:${op.id}`), visible, `card: ${op.id}`);
      assert.equal(production.some((row) => row.id === op.id), visible, `production: ${op.id}`);
      assert.equal(targets.some((target) => target.operationId === op.id), visible, `work: ${op.id}`);
    }
  }
  const dormantDemolition = planBuildingDemolitionV74(holding, building.id, { user: player });
  assert.equal(dormantDemolition.ok, true, `dormant GM line must not block player demolition: ${templateId}`);
  assert.equal(JSON.stringify(dormantDemolition).includes(lineId), false, `demolition preview must not leak ${lineId}`);
  const publicBarn = instantiateBuildingV74("warehouse", { id: `barn-${templateId}`, lifecycle: "active" });
  const holdingWithRoom = { ...holding, buildings: { list: [building, publicBarn] } };
  rare.preferredRoomId = publicBarn.id;
  const playerWithHiddenRoomRef = planBuildingDemolitionV74(holdingWithRoom, building.id, { user: player });
  assert.equal(playerWithHiddenRoomRef.ok, true, `dormant GM line with public preferredRoomId allows demolition: ${templateId}`);
  assert.equal(playerWithHiddenRoomRef.affected.rooms.includes(publicBarn.id), false,
    `player preview must not leak preferredRoomId from hidden op: ${templateId}`);
  const gmWithHiddenRoomRef = planBuildingDemolitionV74(holdingWithRoom, building.id, { user: gm });
  assert.equal(gmWithHiddenRoomRef.affected.rooms.includes(publicBarn.id), true,
    `GM preview keeps preferredRoomId from hidden op: ${templateId}`);
  rare.preferredRoomId = "auto";
  const holdingWithObligation = {
    ...holding,
    finance: { ...(holding.finance ?? {}), obligations: [{ id: `obl-${lineId}`, sourceId: building.id, functionId: `craft:${lineId}`, dueCopper: 12 }] }
  };
  assert.deepEqual(planBuildingDemolitionV74(holdingWithObligation, building.id, { user: player }), { ok: false, blocked: true },
    `dormant GM line with finance obligation must block player demolition: ${templateId}`);
  rare.enabled = true;
  assert.deepEqual(planBuildingDemolitionV74(holding, building.id, { user: player }), { ok: false, blocked: true },
    `enabled GM line must block player demolition: ${templateId}`);
}

{
  // Audit fix 6a: card-model ignores dead/unavailable residents and disallowed overtime.
  const lm = instantiateBuildingV74("lumbermill", { id: "card-audit-lm", lifecycle: "active" });
  const fn = `craft:${lm.production.operations[0].id}`;
  const holding = {
    ...LAPUTA_IMPORT.holding,
    buildings: { list: [lm] },
    people: { list: [
      { id: "dead-w", name: "Умерший", age: 30, dead: true, visibility: "public", workAllocations: [{ sourceId: lm.id, functionId: fn, normalQd: 2, overtimeQd: 0 }] },
      { id: "live-w", name: "Живой", age: 30, visibility: "public", workAllocations: [{ sourceId: lm.id, functionId: fn, normalQd: 1, overtimeQd: 2 }] }
    ] },
    workforcePlan: { version: 2, locks: [], productionGoals: [{ sourceId: lm.id, functionId: fn, preparedUnits: 6 }] }
  };
  const allocated = () => describeBuildingCardV74(holding, lm, gm).targets.find((target) => target.functionId === fn).allocatedQd;
  assert.equal(allocated(), 0, "invalid overtime budget is rejected");
  holding.people.list[1].workAllocations[0].overtimeQd = 0;
  assert.equal(allocated(), 0, "hard admission excludes an unqualified worker");
  lm.workerAdmissionOverrideIds = ["live-w", "dead-w"];
  const card = describeBuildingCardV74(holding, lm, gm);
  const row = card.targets.find((target) => target.functionId === fn);
  assert.equal(row.allocatedQd, 1);
  assert.equal(row.missingQd, 2);

  const staffed = { ...holding, workforcePlan: { ...holding.workforcePlan, productionGoals: [] } };
  const pausedCard = describeBuildingsTabV74({ holding: staffed, user: gm }).cards[0];
  assert.equal(pausedCard.states.attention, false, "an intentionally paused secondary line is not a labor shortage");
  assert.equal(pausedCard.planTarget.functionId, fn);
  lm.production.operations.find((op) => op.id === "line-rare-wood").enabled = true;
  for (const user of [gm, player]) {
    const tab = describeBuildingsTabV74({ holding: staffed, user });
    const html = render("tab-cards", tab);
    if (user.isGM) {
      assert.match(tab.cards[0].problem, /Редкая древесина/);
      assert.match(html, /data-action="v74-workforce"[^>]*data-function-id="craft:line-rare-wood"/);
    } else {
      assert.doesNotMatch(html, /line-rare-wood|Редкая древесина/);
      assert.match(html, /data-action="v74-workforce"[^>]*data-function-id="craft:line"/);
    }
  }

  // Smoke fix S2: blueprint passport shows recipe inputs -> outputs and Russian shell role labels; inn housing has minQd=0.
  const snap = { holding, user: gm, catalog: { buildings: BUILDING_CATALOG_V74 } };
  const tanneryPassport = render("blueprint-passport", describeBlueprintPassportV74(snap, "tannery"));
  assert.ok(tanneryPassport.includes("36 Шкуры → 36 Кожа"));
  const thPassport = render("blueprint-passport", describeBlueprintPassportV74(snap, "town-hall"));
  assert.ok(thPassport.includes("Оборона: базовый порог 18 QD (фиксированный)"));
  const innPassport = render("blueprint-passport", describeBlueprintPassportV74(snap, "inn"));
  assert.equal(innPassport.includes("housing:"), false);
  assert.equal(innPassport.includes("Жильё: базовый порог"), false);

  // Smoke fix S6: agriculture fractional progress is shown in Production tab.
  const field = instantiateBuildingV74("grain-field", { id: "smoke-ag-field", lifecycle: "active" });
  const agOp = field.production.operations[0];
  const cropSnapshot = { holding: { ...holding, buildings: { list: [field] } }, user: gm };
  const cropsHtml = render("building-window", describeBuildingWindowV74(cropSnapshot, field.id, "production"));
  for (const [id, label] of [["grain", "Зерно"], ["plant-fiber", "Растительное волокно"], ["animal-feed", "Корм для животных"]]) {
    assert.match(cropsHtml, new RegExp(`<option value="${id}"[^>]*>${label}</option>`));
  }
  const catalog = [{ id: "stone", name: "Камень" }];
  for (const name of ["", "stone", "Мрамор", "Материал"]) {
    const [normalized] = normalizeConstructionCosts([{ resourceId: "stone", name, qty: 10 }]);
    assert.equal(constructionRefundName(normalized, catalog), ["Мрамор", "Материал"].includes(name) ? name : "Камень");
  }
  const refund = describeBuildingPreview({ placements: [{ resourceId: "stone", qty: 22, roomLabel: "Кладовая" }] },
    { type: "construction", action: "cancel", args: {} });
  assert.match(JSON.stringify(refund), /Камень × 22 → Кладовая/);
  agOp.phase = "sowing";
  agOp.phaseWorkUnits = 15000;
  agOp.phaseProgressQd = 1.5;
  const fieldHolding = { ...holding, buildings: { list: [field] } };
  const fieldWindow = describeBuildingWindowV74({ holding: fieldHolding, user: gm }, field.id, "production");
  const fieldHtml = render("building-window", fieldWindow);
  assert.ok(fieldHtml.includes(`Посев: 1.5 / ${agOp.crops[0].sowingWorkQd} QD`));
}

for (const user of [gm, player]) {
  const warehouse = instantiateBuildingV74("warehouse", { id: "passive", lifecycle: "active" });
  const hospital = instantiateBuildingV74("hospital", { id: "clinic", lifecycle: "active" });
  const holding = { ...LAPUTA_IMPORT.holding, buildings: { list: [warehouse, hospital] } };
  const snapshot = { holding, user, catalog: { buildings: BUILDING_CATALOG_V74 } };
  const passive = describeBuildingsTabV74(snapshot).cards.find((card) => card.buildingId === warehouse.id);
  assert.equal(passive.states.attention, false);
  assert.doesNotMatch(render("tab-cards", { cards: [passive] }), /v74-workforce|Труд в здании не выделен/);
  assert.doesNotMatch(render("building-window", describeBuildingWindowV74(snapshot, warehouse.id)), /v74-workforce/);
  assert.equal(describeBlueprintPassportV74(snapshot, "lazaret").uniqueBuildingId, undefined);
  assert.equal(describeBlueprintPassportV74(snapshot, "hospital").uniqueBuildingId, hospital.id);
  assert.match(render("building-window", describeBuildingWindowV74(snapshot, hospital.id)), /data-action="v74-unique"[^>]*>Больница</);
}

function assertPlayerHtml(html) {
  const labels = [...html.matchAll(/\s(?:title|aria-label|alt|placeholder)="([^"]*)"/g)].map(([, value]) => value);
  const inputs = [...html.matchAll(/<input\b[^>]*\svalue="([^"]*)"[^>]*>/g)].map(([, value]) => value);
  const visible = [html.replace(/<[^>]*>/g, ""), ...labels, ...inputs].join("\n");
  assert.equal(visible.match(forbiddenJargon), null);
  assert.doesNotMatch(html, hidden);
  assert.doesNotMatch(html, /data-action="v74-(?:create-template|edit-template|unlock|delete-template)"|data-fbls-tab-value="rules"/);
}

for (const [label, preset, qd] of [["Лапута", LAPUTA_IMPORT.holding, 80], ["Восстановление", RESTORATION_SETTLEMENT_PRESET, 40],
  ["Магнифик", MAGNIFIC_PRESET, 40]]) {
  const holding = structuredClone(preset);
  holding.gm.playersCanEditBuildings = true;
  if (!holding.buildings.list.length) holding.buildings.list.push(instantiateBuildingV74("inn", { id: "inn-fixture" }));
  const result = await prepareTendaysV74({ data: { holdings: [holding], meta: {} }, holdingId: holding.id, qd, operationId: `test-${qd}` });
  assert.ok(result.ok, label);
  const base = { holding: result.preparedHolding, lastReport: result.report, revision: 1, catalog: { buildings: BUILDING_CATALOG_V74 } };
  for (const user of [player, gm]) {
    const snapshot = { ...base, user };
    const tab = describeBuildingsTabV74(snapshot);
    assert.ok(tab.cards.length, label);
    const cards = render("tab-cards", tab);
    assert.match(cards, /data-v74-query/);
    assert.match(cards, /data-v74-filter/);
    assert.match(cards, /ММ\/дес\./);
    assert.doesNotMatch(cards, /Цель выпуска/);
    const browser = describeTemplateBrowserV74(snapshot);
    if (user.isGM) assert.equal(browser.templates.length, 126);
    const browserHtml = render("template-browser", { ...browser, catalogView: true });
    const passportHtml = render("blueprint-passport", describeBlueprintPassportV74(snapshot, "inn"));
    assert.match(passportHtml, /QD/);
    if (!user.isGM) {
      assertPlayerHtml(cards);
      assertPlayerHtml(browserHtml);
      assertPlayerHtml(passportHtml);
    }
    for (const card of tab.cards) {
      for (const panel of ["overview", "production", "rules"]) {
        const html = render("building-window", describeBuildingWindowV74(snapshot, card.buildingId, panel));
        if (!user.isGM) assertPlayerHtml(html);
      }
    }
  }
}

const recipe = { id: "public-choice", name: "Доски", workQdTotal: 4, inputs: [], fuel: [], outputs: [{ resourceId: "wood", qty: 1 }] };
const refundableInputs = [{ resourceId: "wood", name: "Древесина", qty: 2, lotId: "stock", sourceRoomId: "outdoors", originalAgeQd: 0 }];
const fuelConsumedOnStart = [{ resourceId: "fuel-solid", qty: 1, lotId: "fuel", sourceRoomId: "outdoors", originalAgeQd: 0 }];
const crop = structuredClone(LAPUTA_IMPORT.holding.buildings.list.find((row) => row.production.operations.some((op) => op.kind === "agriculture"))
  .production.operations.find((op) => op.kind === "agriculture").crops[0]);
crop.expiryRule = "qd";
crop.readyExpiryQd = 12;
const visibleOps = [
  { id: "work", kind: "craft", label: "Столярные работы", recipe, recipeId: recipe.id,
    allowedRecipes: [recipe, { ...recipe, id: "PRIVATE-RECIPE", name: "PRIVATE-RECIPE", visibility: "gm" }],
    activeBatches: [{ batchId: "batch-one", startedAtQd: 0, recipeSnapshot: recipe,
      workQdDone: 2, inputReceipt: { refundableInputs, fuelConsumedOnStart } }] },
  { id: "field", kind: "agriculture", label: "Сад", crops: [crop], cropId: crop.id, phase: "ready", readyAgeQd: 3 },
  { id: "herd", kind: "livestock", label: "Козы", speciesId: "goats", herd: { adults: 2, breedingMales: 1 } },
  { id: "desk", kind: "service", label: "Приёмная", revenueMode: "none", minQd: 2 }
];
const secretOp = { id: "PRIVATE-OP", kind: "service", label: "PRIVATE-OP", visibility: "gm", revenueMode: "none" };
function shell(id, fields = {}, operations = []) {
  const row = { id, name: id, lifecycle: "active", condition: "intact", visibility: "public", labor: { version: 2, capacityQd: 100 },
    production: { version: 2, operations }, ...fields };
  row.production = normalizeBuildingProduction(row);
  return row;
}
const shop = shell("shop", { name: "Мастерская", functions: { production: true, storage: true, housing: true, defense: true },
  storage: { capacity: 100 }, housing: { capacity: 10 } }, [...visibleOps, secretOp]);
const visiblePlan = shell("public-plan", { name: "Сложный чертёж" }, [...visibleOps, secretOp]);
const hiddenPlan = shell("secret-plan", { name: "PRIVATE-PLAN", visibility: "gm" });
const initialHolding = { id: "holding", name: "Двор", visibility: "public", gm: { playersCanEditBuildings: true, calendaria: { lastQd: 0 } },
  buildings: { list: [shop, shell("secret-site", { name: "PRIVATE-SITE", visibility: "gm", templateId: visiblePlan.id }), shell("yard")] },
  workforcePlan: { locks: [], productionGoals: [] }, storage: { resources: [], items: [], log: [], moneyCopper: 0 }, people: { list: [] } };

{
  const { WORK_UNITS_PER_QD } = await import("../engines/production/effective-work.js");
  const pen = shell("pen", {}, [visibleOps[2]]);
  const owner = { ...initialHolding, buildings: { list: [pen] }, people: { list: [{ id: "worker" }] } };
  const operation = pen.production.operations[0];
  const describe = (normalQd, efficiency = 1) => describeBuildingCardV74(owner, pen, gm, { labor: { workers: [{ id: "worker", assignments: [
    { sourceId: pen.id, functionId: "livestock:herd", normalQd, overtimeQd: 0, workUnitsPerQd: WORK_UNITS_PER_QD * efficiency }
  ] }] } });
  operation.profile = { ...operation.profile, careWorkQdPerDay: 1, careWorkQdPerTenday: 10 };
  for (const qd of [0, 4, 10]) {
    const card = describe(qd);
    assert.equal(card.targets[0].missingQd, 10 - qd);
    assert.equal(card.states.attention, qd < 10);
    if (qd < 10) assert.equal(card.targets[0].idleReason, `Не хватает ${10 - qd} QD`);
  }
  assert.equal(describe(10, 0.75).targets[0].missingQd, 0, "daily care counts raw scheduled QD");
  operation.herd = { adults: 0, young: [{ qty: 0 }] };
  assert.equal(describe(0).targets[0].missingQd, 0);
  operation.herd.young[0].qty = 1;
  assert.equal(describe(0).targets[0].missingQd, 10);
  operation.profile.careWorkQdPerTenday = 4;
  assert.equal(describe(3).targets[0].missingQd, 1);
  assert.equal(describe(4, 0.75).targets[0].missingQd, 1, "periodic care counts effective QD");
  operation.enabled = false;
  assert.equal(describe(0).targets[0].missingQd, 0);
  assert.equal(describe(0).planTarget.functionId, "livestock:herd");
  const desk = shell("desk", { workerProfile: { composition: [{ count: 1, backgrounds: ["Лекарь"] }] } }, [visibleOps[3]]);
  owner.buildings.list = [desk];
  assert.match(describeBuildingCardV74(owner, desk, gm).targets[0].idleReason, /Не хватает \d+ QD/);
  const service = describeBuildingCardV74(owner, desk, gm, { labor: { workers: [{ id: "worker", assignments: [
    { sourceId: desk.id, functionId: "service:desk", normalQd: 2, overtimeQd: 0, workUnitsPerQd: WORK_UNITS_PER_QD }
  ] }] } }).targets[0];
  assert.equal(service.compositionMet, false);
  assert.match(service.idleReason, /состав специалистов/);
}

{
  const { runProductionCycleV74 } = await import("../engines/production/cycle.js");
  const { storeProductionOutput } = await import("../engines/production/storage.js");
  const pens = ["A", "B"].map((id) => shell(id, {}, [structuredClone(visibleOps[2])]));
  const care = (sourceId, normalQd) => ({ sourceId, functionId: "livestock:herd", normalQd, overtimeQd: 0, scheduleMode: "daily-4qd" });
  const workers = [{ id: "one", assignments: [care("A", 5)] }, { id: "two", assignments: [care("B", 5)] },
    { id: "child", normalQdPerDay: 1, ageGroup: "Ре", assignments: [care("B", 4), care("A", 5)] }];
  const owner = { ...structuredClone(initialHolding), buildings: { list: pens }, people: { list: workers } };
  owner.storage.resources = [{ id: "feed", resourceId: "animal-feed", qty: 100, roomId: "outdoors",
    batches: [{ id: "lot", qty: 100, ageQd: 0 }] }];
  const card = describeBuildingCardV74(owner, pens[0], gm, { labor: { workers } });
  const targets = pens.map(({ id }) => ({ sourceId: id, buildingId: id, operationId: "herd", functionId: "livestock:herd",
    kind: "livestock", label: id, available: true, visibility: "public", minQd: 0, thresholdMode: "calendar" }));
  const cycle = runProductionCycleV74(owner, { startQd: 0, periodKey: "tenday:1", targets, workers, funded: () => true },
    { seasonAtQd: () => ({ seasonId: "summer", seasonKey: "y1:summer" }), storeOutput: storeProductionOutput });
  assert.equal(cycle.operations[0].caredDays, 6);
  assert.equal(card.targets[0].missingQd, 4);
}

function harness(user = player, holding = initialHolding) {
  let state = structuredClone({ holdings: [holding], meta: { revision: 10 }, catalog: { buildings: [visiblePlan, hiddenPlan, shell("closed", { unlocked: false })] } });
  let writes = 0;
  const dispatch = createBuildingOperationExecutor({
    userById: (id) => id === user.id ? user : null,
    transaction: async (update) => {
      const draft = structuredClone(state);
      let skip = false;
      const result = await update(draft, { skip: (value) => { skip = true; return value; } });
      if (!skip) { draft.meta.revision++; state = draft; writes++; }
      return result;
    }
  });
  return {
    readState: () => structuredClone({ holding: state.holdings[0], catalog: state.catalog, revision: state.meta.revision, user }),
    dispatch: (command) => dispatch(command, { senderId: user.id, remote: true }),
    revise: () => { state.meta.revision++; },
    get writes() { return writes; }
  };
}
const intent = (type, action, args = {}, buildingId) => ({ type, action, args, ...(buildingId ? { buildingId } : {}) });
{
  const notices = [];
  const client = createBuildingCommandClient({ user: () => player, notify: (notice) => notices.push(notice),
    dispatch: () => ({ ok: false, code: COMMAND_ERROR.FORBIDDEN, message: "Скрытая линия" }) });
  await client.run(intent("demolition", "demolish", {}, shop.id));
  assert.equal(notices[0].message, "Нельзя снести это здание — уточните у ГМа.");
}
for (const user of [gm, player]) {
  const reason = "На этот чертёж ссылаются другие чертежи каталога.";
  const notices = [];
  const client = createBuildingCommandClient({
    dispatch: () => ({ ok: false, code: COMMAND_ERROR.CONFLICT, message: reason }),
    refresh: () => {}, user: () => user, notify: (notice) => notices.push(notice)
  });
  await client.run(intent("gm-template-modify", "delete", { templateId: "linked" }));
  assert.deepEqual(notices, [{ tone: "warning", message: user.isGM ? reason : "Данные изменились. Проверьте обновлённые сведения и введённые поля." }]);
}
for (const user of [player, gm]) {
  for (const message of [
    "Эта стройбригада уже делала строительный бросок в этом десятнике.",
    "Пока не выполнены требования чертежа.",
    "Бригада сейчас не может начать работы."
  ]) {
    const notices = [];
    const client = createBuildingCommandClient({ dispatch: () => ({ ok: false, code: COMMAND_ERROR.CONFLICT, message }),
      refresh: () => {}, user: () => user, notify: (notice) => notices.push(notice) });
    await client.run(intent("construction", "roll", { crewId: "crew" }, shop.id));
    assert.deepEqual(notices, [{ tone: "warning", message }]);
  }
}
const shopIntent = (type, action, args = {}) => intent(type, action, args, shop.id);

{
  const snapshot = harness().readState();
  const plan = snapshot.catalog.buildings[0];
  plan.requiredBuildingIds = [hiddenPlan.id];
  plan.requirements = { food: 20 };
  snapshot.holding.buildings.list.push(shell("hidden-provider", { templateId: hiddenPlan.id, visibility: "gm", bonuses: { food: 25 } }));
  const passport = describeBlueprintPassportV74(snapshot, plan.id);
  assert.equal(passport.canPlan, false);
  assert.equal(passport.requirements.development[0].current, 0);
  assert.doesNotMatch(JSON.stringify(passport), /secret-plan|PRIVATE-PLAN|hidden-provider/);
  assert.match(render("blueprint-passport", passport), /data-action="v74-plan"[^>]+disabled/);
  assert.equal(describeTemplateBrowserV74(snapshot, { filter: "ready" }).templates.length, 0);
  const gmPassport = describeBlueprintPassportV74({ ...snapshot, user: gm }, plan.id);
  assert.equal(gmPassport.canPlan, true);
  assert.equal(gmPassport.requirements.development[0].current, 25);
  const windowFor = (user, tab) => describeBuildingWindowV74({ ...snapshot, user }, shop.id, tab);
  assert.equal(windowFor(player, "construction").tab, "overview");
  assert.doesNotMatch(render("building-window", windowFor(gm, "construction")), /<progress/);
  const building = snapshot.holding.buildings.list[0];
  building.lifecycle = "planned";
  const project = render("building-window", windowFor(player, "construction"));
  assert.match(project, /<progress/);
  assert.match(project, /data-v74-submit="crew"/);
  building.lifecycle = "active";
  const [craft, field] = building.production.operations;
  const batch = craft.activeBatches[0];
  const aging = structuredClone(batch);
  aging.finishedAtQd = 0;
  aging.recipeSnapshot.agingQd = 8;
  craft.activeBatches.push(aging);
  field.phase = "growing";
  field.phaseProgressQd = field.crops[0].growingQd - 9;
  const production = () => render("building-window", windowFor(player, "production"));
  assert.match(production(), /Подготовка: 2 \/ /);
  assert.match(production(), /Выдержка: готово через 2 дн. \(день 2\)/);
  assert.match(production(), /созреет через 3 дн./);
  snapshot.holding.gm.calendaria.lastQd = 8;
  assert.match(production(), /Готово к выдаче на склад/);
}
const paths = (fields) => fields.map(({ path }) => path).sort();
const send = (test, client, command, options) => client.run({ ...command, expectedRevision: test.readState().revision,
  holdingId: initialHolding.id }, options);
const toEntry = (path, type, value) => ({ path, type, value: type === "record" ? JSON.stringify(value)
  : type === "idList" ? value.join(", ") : type === "boolean" ? value : String(value ?? "") });

{
  const playerSnapshot = harness().readState();
  const gmSnapshot = harness(gm).readState();
  const playerWindow = describeBuildingWindowV74(playerSnapshot, shop.id, "production");
  const playerHtml = render("building-window", playerWindow);
  const gmHtml = render("building-window", describeBuildingWindowV74(gmSnapshot, shop.id, "production"));
  for (const section of ["Рецепты и партии", "Поле и урожай", "Стадо и уход", "Услуги и доход"]) assert.match(playerHtml, new RegExp(section));
  assert.match(playerHtml, /Окно уборки закроется через 9 QD.*80 QD/);
  assert.match(playerHtml, /Работает постоянно.*Сделать ещё N партий.*Доделать начатые и остановиться.*На паузе/s);
  assert.match(playerHtml, /Прервать партию/);
  assert.match(playerHtml, /Прервать все/);
  assert.match(gmHtml, /PRIVATE-OP/);
  assertPlayerHtml(playerHtml);
  assertPlayerHtml(render("building-window", describeBuildingWindowV74(playerSnapshot, "secret-site")));
  const cards = render("tab-cards", describeBuildingsTabV74(playerSnapshot));
  assertPlayerHtml(cards);
  assert.match(cards, /data-action="v74-move-down"/);
  assert.match(render("tab-cards", describeBuildingsTabV74(gmSnapshot)), /PRIVATE-SITE/);
  const passport = describeBlueprintPassportV74(playerSnapshot, visiblePlan.id);
  assert.equal(passport.sections.length, 4);
  assertPlayerHtml(render("blueprint-passport", passport));
  assertPlayerHtml(render("blueprint-passport", describeBlueprintPassportV74(playerSnapshot, hiddenPlan.id)));
  assertPlayerHtml(render("template-editor", describeTemplateEditorV74(playerSnapshot, visiblePlan.id)));
  assert.match(render("template-editor", describeTemplateEditorV74(gmSnapshot, visiblePlan.id)), /Параметры чертежа/);
  assert.equal(describeTemplateBrowserV74(playerSnapshot, { filter: "built" }).templates.length, 0);
  assert.deepEqual(describeTemplateBrowserV74(gmSnapshot, { filter: "hidden" }).templates.map(({ id }) => id), [hiddenPlan.id]);
  assert.deepEqual(describeTemplateBrowserV74(playerSnapshot, { filter: "locked" }).templates.map(({ id }) => id), ["closed"]);
}

{
  const snapshot = harness().readState();
  const cards = describeBuildingsTabV74(snapshot).cards;
  assert.ok(cards.every((card) => card.hasActions && (card.moveDown || card.moveUp)));
  assert.match(render("tab-cards", { cards }), /<details>\s*<summary>Действия со зданием<\/summary>/);
  snapshot.holding.buildings.list = [{ ...shop, lifecycle: "building" }];
  const single = describeBuildingsTabV74(snapshot).cards[0];
  assert.ok(single.hasActions && single.actions.length && !single.moveDown && !single.moveUp);
  snapshot.holding.gm.playersCanEditBuildings = false;
  const readOnly = describeBuildingsTabV74(snapshot);
  assert.equal(readOnly.cards[0].hasActions, false);
  const html = render("tab-cards", readOnly);
  assert.doesNotMatch(html, /<details|Действия со зданием/);
  const reason = readOnly.cards[0].idleReason;
  assert.ok(reason);
  assert.equal(html.split(reason).length, 2);
  const production = describeBuildingWindowV74(snapshot, shop.id, "production");
  assert.ok(production.card.targets.some((target) => target.idleReason === reason));
  assert.ok(render("building-window", production).includes(reason));
}

{
  const snapshot = harness().readState();
  const [plan] = snapshot.catalog.buildings;
  const hiddenAny = shell("secret-any", { gmOnly: true, name: "Тайная башня" });
  snapshot.catalog.buildings.push(hiddenAny, shell("well", { name: "Колодец" }), shell("inn", { name: "Трактир" }),
    shell("saw", { name: "Лесопилка" }));
  Object.assign(plan, { buildTarget: 17, buildDifficulty: -1, materialCosts: [{ resourceId: "stone", qty: 6 },
    { resourceGroup: "masonry", qty: 2 }, { name: "Смесь", qty: 3 }], baseUpkeepMonthlyCopper: 4, operatingUpkeepMonthlyCopper: 5,
    wageDailyCopper: 2, requirements: { food: 1, technology: 2, culture: 3, war: 4 }, bonuses: { food: 3, war: 0 },
    reputation: 1, moraleDelta: -2, defense: { base: 4 }, requiredBuildingIds: ["well", hiddenPlan.id, "inn"],
    requiredAnyBuildingIds: [hiddenAny.id, "saw"], prerequisiteModes: { inn: "service", saw: "construction" },
    requiresConstructionCenter: true, siteRequirementsText: "На склоне", specialRequirements: "У реки" });
  plan.production.operations[0].finance = { operatingUpkeepCopper: 7, dailyRateCopper: 8 };
  const passport = () => describeBlueprintPassportV74(snapshot, plan.id);
  const html = render("blueprint-passport", passport());
  assertPlayerHtml(html);
  assert.match(html, /Объём: 17.*Сложность: -1.*Камень × 6, Кладочные материалы × 2, Смесь × 3/);
  assert.match(html, /Основное: 1\.33 ММ\/дес\..*Рабочее: 1\.67 ММ\/дес\..*Оплата труда: 2 ММ в день/);
  assert.match(html, /Содержание: 7 ММ\/дес\..*Ставка: 8 ММ в день/);
  assert.deepEqual(passport().requirements.development.map((row) => [row.label, row.required]),
    [["Пища", 1], ["Технологии", 2], ["Культура", 3], ["Война", 4]]);
  assert.match(html, /Бонусы: П \+3, Репутация \+1, Мораль -2, Оборона \+4/);
  assert.match(html, /Все:.*Колодец \(построено\).*Особое требование.*Трактир \(работает служба\).*Строительный центр/s);
  assert.match(html, /Один из:.*Особое требование.*Лесопилка \(при строительстве\)/s);
  assert.match(html, /Условие места \(решение ГМа\).*На склоне.*У реки/);
  const secrets = /secret-plan|PRIVATE-PLAN|secret-any|Тайная башня|PRIVATE-OP/;
  assert.doesNotMatch(html, secrets);
  plan.specialRequirements = `${hiddenPlan.name}, ${hiddenAny.id}`;
  assert.doesNotMatch(JSON.stringify(passport()), secrets);
  // Non-prerequisite hidden catalog template mentioned in siteRequirementsText must still be filtered for players,
  // while short hidden IDs like "inn" must not match inside unrelated words like "spinning".
  snapshot.catalog.buildings.push(shell("secret-altar", { gmOnly: true, name: "Секретный алтарь" }));
  snapshot.catalog.buildings.push(shell("in", { gmOnly: true, name: "Скрытый зал" }));
  plan.siteRequirementsText = "Участок: Секретный алтарь";
  plan.specialRequirements = "У реки";
  plan.description = "A spinning wheel";
  const filteredPassport = passport();
  assert.doesNotMatch(JSON.stringify(filteredPassport), /Секретный алтарь|secret-altar/);
  assert.deepEqual(filteredPassport.summary.find(({ title }) => title === "Условие места (решение ГМа)")?.details,
    ["Особое требование (уточните у ГМа)", "У реки"],
    "hidden site requirement must show neutral placeholder alongside safe conditions");
  assert.equal(filteredPassport.description, "A spinning wheel", "substring inside a word must not falsely hide a public description");
  const safe = "У  реки\nрядом с\u00A0лесом";
  plan.specialRequirements = safe;
  for (const separator of ["  ", "\n", "\u00A0"]) {
    plan.siteRequirementsText = plan.description = `Рядом: Тайная${separator}башня.`;
    const masked = passport();
    assert.deepEqual(masked.summary.find(({ title }) => title === "Условие места (решение ГМа)")?.details,
      ["Особое требование (уточните у ГМа)", safe]);
    assert.equal(masked.description, "");
  }
  plan.description = safe;
  assert.equal(passport().description, safe);
  snapshot.user = gm;
  const gmHtml = render("blueprint-passport", passport());
  assert.match(gmHtml, /Все:.*Колодец.*PRIVATE-PLAN \(построено\)/s);
  assert.match(gmHtml, /Один из:.*Тайная башня \(построено\)/s);
  assert.match(gmHtml, /PRIVATE-OP/);
}

for (const user of [player, gm]) {
  const owner = structuredClone(initialHolding);
  owner.buildings.list[0].production.operations.find(({ kind }) => kind === "agriculture").phase = "empty";
  const test = harness(user, owner);
  const policy = BUILDING_FIELD_POLICY[user.isGM ? "gm" : "player"];
  const model = describeBuildingWindowV74(test.readState(), shop.id, user.isGM ? "rules" : "overview");
  const controls = model.fields.flatMap(({ fields }) => fields);
  const expected = (policy.gmInstance ?? policy.instance.filter((field) => field !== "operations")).flatMap((field) =>
    policy.gmSections?.[field] ? Object.keys(policy.gmSections[field]).map((key) => `${field}.${key}`) : [field]);
  const structured = ["functions.medical", "special.data", "contents", "materialCosts", "operations", "workerProfile", "workerAdmissionOverrideIds",
    "requiredBuildingIds", "requiredAnyBuildingIds", "prerequisiteModes", "storage.profileResourceIds", "storage.profileCategoryTags", "storage.profileMarketTags", "service.leisure"];
  const isHiringAgency = String(shop.templateId || shop.id) === "hiring-agency";
  const omitted = isHiringAgency ? structured : [...structured, "hiringProfile"];
  assert.deepEqual(paths(controls), expected.filter((key) => !omitted.includes(key)).sort());
  const agencyState = test.readState();
  agencyState.holding = structuredClone(agencyState.holding);
  agencyState.holding.buildings.list.push({ ...structuredClone(shop), id: "agency-check", templateId: "hiring-agency", name: "Агентство Найма" });
  const agencyModel = describeBuildingWindowV74(agencyState, "agency-check", "overview");
  assert.ok(paths(agencyModel.fields.flatMap(({ fields }) => fields)).includes("hiringProfile"),
    "hiring-agency building window must expose hiringProfile field");
  const html = render("building-window", model);
  const project = test.readState();
  project.holding = structuredClone(project.holding);
  project.holding.buildings.list[0].lifecycle = "planned";
  const construction = render("building-window", describeBuildingWindowV74(project, shop.id, "construction"));
  const productionTab = render("building-window", describeBuildingWindowV74(test.readState(), shop.id, "production"));
  assert.doesNotMatch(html, /name="(?:constructionCrewId|overtimeAllowed)"/);
  const panels = model.tabs.map(({ id }) => render("building-window", describeBuildingWindowV74(test.readState(), shop.id, id))).join("");
  assert.doesNotMatch(panels, /data-v74-type="record"|name="functions.medical"|name="special.data"/);
  for (const path of paths(controls)) {
    const section = path === "constructionCrewId" ? construction : path === "overtimeAllowed" ? productionTab : panels;
    assert.ok(section.includes(`name="${path}"`), path);
  }
  if (user.isGM) {
    assert.equal((panels.replaceAll("&#x3D;", "=").match(/0 = безлимит/g) ?? []).length, 2);
    assert.equal((panels.match(/name="functions\./g) ?? []).length, 6);
    for (const key of ["requiredBuildingIds", "requiredAnyBuildingIds", "workerProfile.admission.hard", "workerAdmissionOverrideIds",
      "storage.profileResourceIds", "storage.profileCategoryTags", "storage.profileMarketTags", "service.leisure.maxBonus", "operations.0.useWorkerQualification"]) {
      assert.ok(panels.includes(`name="${key}"`), key);
    }
    for (const key of ["materialCosts", "contents", "operations"]) assert.ok(panels.includes(`data-path="${key}"`));
  } else {
    assert.match(panels, /Работники[\s\S]*Допуск:/);
    assert.doesNotMatch(panels, /workerAdmissionOverrideIds|workerProfile\.|data-v74-native|PRIVATE-/);
  }
  const fixtures = {
    name: "Новое название", icon: "fa-solid fa-hammer", img: "", notes: "Заметки", description: "Описание",
    visibility: "public", lifecycle: "active", condition: "intact", "repair.fromCondition": "intact", "activation.thresholdMode": "calendar", "defense.thresholdMode": "",
    operations: owner.buildings.list[0].production.operations, "functions.storage": true, "functions.housing": true,
    "storage.profileCapacityMultiplier": 0.9, "storage.shelfLifeMultiplier": 2,
    buildDifficulty: -1, buildTarget: 1, workerProfile: null
  };
  const patch = parseBuildingFields(controls.map(({ path, type }) => toEntry(path, type, Object.hasOwn(fixtures, path) ? fixtures[path]
    : type === "record" ? (["contents", "materialCosts"].includes(path) ? [] : {})
    : type === "idList" ? [] : type === "boolean" ? false : type === "text" ? "default" : type === "whole" ? 1
      : type === "nullableWhole" ? 100 : type === "string" ? "" : 1)));
  const client = createBuildingCommandClient({ ...test, refresh: () => test.readState().revision,
    confirm: () => true, user: () => user, notify: ({ tone, message }) => assert.notEqual(tone, "error", message) });
  assert.ok((await send(test, client, shopIntent(model.editType, "patch", patch)))?.ok);
  assert.equal(test.readState().holding.buildings.list[0].name, fixtures.name);
  if (user.isGM) {
    assert.ok(!paths(controls).includes("storage.preservationMultiplier"));
    const room = { ...test.readState().holding.buildings.list[0].storage, profileEffectFactor: 1 };
    const milk = { resourceId: "milk", shelfLifeQd: 40 };
    assert.equal(storageEffectiveShelfLifeQd({ ...room, shelfLifeMultiplier: 1 }, milk, 40), 40);
    assert.equal(storageEffectiveShelfLifeQd(room, milk, 40), 80);
  }
  if (user.isGM) assert.equal(test.readState().holding.buildings.list[0].buildDifficulty, -1);
  const production = describeBuildingWindowV74(test.readState(), shop.id, "production");
  const settings = { useWorkerQualification: false, preferredRoomId: "outdoors", recipeId: recipe.id, cropId: crop.id, enabled: true, autoSow: false,
    "orders.slaughterQty": 1, "orders.shearQty": 0, "orders.slaughterBreedingMales": 1, feedingMode: "stored", feedPriority: "young" };
  for (const section of production.sections) {
    for (const row of section.rows) {
      const fields = policy.operation[section.kind].flatMap((field) => field === "orders" ? policy.livestockOrders.map((order) => `orders.${order}`) : [field]);
      assert.deepEqual(paths(row.fields), fields.filter((field) => !row.mode || !["enabled", "runLimit", "drainOnly"].includes(field)).sort());
      const patch = parseBuildingFields(row.fields.filter(({ disabled }) => !disabled).map(({ path, type }) => toEntry(path, type, settings[path])));
      assert.ok((await send(test, client, shopIntent("production", "configure", { operationId: row.id, patch })))?.ok);
      if (row.mode) {
        for (const mode of ["continuous", "runLimit", "drainOnly", "paused"]) {
          assert.ok((await send(test, client, shopIntent("production", "setCraftMode", { operationId: row.id, mode,
            ...(mode === "runLimit" ? { runLimit: 2 } : {}) })))?.ok);
          const html = render("building-window", describeBuildingWindowV74(test.readState(), shop.id, "production"));
          const [, label, input] = html.match(/(<label[^>]*>)\s*<span>Сколько ещё партий<\/span>\s*(<input[^>]*name="runLimit"[^>]*>)/);
          assert.equal(label.includes("hidden"), mode !== "runLimit");
          assert.equal(input.includes("disabled"), mode !== "runLimit");
        }
      }
    }
  }
}

{
  const test = harness();
  const calls = [], prompts = [];
  let allow;
  const gate = new Promise((resolve) => { allow = resolve; });
  const button = {};
  const client = createBuildingCommandClient({
    dispatch: async (command) => { calls.push(command); if (calls.length === 1) await gate; return test.dispatch(command); },
    refresh: () => test.readState().revision, confirm: (preview, command) => {
      prompts.push(render("confirmation", describeBuildingPreview(preview, command)));
      return true;
    }
  });
  const cancel = shopIntent("production", "cancelCraftBatch", { operationId: "work", batchId: "batch-one" });
  const pending = send(test, client, cancel, { button });
  assert.equal(button.disabled, true);
  assert.equal(await send(test, client, cancel), null);
  assert.equal(calls.length, 1);
  allow();
  const result = await pending;
  assert.equal(button.disabled, false);
  assert.ok(result.ok);
  assert.equal(calls.length, 2);
  assert.match(calls[0].operationId, /^[A-Za-z0-9_-]{1,128}$/);
  assert.equal(calls[0].operationId, calls[1].operationId);
  assert.equal(calls[0].preview, true);
  assert.equal(calls[1].confirmed, true);
  assert.deepEqual(calls[0].args, calls[1].args);
  assert.ok(calls[1].token);
  assert.match(prompts[0], /Дерево|Древесина/);
  assert.match(prompts[0], /— 2/);
  assert.match(prompts[0], /Потрачено топлива.*1/s);
  assert.match(prompts[0], /Уже вложено труда.*2 QD/s);
  assertPlayerHtml(prompts[0]);
  assert.ok((await send(test, client, intent("demolition", "demolish", {}, "yard"))).ok);
  assert.notEqual(calls[2].operationId, calls[0].operationId);
  assert.equal(test.readState().holding.buildings.list.some(({ id }) => id === "yard"), false);
}

{
  const test = harness(gm);
  const commands = [];
  const notices = [];
  let confirmed = 0;
  let unknown = false;
  const client = createBuildingCommandClient({
    dispatch: async (command) => {
      commands.push(command);
      if (command.confirmed && !confirmed++) test.revise();
      const result = await test.dispatch(command);
      if (unknown) { unknown = false; throw Object.assign(new Error("OUTCOME_UNKNOWN"), { code: COMMAND_ERROR.OUTCOME_UNKNOWN }); }
      return result;
    },
    refresh: () => test.readState().revision, confirm: () => true, user: () => gm, notify: (notice) => notices.push(notice)
  });
  const remove = intent("gm-template-modify", "delete", { templateId: "closed" });
  assert.equal(await send(test, client, remove), null);
  assert.equal(commands.length, 2);
  assert.equal(test.writes, 0);
  assert.equal(notices.at(-1).message, "Каталог изменился. Обновите окно.");
  assert.ok((await send(test, client, remove)).ok);
  assert.deepEqual(commands.map(({ preview, confirmed }) => [Boolean(preview), Boolean(confirmed)]), [[true, false], [false, true], [true, false], [false, true]]);
  assert.equal(commands[0].operationId, commands[1].operationId);
  assert.equal(commands[2].operationId, commands[3].operationId);
  assert.notEqual(commands[0].operationId, commands[2].operationId);
  assert.equal(commands[2].expectedRevision, 11);
  const patch = intent("gm-template-modify", "patch", { templateId: visiblePlan.id, patch: { name: "Уточнённый чертёж" } });
  unknown = true;
  assert.equal(await send(test, client, patch), null);
  assert.equal(commands.length, 5);
  assert.equal(client.canRetry, true, notices.at(-1)?.message);
  assert.match(notices.at(-1).message, /Результат действия неизвестен/);
  assert.doesNotMatch(notices.at(-1).message, /OUTCOME_UNKNOWN|operationId/i);
  assert.equal(await send(test, client, patch), null);
  assert.equal(commands.length, 5);
  assert.ok((await client.retry()).ok);
  assert.deepEqual(commands.at(-1), commands.at(-2));
  assert.equal(test.writes, 2);
}

{
  const owner = structuredClone(initialHolding);
  owner.people.list.push({ id: "worker", name: "Работник", age: 30, homeBuildingId: "yard", workAllocations: [
    { sourceId: "shop", functionId: "service:desk", id: "visit", normalQd: 2 }
  ] });
  const test = harness(gm, owner);
  const previews = [];
  const calls = [];
  const client = createBuildingCommandClient({
    dispatch: (request) => { calls.push(request); return test.dispatch(request); },
    refresh: () => test.readState().revision,
    confirm: (preview, command) => { previews.push(render("confirmation", describeBuildingPreview(preview, command))); return true; }
  });
  assert.ok((await send(test, client, shopIntent("gm-building-modify", "patch", { lifecycle: "disabled" }))).ok);
  assert.match(previews[0], /Снимутся назначения на 2 QD/);
  assert.deepEqual(test.readState().holding.people.list[0].workAllocations, []);
  assert.ok((await send(test, client, intent("demolition", "demolish", {}, "yard"))).ok);
  assert.match(previews[1], /Потребуется расселить жителей — 1/);
  for (const index of [0, 2]) {
    assert.equal(calls[index].preview, true);
    assert.ok(calls[index + 1].confirmed && calls[index + 1].token);
    assert.deepEqual(calls[index].args, calls[index + 1].args);
  }
}

class FixtureApplication {
  async _preRender() {}
  async _prepareContext() { return {}; }
  _onRender() {}
  async _onClose() {}
  async render(options = {}) {
    this.rendered = true;
    this.context = await this._prepareContext(options);
    await this._preRender(this.context, options);
    this.html = renderer.partials[this.constructor.PARTS.content.template](this.context);
    if (this.nextRoot) this.element = this.nextRoot();
    await this._onRender(this.context, options);
    return this;
  }
}
globalThis.Handlebars = renderer;
globalThis.foundry = { applications: { api: { ApplicationV2: FixtureApplication, HandlebarsApplicationMixin: (Base) => Base },
  handlebars: { loadTemplates: async (paths) => paths } } };
const { BuildingWindowV74 } = await import("../apps/buildings/building-window.js");
const { TemplateBrowserV74 } = await import("../apps/buildings/template-browser-v74.js");
const { bindBuildingsTabV74 } = await import("../apps/buildings/tab-v74.js");

{
  const { openTemplateBrowser } = await import("../apps/building-routes.js");
  const calls = [];
  const holdingId = initialHolding.id;
  const catalog = new TemplateBrowserV74({ holdingId, ports: harness(), returnTo: () => calls.push("parent") });
  catalog.render = async () => {};
  TemplateBrowserV74.instances.add(catalog);
  await openTemplateBrowser({ holdingId, returnTo: async () => { calls.push("manager"); } });
  await catalog._onClose({});
  assert.deepEqual(calls, ["manager"], "a void manager return callback must not also invoke the previous parent");
}

for (const closeBuildingFirst of [false, true]) {
  const { openTemplateBrowser } = await import("../apps/building-routes.js");
  const calls = [];
  const holdingId = initialHolding.id;
  const catalog = new TemplateBrowserV74({ holdingId, ports: harness(), returnTo: () => calls.push("manager") });
  const target = { dataset: { id: visiblePlan.id }, closest() {}, getAttribute() {} };
  const building = new BuildingWindowV74({ holdingId, buildingId: shop.id, ports: { ...harness(), openTemplateBrowser },
    returnTo: catalog.returnAfter(target) });
  catalog.rendered = building.rendered = true;
  catalog.render = async () => { calls.push("catalog"); };
  building.render = async () => { calls.push("building"); };
  TemplateBrowserV74.instances.add(catalog);
  assert.equal(await building.onPassport({ currentTarget: target }), catalog);
  const close = async (window) => { window.rendered = false; await window._onClose({}); };
  if (closeBuildingFirst) await close(building);
  calls.length = 0;
  await close(catalog);
  assert.equal(catalog.returnToCaller, null);
  if (!closeBuildingFirst) await close(building);
  assert.deepEqual(calls, [closeBuildingFirst ? "manager" : "building"]);
}


{
  const label = {};
  const controls = { mode: {}, runLimit: { closest: () => label } };
  const form = { elements: { namedItem: (name) => controls[name] } };
  for (const mode of ["continuous", "runLimit", "paused", "runLimit", "drainOnly"]) {
    controls.mode.value = mode;
    BuildingWindowV74.prototype.syncModeLimit(form);
    assert.equal(label.hidden, mode !== "runLimit");
    assert.equal(controls.runLimit.disabled, mode !== "runLimit");
  }
}

{
  const test = harness();
  const listeners = new Map();
  const root = { addEventListener: (type, listener) => listeners.set(type, listener), contains: () => true };
  let rendered;
  const updated = new Promise((resolve) => { rendered = resolve; });
  const unbind = await bindBuildingsTabV74({}, root, { ...test, snapshot: test.readState(),
    render: (model) => rendered(render("tab-cards", model)) });
  const button = { dataset: { action: "v74-move-down", buildingId: shop.id }, closest: () => button };
  listeners.get("click")({ type: "click", target: button });
  assertPlayerHtml(await updated);
  assert.deepEqual(test.readState().holding.buildings.list.map(({ id }) => id), ["yard", "secret-site", shop.id]);
  unbind();
}

{
  const test = harness();
  const listeners = new Map(), scrolled = [];
  let planner;
  const container = { getBoundingClientRect: () => ({ top: 50, bottom: 300 }) };
  const button = { dataset: { action: "v74-workforce", buildingId: shop.id, functionId: "service:desk" }, closest: () => button };
  const replacement = { closest: () => container, focus: () => { root.ownerDocument.activeElement = replacement; },
    scrollIntoView: (options) => scrolled.push(options) };
  const root = { ownerDocument: {}, contains: () => true, addEventListener: (type, listener) => listeners.set(type, listener),
    querySelector: (selector) => selector.includes('data-building-id="shop"') && !selector.includes('data-function-id') ? replacement : null };
  const unbind = await bindBuildingsTabV74({}, root, { ...test, snapshot: test.readState(), render() {},
    openWorkforcePlanner: (options) => { planner = options; } });
  listeners.get("click")({ type: "click", target: button });
  await planner.returnTo();
  assert.equal(root.ownerDocument.activeElement, replacement);
  replacement.getBoundingClientRect = () => ({ top: 50, bottom: 82 });
  await planner.returnTo();
  assert.deepEqual(scrolled, []);
  replacement.getBoundingClientRect = () => ({ top: 49, bottom: 81 });
  await planner.returnTo();
  assert.deepEqual(scrolled, [{ block: "nearest" }]);
  unbind();
}

for (const user of [player, gm]) {
  const test = harness(user);
  const requests = [];
  let planner;
  const fields = { notes: { name: "notes", type: "textarea", value: "", dataset: { v74Type: "string" } } };
  const form = { dataset: { v74Form: "instance", v74Submit: "instance" }, elements: [fields.notes] };
  const app = new BuildingWindowV74({ holdingId: initialHolding.id, buildingId: shop.id, ports: {
    ...test, dispatch: (request) => { requests.push(request); return test.dispatch(request); },
    openWorkforcePlanner: (options) => { planner = options; }, confirm: () => true
  } });
  const focusEvents = [];
  const crewCommand = await BuildingWindowV74.prototype.submitBuildingForm.call({ buildingId: shop.id,
    runBuildingCommand: (command) => command }, { dataset: { v74Form: "crew", v74Submit: "crew" },
    elements: [fields.notes, { name: "constructionCrewId", value: "crew-pub", dataset: { v74Type: "string" } }] }, {});
  assert.deepEqual(crewCommand, { type: "instance-edit", action: "patch", buildingId: shop.id, args: { constructionCrewId: "crew-pub" } });
  let active;
  const scrolled = [];
  const scroll = { scrollTop: 0, getBoundingClientRect: () => ({ top: 10, bottom: 250 }) };
  const returned = { isConnected: true, closest: () => scroll, getBoundingClientRect: () => ({ top: 225, bottom: 257 }),
    scrollIntoView: (options) => scrolled.push(options) };
  app.nextRoot = () => {
    fields.notes.value = test.readState().holding.buildings.list[0].notes ?? "";
    return {
      ownerDocument: { get activeElement() { return active; } },
      contains: (element) => active === element && element?.isConnected,
      addEventListener() {},
      querySelector: (selector) => selector === "[data-v74-scroll]" ? scroll : { focus() { focusEvents.push(selector); active = returned; } },
      querySelectorAll: (selector) => selector === "[data-v74-form]" && app.tab === "overview" ? [form] : []
    };
  };
  await app.render();
  fields.notes.value = "Несохранённая идея";
  fields.notes.closest = () => form;
  app.onFieldInput({ target: fields.notes });
  test.revise();
  await app.submitBuildingForm(form, {});
  assert.equal(test.writes, 0);
  assert.equal(fields.notes.value, "Несохранённая идея");
  assert.match(app.html, user.isGM ? /Владение изменилось\. Обновите окно\./ : /Данные изменились/);
  assert.equal(app.snapshot.revision, test.readState().revision);
  if (user.isGM) {
    assert.equal(requests.length, 1);
    assert.equal(requests[0].type, "gm-building-modify");
    assert.equal(requests[0].action, "patch");
    assert.equal(requests[0].preview, true);
    await app.submitBuildingForm(form, {});
    assert.equal(test.writes, 1);
    assert.equal(test.readState().holding.buildings.list[0].notes, "Несохранённая идея");
  }
  const tab = { dataset: { fblsTabValue: "production" }, getAttribute() {}, closest() {} };
  await app.onTab({ currentTarget: tab });
  assert.equal(app.tab, "production");
  assert.match(app.html, /Рецепты и партии/);
  const target = { dataset: { functionId: "craft:work" }, getAttribute() {}, closest() {}, isConnected: false };
  scroll.scrollTop = 73;
  app.onWorkforce({ currentTarget: target });
  assert.deepEqual({ ...planner, returnTo: undefined }, { holdingId: initialHolding.id, sourceId: shop.id, functionId: "craft:work", returnTo: undefined });
  app.tab = "overview";
  await app.render();
  active = null;
  await planner.returnTo();
  assert.equal(app.tab, "production");
  assert.equal(scroll.scrollTop, 73);
  assert.ok(focusEvents.some((selector) => selector.includes('data-function-id="craft:work"')));
  assert.deepEqual(scrolled, [{ block: "nearest" }]);

  // Even when Foundry ApplicationV2 omits options.focus in _onRender, explicitReturn on pendingFocus still triggers scrollIntoView.
  scrolled.length = 0;
  const origRender = app.render.bind(app);
  app.render = (opts = {}) => origRender({ ...opts, focus: undefined });
  await app.onWorkforce({ currentTarget: { dataset: { functionId: "craft:work" } } });
  await planner.returnTo();
  assert.deepEqual(scrolled, [{ block: "nearest" }]);
  app.render = origRender;
  const { openBuilding } = await import("../apps/building-routes.js");
  const originalReturn = () => {};
  app.returnToParent = originalReturn;
  BuildingWindowV74.instances.add(app);
  assert.equal(await openBuilding({ standard: true, holdingId: app.holdingId, buildingId: app.buildingId, returnTo: () => {} }), app);
  assert.equal(app.returnToParent, originalReturn);
  app.returnToParent = null;
  await openBuilding({ standard: true, holdingId: app.holdingId, buildingId: app.buildingId, returnTo: () => {} });
  assert.equal(app.returnToParent, null, "reusing a root window must not create a return cycle");
  BuildingWindowV74.instances.delete(app);
  app.rendered = false;
  app.tab = "overview";
  await planner.returnTo();
  assert.equal(app.rendered, false);
  assert.equal(app.tab, "overview");
}

{
  const test = harness();
  const wire = [];
  let timedOut = false;
  const app = new BuildingWindowV74({ holdingId: initialHolding.id, buildingId: "yard", ports: {
    ...test, confirm: () => true,
    dispatch: async (request) => {
      wire.push(request);
      const result = await test.dispatch(request);
      if (request.confirmed && !timedOut) {
        timedOut = true;
        throw Object.assign(new Error(), { code: COMMAND_ERROR.OUTCOME_UNKNOWN });
      }
      return result;
    }
  } });
  await app.render();
  await app.onControlCommand({ currentTarget: { dataset: { commandType: "demolition", commandAction: "demolish" } } });
  assert.match(app.html, /Здание недоступно/);
  assert.match(app.html, /Результат действия неизвестен/);
  assert.match(app.html, /data-action="v74-retry"/);
  assert.match(app.html, /<div class="fbls-v74-notice fbls-callout is-warning" aria-live="polite">\s*<p>[^<]+<\/p>\s*<button[^>]*data-action="v74-retry"[^>]*>Повторить отправку<\/button>\s*<\/div>/);
  assert.equal(wire.length, 2);
  await app.onRetry({ currentTarget: {} });
  assert.deepEqual(wire[1], wire[2]);
  assert.doesNotMatch(app.html, /data-action="v74-retry"/);
  assert.equal(test.writes, 1);
}

{
  const test = harness(gm);
  const openedProjects = [];
  const app = new TemplateBrowserV74({
    holdingId: initialHolding.id,
    ports: { ...test, confirm: () => true, openBuilding: (args) => { openedProjects.push(args); } }
  });
  await app.render();
  assert.match(app.html, /Создать чертёж/);
  await app.onCreate({ currentTarget: {} });
  assert.match(app.html, /Новый чертёж/);
  const id = "fresh";
  const values = { id, name: "Новый чертёж", description: "Описание" };
  const form = { dataset: { v74Form: "template:new", v74Submit: "template", v74Native: "true" } };
  for (const [name, value] of Object.entries(values)) app.changeNative(form, name, { value });
  app.changeNative(form, "service.leisure.maxBonus", { value: 4 });
  app.changeNative(form, "housing.capacity", { value: 12 });
  app.changeNative(form, "defense.base", { value: 2 });
  app.changeNative(form, "storage.capacity", { value: 15 });
  for (const { id: tab } of describeTemplateEditorV74(test.readState()).tabs) {
    const html = render("template-editor", describeTemplateEditorV74(test.readState(), undefined, tab, app.drafts.get("template:new")));
    assert.doesNotMatch(html, /data-v74-type="record"|mechanics|JSON/);
  }
  assert.ok((await app.submitBuildingForm(form, {}))?.ok);
  assert.match(app.html, /Править чертёж/);
  assert.equal(app.templateId, id);
  const saved = test.readState().catalog.buildings.find((row) => row.id === id);
  assert.deepEqual([saved.service.leisure.maxBonus, saved.housing.capacity, saved.defense.base, saved.storage.capacity], [4, 12, 2, 15]);
  const draft = new Map();
  updateNativeDraft(saved, draft, "operations", { add: "craft" });
  updateNativeDraft(saved, draft, "operations.0.recipe.inputs", { add: "resource" });
  updateNativeDraft(saved, draft, "operations.0.recipe.inputs.0.resourceId", { resource: { id: "group:timber" } });
  updateNativeDraft(saved, draft, "operations.0.recipe.outputs.0.resourceId", { resource: { id: "stone" } });
  updateNativeDraft(saved, draft, "operations.0.useWorkerQualification", { value: false });
  const editor = render("template-editor", describeTemplateEditorV74(test.readState(), id, "production", draft));
  assert.match(editor, /data-action="v74-resource"/);
  assert.match(editor, /value="masonry"/);
  assert.equal(nativePatch(draft, true).production.operations[0].recipe.inputs[0].resourceId, "group:timber");
  await app.onPlan({ currentTarget: {} });
  assert.match(app.html, /Проект создан · без бригады · материалы ещё не списаны/);
  assert.match(app.html, /Открыть проект/);
  const plannedRow = test.readState().holding.buildings.list.find((row) => row.templateId === id && row.lifecycle === "planned");
  assert.ok(plannedRow);
  assert.equal(openedProjects.length, 1, "UX-05: onPlan automatically opens the newly created project window");
  assert.equal(openedProjects[0].buildingId, plannedRow.id);
  assert.equal(openedProjects[0].standard, true);
  app.rendered = false;
  await openedProjects[0].returnTo();
  assert.equal(app.rendered, false, "a project cannot reopen a closed template browser");
  app.rendered = true;
  await app.onUnlock({ currentTarget: { dataset: { unlocked: "false" } } });
  assert.equal(test.readState().catalog.buildings.find((row) => row.id === id).unlocked, false);
  assert.equal(app.passport.canPlan, false);
  const visibility = { dataset: { v74Form: `template-visibility:${id}`, v74Submit: "visibility" },
    elements: [{ name: "visibility", value: "gm", dataset: { v74Type: "string" } }] };
  await app.submitBuildingForm(visibility, {});
  assert.equal(test.readState().catalog.buildings.find((row) => row.id === id).visibility, "gm");
  await app.onEdit({ currentTarget: {} });
  const rename = { dataset: { v74Form: `template:${id}`, v74Submit: "template", v74Native: "true" } };
  app.drafts.set(rename.dataset.v74Form, draft);
  rename.elements = [{ name: "name", value: "Правленый чертёж", dataset: { v74Type: "string" }, closest: () => rename }];
  app.onFieldInput({ target: rename.elements[0] });
  await app.submitBuildingForm(rename, {});
  assert.equal(app.passport.name, "Правленый чертёж");
  assert.equal(test.readState().catalog.buildings.find((row) => row.id === id).production.operations[0].useWorkerQualification, false);
  await app.onDelete({ currentTarget: {} });
  assert.equal(test.readState().catalog.buildings.some((row) => row.id === id), false);

  // Orchestrator audit checks: localized GM labels, catalog commands omit holdingId
  const gmUser = { id: "gm", isGM: true };
  const gmModel = describeBuildingWindowV74({ ...test.readState(), user: gmUser }, test.readState().holding.buildings.list[0].id, "rules");
  const allGmFields = gmModel.fields.flatMap((group) => group.fields);
  assert.ok(allGmFields.length > 30);
  for (const field of allGmFields) assert.notEqual(field.label, field.path, `Missing Russian label for ${field.path}`);
  const dispatchedCatalog = [];
  const catalogOnly = new TemplateBrowserV74({
    holdingId: "",
    ports: {
      readState: () => ({ ...test.readState(), user: gmUser }),
      dispatch: async (cmd) => { dispatchedCatalog.push(cmd); return { ok: true, templateId: "cat-only", revision: 1 }; },
      confirm: async () => true
    }
  });
  await catalogOnly.render();
  await catalogOnly.catalogCommand("toggleUnlock", { templateId: "cat-only", unlocked: false }, {});
  assert.equal(Object.hasOwn(dispatchedCatalog[0], "holdingId"), false, "gm-template-modify must not send holdingId");

  // CodeRabbit PR #38 regression checks:
  // 1. Demolition preview displays consumedFuelQty summed across preview.craft
  const demolitionPreview = describeBuildingPreview(
    { buildingName: "Кузница", craft: [{ consumedFuelQty: 2 }, { consumedFuelQty: 3 }] },
    { type: "demolition", action: "demolish", args: {} }
  );
  assert.ok(demolitionPreview.details.some((group) => group.items.includes("Потрачено топлива — 5")));

  // 2. Focus is not stolen when activeElement moved to a connected control outside the window during async render
  let stolenFocus = false;
  const chatInput = { isConnected: true };
  const body = {};
  const insideButton = { focus() { stolenFocus = true; } };
  const fakeRoot = {
    ownerDocument: { activeElement: chatInput, body, documentElement: {} },
    contains: (node) => node === insideButton,
    querySelector: () => insideButton,
    querySelectorAll: () => [],
    addEventListener: () => {},
    removeEventListener: () => {}
  };
  catalogOnly.element = fakeRoot;
  catalogOnly.pendingFocus = { element: insideButton, selector: "button" };
  await catalogOnly._onRender({}, {});
  assert.equal(stolenFocus, false, "must not steal focus from another window");
  assert.equal(catalogOnly._applicationFocusReturn, null);
  // Explicit return with focus: true still restores focus
  catalogOnly.pendingFocus = { element: insideButton, selector: "button" };
  await catalogOnly._onRender({}, { focus: true });
  assert.equal(stolenFocus, true, "explicit return with focus:true must restore focus");

  // PR #39 audit UI model regression checks:
  // 1. constructionCrewId renders as a select dropdown hiding GM-only crews from players
  const uiOwner = structuredClone(initialHolding);
  uiOwner.people.list = [
    { id: "pub-w", name: "Строитель", visibility: "public" },
    { id: "gm-w", name: "Секретный мастер", visibility: "gm" }
  ];
  uiOwner.constructionCrews = [
    { id: "crew-pub", name: "Общая бригада", leaderId: "pub-w", memberIds: [] },
    { id: "crew-gm", name: "Секретная бригада", leaderId: "gm-w", memberIds: [] }
  ];
  uiOwner.buildings.list[0].production.operations[0].preferredRoomId = "auto";
  const playerCrewModel = describeBuildingWindowV74({ holding: uiOwner, catalog: { buildings: [] }, revision: 1, user: player }, shop.id, "overview");
  const playerCrewField = playerCrewModel.fields.flatMap(({ fields }) => fields).find((f) => f.path === "constructionCrewId");
  assert.equal(playerCrewField.select, true, "constructionCrewId must render as a select dropdown");
  assert.deepEqual(playerCrewField.options.map((o) => o.value), ["", "crew-pub"], "players must only see public crews");
  const gmCrewModel = describeBuildingWindowV74({ holding: uiOwner, catalog: { buildings: [] }, revision: 1, user: gm }, shop.id, "rules");
  const gmCrewField = gmCrewModel.fields.flatMap(({ fields }) => fields).find((f) => f.path === "constructionCrewId");
  assert.deepEqual(gmCrewField.options.map((o) => o.value), ["", "crew-pub", "crew-gm"], "GM sees all crews in dropdown");
  assert.equal(gmCrewModel.fields.some((group) => group.title === "Дополнительные поля"), false, "audio and medical must be grouped in GM form");

  // 2. preferredRoomId select includes "auto" and selects it when active
  const prodModel = describeBuildingWindowV74({ holding: uiOwner, catalog: { buildings: [] }, revision: 1, user: player }, shop.id, "production");
  const roomField = prodModel.sections[0].rows[0].fields.find((f) => f.path === "preferredRoomId");
  assert.equal(roomField.options[0].value, "auto");
  assert.equal(roomField.options[0].selected, true);

  // 3. Inactive storage/housing GM fields carry activation hint
  const noStorageShop = shell("plain", { name: "Без склада", functions: { production: true, storage: false, housing: false } });
  const hintHolding = { ...uiOwner, buildings: { list: [noStorageShop] } };
  const hintModel = describeBuildingWindowV74({ holding: hintHolding, catalog: { buildings: [] }, revision: 1, user: gm }, noStorageShop.id, "rules");
  const storageCapField = hintModel.fields.flatMap(({ fields }) => fields).find((f) => f.path === "storage.capacity");
  assert.match(storageCapField.hint, /включите соответствующую функцию/);

  // 4. command-client surfaces construction roll details in notice
  let rollNotice = null;
  const rollClient = createBuildingCommandClient({
    dispatch: async () => ({ ok: true, dicePool: 3, rolls: [6, 2, 6], oldProgress: 1, nextProgress: 3, target: 4, completed: false }),
    refresh: async () => 2,
    confirm: async () => true,
    notify: (entry) => { rollNotice = entry; }
  });
  await rollClient.run({ type: "construction", action: "roll", holdingId: "holding", buildingId: "shop", expectedRevision: 1, args: { crewId: "crew-pub" } });
  assert.match(rollNotice.message, /3к6.*\[6, 2, 6\].*1 → 3\/4/);

  // 5. Buildings tab top crew card (busyLines) hides GM-only crews and GM-only projects from players
  const crewHost = {
    ...AssignmentDomain,
    _safeNumber: (v, d = 0) => (Number.isFinite(Number(v)) ? Number(v) : d),
    _workerType: () => "Строитель",
    _attributeSummary: () => "",
    _constructionMoraleModifier: () => ({ value: 0, reason: "" }),
    _traitBadges: () => []
  };
  const crewCardHolding = structuredClone(uiOwner);
  crewCardHolding.buildings.list.push(
    shell("gm-proj", { name: "Секретный бункер", visibility: "gm", lifecycle: "planned", constructionCrewId: "crew-pub" })
  );
  const playerCrewCard = crewHost._constructionCrew(crewCardHolding, null, { user: player });
  assert.deepEqual(playerCrewCard.busyLines.map((row) => row.id), ["crew-pub"], "player crew card must exclude crews with GM-only members");
  assert.equal(playerCrewCard.busyLines[0].label, "свободна", "player crew card must not leak GM-only project name");
  assert.equal(playerCrewCard.busyLines[0].busy, false);
  const gmCrewCard = crewHost._constructionCrew(crewCardHolding, null, { user: gm });
  assert.deepEqual(gmCrewCard.busyLines.map((row) => row.id), ["crew-pub", "crew-gm"], "GM sees all crews in crew card");
  assert.match(gmCrewCard.busyLines[0].label, /Секретный бункер/, "GM sees assigned GM-only project in crew card");

  // Smoke S4 regression: player disabling overtimeAllowed through command-client must preview, confirm, and trim OT (never silently save).
  const otHolding = structuredClone(initialHolding);
  otHolding.buildings.list[0].overtimeAllowed = true;
  otHolding.people.list = [
    { id: "w-mix", name: "Плотник", visibility: "public", workAllocations: [{ id: "a1", sourceId: shop.id, functionId: "craft:work", normalQd: 6, overtimeQd: 2 }] },
    { id: "w-ot", name: "Подёнщик", visibility: "public", workAllocations: [{ id: "a2", sourceId: shop.id, functionId: "craft:work", normalQd: 0, overtimeQd: 2 }] }
  ];
  otHolding.workforcePlan = {
    locks: [
      { personId: "w-mix", sourceId: shop.id, functionId: "craft:work" },
      { personId: "w-ot", sourceId: shop.id, functionId: "craft:work" }
    ],
    productionGoals: [],
    lastAutoSummary: null
  };
  const otTest = harness(player, otHolding);
  const otPrompts = [];
  const otNotices = [];
  let acceptPrompt = false;
  const otClient = createBuildingCommandClient({
    dispatch: otTest.dispatch,
    refresh: () => otTest.readState().revision,
    confirm: (preview, command) => {
      otPrompts.push(render("confirmation", describeBuildingPreview(preview, command)));
      return acceptPrompt;
    },
    notify: (entry) => otNotices.push(entry),
    user: () => player
  });
  // Cancel preserves overtimeAllowed, allocations and locks with no saved notice.
  const cancelled = await send(otTest, otClient, shopIntent("instance-edit", "patch", { overtimeAllowed: false }));
  assert.equal(cancelled, null);
  assert.equal(otPrompts.length, 1);
  assert.match(otPrompts[0], /Сократятся сверхурочные на 4 QD/);
  assert.match(otPrompts[0], /Снимутся закрепления — 1/);
  assert.equal(otNotices.length, 0, "cancelled confirmation must not show saved notice");
  assert.equal(otTest.readState().holding.buildings.list[0].overtimeAllowed, true);
  assert.equal(otTest.readState().holding.people.list[0].workAllocations[0].overtimeQd, 2);
  assert.equal(otTest.readState().holding.workforcePlan.locks.length, 2);

  // Confirm disables overtimeAllowed, keeps normalQd + its lock, removes OT-only allocation + its lock.
  acceptPrompt = true;
  const confirmedOt = await send(otTest, otClient, shopIntent("instance-edit", "patch", { overtimeAllowed: false }));
  assert.ok(confirmedOt?.ok);
  assert.equal(otPrompts.length, 2);
  assert.equal(otNotices.at(-1)?.tone, "info");
  assert.equal(otTest.readState().holding.buildings.list[0].overtimeAllowed, false);
  assert.deepEqual(otTest.readState().holding.people.list[0].workAllocations.map((row) => [row.normalQd, row.overtimeQd]), [[6, 0]]);
  assert.deepEqual(otTest.readState().holding.people.list[1].workAllocations, []);
  assert.deepEqual(otTest.readState().holding.workforcePlan.locks.map((row) => row.personId), ["w-mix"]);

  // Plain player rename commits without confirmation prompt.
  const renamed = await send(otTest, otClient, shopIntent("instance-edit", "patch", { name: "Обновлённый цех" }));
  assert.ok(renamed?.ok);
  assert.equal(otPrompts.length, 2, "plain rename must not trigger confirmation dialog");
  assert.equal(otTest.readState().holding.buildings.list[0].name, "Обновлённый цех");

  // Hidden worker assigned to OT still blocks player from disabling overtimeAllowed.
  const hiddenOtHolding = structuredClone(otHolding);
  hiddenOtHolding.people.list.push({
    id: "w-gm", name: "Тайный мастер", visibility: "gm",
    workAllocations: [{ id: "a3", sourceId: shop.id, functionId: "craft:work", normalQd: 0, overtimeQd: 2 }]
  });
  const blockedTest = harness(player, hiddenOtHolding);
  const blockedNotices = [];
  const blockedClient = createBuildingCommandClient({
    dispatch: blockedTest.dispatch,
    refresh: () => blockedTest.readState().revision,
    confirm: () => true,
    notify: (entry) => blockedNotices.push(entry),
    user: () => player
  });
  const blockedOt = await send(blockedTest, blockedClient, shopIntent("instance-edit", "patch", { overtimeAllowed: false }));
  assert.equal(blockedOt, null);
  assert.equal(blockedNotices.at(-1)?.tone, "error");
  assert.equal(blockedTest.readState().holding.buildings.list[0].overtimeAllowed, true);

  // Step 4: buildingControlCommand and demolition preview support herdDisposition: "release".
  const { buildingControlCommand } = await import("../apps/buildings/window-v74.js");
  assert.deepEqual(buildingControlCommand({ commandType: "demolition", commandAction: "demolish", buildingId: "pen" },
    { herdRelease: true }).args, { herdDisposition: "release" });
  const releasePreview = render("confirmation", describeBuildingPreview({
    herds: [{ headcount: 5, releasedAdults: 3, lostYoungHeads: 2 }],
    labor: { totalQd: 0, removedLocks: [], removedGoals: [] }
  }, { type: "demolition", action: "demolish", args: { herdDisposition: "release" } }));
  assert.match(releasePreview, /Под открытое небо/);
  assert.match(releasePreview, /Взрослых животных — 3/);
  assert.match(releasePreview, /Молодняк будет потерян — 2 голов/);
  assert.doesNotMatch(releasePreview, /Стадо покинет владение/);

  // Step 6A CodeRabbit PR #60 regressions:
  // 1. Arch #1 & #2: player readiness hides holding.gm.modifiers, and allows a public instance of a GM-hidden template without leaking its name.
  const crSnap = harness(player).readState();
  crSnap.holding.gm.modifiers = { food: 25, technology: 0, culture: 0, war: 0 };
  const crPlan = crSnap.catalog.buildings[0];
  crPlan.requiredBuildingIds = [hiddenPlan.id];
  crPlan.requirements = { food: 20 };
  crSnap.holding.buildings.list.push(shell("pub-of-hidden", { templateId: hiddenPlan.id, visibility: "public", bonuses: { food: 20 } }));
  const crPlayerPass = describeBlueprintPassportV74(crSnap, crPlan.id);
  assert.equal(crPlayerPass.requirements.development[0].current, 20, "player readiness excludes holding.gm.modifiers");
  assert.equal(crPlayerPass.canPlan, true, "public instance of GM-hidden template satisfies player readiness");
  assert.doesNotMatch(JSON.stringify(crPlayerPass), /secret-plan|PRIVATE-PLAN/);
  const crGmPass = describeBlueprintPassportV74({ ...crSnap, user: gm }, crPlan.id);
  assert.equal(crGmPass.requirements.development[0].current, 45, "GM readiness includes holding.gm.modifiers");

  // 2. Card upkeep includes active visible operation upkeep and occupied excavated crypt (excluding hidden GM operations).
  const upkeepHolding = structuredClone(initialHolding);
  const crypt = shell("crypt-1", { templateId: "laputa-excavated-crypt", name: "Склеп", baseUpkeepMonthlyCopper: 0, operatingUpkeepMonthlyCopper: 0 });
  const opBld = shell("op-upkeep", {
    name: "Цех с расходами",
    baseUpkeepMonthlyCopper: 0,
    operatingUpkeepMonthlyCopper: 0,
    production: {
      version: 2,
      operations: [
        { id: "vis", kind: "service", enabled: true, visibility: "public", minQd: 4, revenueMode: "none", finance: { upkeepScope: "operation", dailyRateCopper: 2, operatingUpkeepCopper: 7 } },
        { id: "hid", kind: "service", enabled: true, visibility: "gm", minQd: 4, revenueMode: "none", finance: { upkeepScope: "operation", dailyRateCopper: 2, operatingUpkeepCopper: 11 } }
      ]
    }
  });
  upkeepHolding.buildings.list.push(crypt, opBld);
  upkeepHolding.people.list = [{
    id: "u-worker", name: "Мастер", visibility: "public",
    workAllocations: [
      { id: "ua1", sourceId: opBld.id, functionId: "service:vis", normalQd: 4, overtimeQd: 0 },
      { id: "ua2", sourceId: opBld.id, functionId: "service:hid", normalQd: 4, overtimeQd: 0 }
    ]
  }];
  const upkeepSnap = harness(player, upkeepHolding).readState();
  assert.equal(describeBuildingsTabV74(upkeepSnap).cards.find((c) => c.buildingId === "crypt-1").cost, "0 ММ/дес.");
  const { FinanceTreasuryDomain } = await import("../apps/domains/finance/treasury-domain.js");
  const upkeep = (publicOnly) => FinanceTreasuryDomain._canonicalFinanceProjection.call({
    _moneyCopper: () => 0, _safeNumber: (value, fallback) => value ?? fallback
  }, upkeepHolding, { publicOnly }).upkeepMonthCopper;
  const baseline = [upkeep(true), upkeep(false)];
  upkeepHolding.storage.items.push({ roomId: crypt.id, qty: 1, visibility: "gm" });
  assert.deepEqual([upkeep(true), upkeep(false)], [baseline[0], baseline[1] + 18]);
  upkeepHolding.storage.items.pop();
  upkeepHolding.storage.resources.push({ id: "cr-stock", resourceId: "timber", name: "Древесина", qty: 5, roomId: "crypt-1", visibility: "public" });
  const occupiedCards = describeBuildingsTabV74(harness(player, upkeepHolding).readState()).cards;
  assert.equal(occupiedCards.find((c) => c.buildingId === "crypt-1").cost, "6 ММ/дес.");
  assert.equal(occupiedCards.find((c) => c.buildingId === "op-upkeep").cost, "7 ММ/дес.");
  assert.equal(describeBuildingsTabV74(harness(gm, upkeepHolding).readState()).cards.find((c) => c.buildingId === "op-upkeep").cost, "18 ММ/дес.");

  // 3. Construction view excludes noAutoConsume materials for group requirements but keeps them for explicit resourceId.
  const matHolding = structuredClone(initialHolding);
  matHolding.buildings.list.push(shell("proj-mat", {
    name: "Стены", lifecycle: "planned", buildTarget: 2, buildProgress: 0,
    materialCosts: [
      { id: "c-grp", resourceGroup: "masonry", qty: 4 },
      { id: "c-exp", resourceId: "marble", qty: 4 }
    ]
  }));
  matHolding.storage.resources = [
    { id: "m-1", resourceId: "marble", name: "Мрамор", qty: 6, roomId: "outdoors", noAutoConsume: true, visibility: "public" },
    { id: "m-2", resourceId: "stone", name: "Камень", qty: 1, roomId: "outdoors", visibility: "public" }
  ];
  const matWin = describeBuildingWindowV74(harness(player, matHolding).readState(), "proj-mat", "construction");
  assert.equal(matWin.construction.costs[0].stock, 1, "group requirement excludes noAutoConsume marble");
  assert.equal(matWin.construction.costs[0].short, true);
  assert.equal(matWin.construction.costs[1].stock, 6, "explicit resourceId still counts marble");
  assert.equal(matWin.construction.costs[1].short, false);

  // 4. Herd report does not show fake -0 spoilage when storage expiration is unattributed.
  const herdHolding = structuredClone(initialHolding);
  const pen = shell("pen-cr", {
    name: "Хлев",
    production: { version: 2, operations: [{ id: "herd", kind: "livestock", enabled: true, speciesId: "goats", herd: { adults: 2, breedingMales: 1 } }] }
  });
  herdHolding.buildings.list.push(pen);
  const herdSnap = {
    ...harness(player, herdHolding).readState(),
    lastReport: {
      production: { outputs: [{ sourceId: "pen-cr", functionId: "livestock:herd", resourceId: "milk", qty: 10, roomId: "outdoors" }] },
      ledger: [{ status: "expired", resourceId: "milk", qty: -3, roomId: "outdoors" }]
    }
  };
  const herdHtml = render("building-window", describeBuildingWindowV74(herdSnap, "pen-cr", "production"));
  assert.match(herdHtml, /произведено \+10/);
  assert.match(herdHtml, /порча на складе −3/);
  assert.doesNotMatch(herdHtml, /испортилось −0/);

  // Step 6B auditor regressions:
  // 1. nativePatch strips non-policy section keys (labor.version, bonuses.morale, audio.track) so gm-building-modify succeeds on real buildings.
  const patchHolding = structuredClone(initialHolding);
  patchHolding.buildings.list[0].labor = { version: 2, capacityQd: 100 };
  patchHolding.buildings.list[0].bonuses = { food: 1, technology: 0, culture: 0, war: 0, morale: 2 };
  patchHolding.buildings.list[0].audio = { mode: "file", track: "a.ogg", src: "a.ogg", playlistId: "", soundId: "", volume: 0.5, loop: true };
  patchHolding.buildings.list[0].service = { leisure: { functionId: "culture", kind: "hospitality", capacity: 15, qdPerCapacity: 1, maxBonus: 6 } };
  const gmPatchTest = harness(gm, patchHolding);
  const gmWin = new BuildingWindowV74({ holdingId: patchHolding.id, buildingId: shop.id, ports: { ...gmPatchTest, confirm: () => true } });
  await gmWin.render();
  const nativeForm = { dataset: { v74Form: "native-instance", v74Submit: "instance", v74Native: "true" } };
  gmWin.changeNative(nativeForm, "operations.0.label", { value: "Новая линия" });
  gmPatchTest.revise();
  gmWin.tab = "production";
  await gmWin.render();
  assert.equal(await gmWin.submitBuildingForm(nativeForm, {}), null);
  assert.equal(gmPatchTest.writes, 0);
  assert.match(gmWin.notice.message, /Владение изменилось.*Черновик сохранён/);
  assert.ok(gmWin.drafts.get("native-instance").has("operations"));
  assert.equal(gmWin.draftRevisions.get("native-instance"), gmWin.snapshot.revision);
  assert.ok((await gmWin.submitBuildingForm(nativeForm, {}))?.ok);
  // In-flight edit during save rebases remaining draft to receipt.revision (no self-conflict)
  gmWin.changeNative(nativeForm, "operations.0.label", { value: "Первая правка" });
  const inFlight = gmWin.submitBuildingForm(nativeForm, {});
  gmWin.changeNative(nativeForm, "operations.0.label", { value: "Вторая правка" });
  const firstReceipt = await inFlight;
  assert.ok(firstReceipt?.ok);
  assert.equal(gmWin.draftRevisions.get("native-instance"), firstReceipt.revision);
  assert.ok((await gmWin.submitBuildingForm(nativeForm, {}))?.ok);
  assert.equal(gmPatchTest.readState().holding.buildings.list[0].production.operations[0].label, "Вторая правка");
  gmWin.changeNative(nativeForm, "labor.capacityQd", { value: 120 });
  gmWin.changeNative(nativeForm, "bonuses.food", { value: 3 });
  gmWin.changeNative(nativeForm, "audio.volume", { value: 0.8 });
  gmWin.changeNative(nativeForm, "service.leisure.maxBonus", { value: null });
  const neighbor = new BuildingWindowV74({ holdingId: patchHolding.id, buildingId: shop.id, ports: { ...gmPatchTest, confirm: () => true } });
  await neighbor.render();
  neighbor.changeNative(nativeForm, "service.leisure.capacity", { value: 17 });
  assert.ok((await neighbor.submitBuildingForm(nativeForm, {}))?.ok);
  assert.equal(await gmWin.submitBuildingForm(nativeForm, {}), null);
  assert.match(gmWin.notice.message, /Черновик сохранён/);
  const savedInstance = await gmWin.submitBuildingForm(nativeForm, {});
  assert.ok(savedInstance?.ok, "native building patch must sanitize extra section keys and clear nullable maxBonus");
  const updatedShop = gmPatchTest.readState().holding.buildings.list[0];
  assert.equal(updatedShop.labor.capacityQd, 120);
  assert.equal(updatedShop.bonuses.food, 3);
  assert.equal(updatedShop.audio.volume, 0.8);
  assert.equal(Object.hasOwn(updatedShop.service.leisure, "maxBonus"), false);
  assert.equal(updatedShop.service.leisure.capacity, 17);

  // 2. Line editor uses world seasons (Зарость/Ухудно) and localized Russian resource labels.
  const prodHtml = render("building-window", describeBuildingWindowV74(gmPatchTest.readState(), shop.id, "production"));
  assert.match(prodHtml, /Зарость I/);
  assert.doesNotMatch(prodHtml, /<option value="spring"[^>]*>Весна<\/option>/);

  // 3. CodeRabbit PR #61 regressions:
  // 3a. Sparse section patch preserves concurrent sibling edits (e.g. service.leisure.maxBonus edited elsewhere while editing kind).
  const sparseDraft = new Map();
  const leisureSource = { id: "inn-s", service: { leisure: { functionId: "culture", kind: "hospitality", capacity: 15, qdPerCapacity: 1, maxBonus: 6 } } };
  updateNativeDraft(leisureSource, sparseDraft, "service.leisure.kind", { value: "music" });
  assert.deepEqual(nativePatch(sparseDraft, false), { service: { leisure: { kind: "music" } } },
    "sparse nativePatch emits only edited leisure subfield");

  // 3b. Selecting suitableSelectors/optimalSelectors initializes workerProfile.production so workerProductionQualification applies type bonus.
  const { workerProductionQualification } = await import("../engines/workers/building-qualification.js");
  const wpDraft = new Map();
  updateNativeDraft({ id: "custom-wp", name: "Свой цех" }, wpDraft, "workerProfile.suitableSelectors", { value: ["СИЛ"] });
  assert.ok(wpDraft.get("workerProfile").production, "production section initialized on selector edit");
  const qual = workerProductionQualification({ id: "custom-wp", workerProfile: wpDraft.get("workerProfile") },
    { attributes: { strength: 5, agility: 2, wits: 2, empathy: 2 } });
  assert.equal(qual.typeUnits, 2500, "suitable selector applies +25% bonus");

  // 3c. Deleting the only rule of clause 0 removes the empty clause so draft and rendered model keep identical clause indices.
  const clauseSource = { id: "cl-b", workerProfile: { admission: { hard: true, text: "", clauses: [[{ attribute: "strength", minimum: 3 }], [{ attribute: "wits", minimum: 4 }]] }, composition: [] } };
  const clauseDraft = new Map();
  updateNativeDraft(clauseSource, clauseDraft, "workerProfile.admission.clauses.0.0", { remove: true });
  assert.equal(clauseDraft.get("workerProfile").admission.clauses.length, 1);
  assert.equal(clauseDraft.get("workerProfile").admission.clauses[0][0].attribute, "wits");

  // 3d. validateBuildingContentPackV74 returns structured error (not uncaught TypeError) on allowedRecipes: [null].
  const { validateBuildingContentPackV74 } = await import("../data/v74/content-pack-validator.js");
  const badPack = validateBuildingContentPackV74({
    schema: "fbl-skyhold.content-pack", formatVersion: 1, id: "bad-alt-recipe",
    content: { buildings: [{ id: "b-bad", name: "Брак", production: { version: 2, operations: [{
      id: "c1", kind: "craft", recipe: { inputs: [], fuel: [], outputs: [{ resourceId: "stone", qty: 1 }], workQdTotal: 4 },
      allowedRecipes: [null]
    }] } }] }
  });
  assert.equal(badPack.ok, false);
  assert.match(badPack.errors[0], /Здание 1 \(b-bad\).*некорректный альтернативный рецепт/);

  // 4. Live smoke 6f9b873 regressions (S2, S4, S5, S6):
  // 4a. S5: BuildingWindowV74 overview renders ONLY ONE "Сохранить правки здания" button (native form submit, not empty command-controls patch).
  const gmOverviewHtml = render("building-window", describeBuildingWindowV74(gmPatchTest.readState(), shop.id, "overview"));
  assert.equal((gmOverviewHtml.match(/Сохранить правки здания/g) ?? []).length, 1,
    "GM building overview must have exactly one save button");
  assert.doesNotMatch(gmOverviewHtml, /data-command-type="gm-building-modify"/,
    "gm-building-modify.patch must not be rendered as an empty command-controls button");

  // 4b. S2 UX: multi-target building card prefixes idle line name on problem summary.
  const multiIdleHolding = structuredClone(initialHolding);
  const multiCard = describeBuildingCardV74(multiIdleHolding, shop, player);
  assert.match(multiCard.problem, /^Столярные работы: /);

  // 4c. S4a: sowing phase shows remaining labor QD and worker-day equivalent (not calendar days).
  const sowingHolding = structuredClone(initialHolding);
  sowingHolding.buildings.list[0].production.operations[1].phase = "sowing";
  sowingHolding.buildings.list[0].production.operations[1].phaseProgressQd = 1;
  sowingHolding.buildings.list[0].production.operations[1].crops[0].sowingWorkQd = 24;
  const sowingHtml = render("building-window", describeBuildingWindowV74(harness(player, sowingHolding).readState(), shop.id, "production"));
  assert.match(sowingHtml, /Осталось труда: 23 QD \(~6 чел\.-дн\.\)/);

  // 4d. S4b: projectTendayReportV74 preserves ONLY explicitly visibility:"public" expired rows in visible rooms (drops untagged legacy & GM stock/rooms).
  const { projectTendayReportV74 } = await import("../engines/production/projection.js");
  const spoilHolding = structuredClone(initialHolding);
  spoilHolding.buildings.list.push(shell("gm-cellar", { name: "Тайный погреб", visibility: "gm", functions: { storage: true }, storage: { capacity: 50 } }));
  const spoilReport = {
    periodQd: 40,
    production: { operations: [], outputs: [{ sourceId: "pen-cr", functionId: "livestock:herd", resourceId: "milk", qty: 10, roomId: "outdoors" }], inputs: [] },
    ledger: [
      { domain: "food", kind: "resource", resourceId: "milk", qty: -4, roomId: "outdoors", status: "expired", visibility: "public" },
      { domain: "food", kind: "resource", resourceId: "milk", qty: -5, roomId: "outdoors", status: "expired" },
      { domain: "food", kind: "resource", resourceId: "milk", qty: -2, roomId: "outdoors", status: "expired", visibility: "gm" },
      { domain: "food", kind: "resource", resourceId: "milk", qty: -3, roomId: "gm-cellar", status: "expired", visibility: "public" }
    ]
  };
  const playerProjected = projectTendayReportV74(spoilHolding, spoilReport, player);
  assert.deepEqual(playerProjected.ledger.map((row) => row.qty), [-4], "player sees only explicit public stock expiration in public rooms");

  // 4d-2. Live smoke a899472 regression: normalizeResourceRow & storageResourceStackKey preserve visibility:"gm" on storage rows,
  // so finishPerishableStoragePeriod stamps visibility:"gm" on hidden stock in public "outdoors" and player herd summary excludes it.
  const { normalizeResourceRow, storageResourceStackKey } = await import("../core/resources.js");
  const { finishPerishableStoragePeriod } = await import("../engines/economy/perishable-storage.js");
  const pubMilkRow = normalizeResourceRow({ id: "pub-milk", resourceId: "milk", qty: 41, roomId: "outdoors", batches: [{ id: "b-pub", qty: 41, ageQd: 7 }] });
  const gmMilkRow = normalizeResourceRow({ id: "gm-milk", resourceId: "milk", qty: 13, roomId: "outdoors", visibility: "gm", batches: [{ id: "b-gm", qty: 13, ageQd: 7 }] });
  assert.equal(gmMilkRow.visibility, "gm", "normalizeResourceRow must preserve visibility:'gm'");
  assert.notEqual(storageResourceStackKey(pubMilkRow), storageResourceStackKey(gmMilkRow), "public and GM stock rows must not share stack key");
  const mixedSpoilHolding = structuredClone(initialHolding);
  mixedSpoilHolding.buildings.list.push(shell("pen-mix", {
    name: "Хлев",
    production: { version: 2, operations: [{ id: "herd", kind: "livestock", enabled: true, speciesId: "goats", herd: { adults: 2, breedingMales: 1 } }] }
  }));
  mixedSpoilHolding.storage.resources = [pubMilkRow, gmMilkRow];
  const liveLedger = [];
  finishPerishableStoragePeriod({
    holding: mixedSpoilHolding, elapsedQd: 40, report: { food: { lines: [] } },
    appendLedger: (_rep, entries) => { liveLedger.push(...entries); }
  });
  const mixedRawReport = {
    periodQd: 40,
    production: { operations: [], outputs: [{ sourceId: "pen-mix", functionId: "livestock:herd", resourceId: "milk", qty: 43, roomId: "outdoors" }], inputs: [] },
    ledger: liveLedger
  };
  const gmMixedHtml = render("building-window", describeBuildingWindowV74({ ...harness(gm, mixedSpoilHolding).readState(), lastReport: mixedRawReport }, "pen-mix", "production"));
  const playerMixedHtml = render("building-window", describeBuildingWindowV74({
    ...harness(player, mixedSpoilHolding).readState(),
    lastReport: projectTendayReportV74(mixedSpoilHolding, mixedRawReport, player)
  }, "pen-mix", "production"));
  assert.match(gmMixedHtml, /порча на складе −54/, "GM sees total milk spoilage (41 public + 13 hidden)");
  assert.match(playerMixedHtml, /порча на складе −41/, "player sees only public milk spoilage (excludes 13 hidden)");

  // 4e. S6b: player culture/leisure profile summary localizes hospitality in Russian.
  const innHolding = structuredClone(initialHolding);
  innHolding.buildings.list.push(shell("inn-loc", {
    name: "Трактир", functions: { culture: true },
    service: { leisure: { functionId: "culture", kind: "hospitality", capacity: 15, qdPerCapacity: 1 } }
  }));
  const innCultureHtml = render("building-window", describeBuildingWindowV74(harness(player, innHolding).readState(), "inn-loc", "culture"));
  assert.match(innCultureHtml, /Вид досуга: Гостеприимство/);
  assert.doesNotMatch(innCultureHtml, /hospitality/);
}

console.log("Production v74 stage 3B: rendered role projections, field policy, offline dispatch, previews, retries and focus passed.");
