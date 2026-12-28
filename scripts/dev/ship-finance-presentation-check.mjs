import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { prepareShipFinancePresentation } from "../apps/domains/ship-finance-presentation.js";
import { prepareShipsContext, prepareShipWindowContext } from "../apps/ships-context.js";
import { shipMoneySummary, shipOutingSummary } from "../engines/ships/summary.js";
import { generateWorldShipOffers, quoteWorldShipBundle } from "../engines/ships/world-market.js";
import { departWorldShipBundle } from "../engines/ships/world-voyage.js";
import { worldMarketFixture } from "./world-ship-market-characterization-check.mjs";

function freeze(value) {
  if (!value || typeof value !== "object" || Object.isFrozen(value)) return value;
  for (const child of Object.values(value)) freeze(child);
  return Object.freeze(value);
}

const f = worldMarketFixture();
{
  const { foreignPortRunway } = await import("../apps/domains/ship-port-runway.js");
  const ship = { location: { kind: "market", label: "Secret" }, onboardCopper: 25, pendingPortBillCopper: 5,
    portBilling: { dailyCopper: 4, sinceQd: 0, carriedCopper: 5, chargedCopper: 0 } };
  const text = foreignPortRunway(ship, shipMoneySummary({}, ship));
  assert.match(text, /на 5 дн/);
  assert.doesNotMatch(text, /Secret/);
  ship.onboardCopper = 4;
  assert.match(foreignPortRunway(ship, shipMoneySummary({}, ship)), /не хватает/);
}
const offers = generateWorldShipOffers(f.data, f.holding, f.ship, { period: 0, random: () => 0.4 });
const plan = quoteWorldShipBundle(f.data, f.holding, f.ship, offers.slice(0, 2));
departWorldShipBundle(f.holding, f.ship, { operationId: "finance-bundle", plan, clockQd: 0 });
f.holding.visibility = "public";
f.holding.gm.playersCanManageShips = true;
const before = JSON.stringify(f.data);
freeze(f.data);
let gmView;
for (const isGM of [true, false]) {
  globalThis.game = { user: { id: isGM ? "gm" : "player", isGM },
    users: [{ id: "gm", isGM: true, active: true }], socket: { emit() { throw new Error("Viewing finance sent a mutation"); } } };
  const overviewContext = prepareShipsContext(f.holding, { data: f.data });
  const overview = overviewContext.rows[0];
  const detailContext = prepareShipWindowContext(f.holding, { data: f.data, shipId: f.ship.id });
  const detail = detailContext.rows[0];
  assert.equal(overview.financePresentation, undefined, "the fleet overview must not compose financial journals");
  assert.equal(overviewContext.fleetAccounting.tracked, true, "fleet overview exposes tracked fleet accounting to skyhold-ships.hbs");
  assert.ok(overviewContext.fleetAccounting.expenseCopper > 0);
  assert.match(overviewContext.fleetAccounting.expenseText, /[ЗСМ]/);
  assert.equal(detailContext.fleetAccounting, undefined, "single-ship window does not needlessly aggregate the fleet");
  const finance = detail.financePresentation;
  assert.equal(finance.outing.plannedExpenseCopper, plan.totalOperatingCopper,
    "the accepted bundle plan includes every unstarted leg, not only already prepaid travel");
  assert.equal(finance.outing.plannedIncomeCopper, plan.offers.reduce((sum, offer) => sum + offer.contract.rewardCopper, 0));
  assert.equal(finance.outing.plannedDays, plan.totalDurationQd / 4);
  assert.equal(finance.outing.canComparePlan, false, "unpaid promises must not look like realized deviations from a finished plan");
  assert.equal(finance.pendingPayments.length, 2);
  assert.equal(finance.outing.details.filter((row) => ["leg-start", "bundle-plan"].includes(row.kind)).every((row) => !row.hasAmount), true);
  assert.ok(finance.outing.details.find((row) => row.kind === "funding").isTransfer);
  assert.doesNotMatch(finance.outing.details.find((row) => row.kind === "bundle-plan").reason, /\d/,
    "internal copper totals in persisted plan notes must not masquerade as unlabeled player currency");
  if (isGM) gmView = finance;
  else assert.deepEqual(finance, gmView);
}
assert.equal(JSON.stringify(f.data), before, "GM/player finance views leave all ledgers, wallets, time and outcomes unchanged");

const holding = { storage: { moneyCopper: 1000 } };
const ship = { id: "ship", location: { kind: "market" }, onboardCopper: 20, pendingPortBillCopper: 30, idleUpkeepCopperPerDay: 10 };
let money = shipMoneySummary(holding, ship, { returnOffer: { quote: { operatingCopper: 100 } } });
let finance = prepareShipFinancePresentation(holding, ship, { money });
assert.equal(finance.mandatoryShortageCopper, 10);
assert.equal(finance.reserveShortageCopper, 120);
assert.equal(finance.mandatoryShortageCopper + finance.reserveShortageCopper, money.shortageCopper);
money = shipMoneySummary(holding, ship);
finance = prepareShipFinancePresentation(holding, ship, { money });
assert.equal(finance.reserveShortageCopper, null, "an unknown return cost cannot yield an exact reserve deficit");
money = shipMoneySummary(holding, { ...ship, onboardCopper: Infinity });
finance = prepareShipFinancePresentation(holding, ship, { money });
assert.equal(finance.mandatoryShortageCopper, null, "invalid money is not presented as an exact unpaid shortage");
assert.equal(finance.futureLegsShortageCopper, null);
assert.equal(finance.contingencyShortageCopper, null);

// Committed remaining bundle legs are surfaced separately from contingency reserve.
{
  const bundleMoney = {
    calculationValid: true, reserveKnown: true, balanceCopper: 500, obligationsCopper: 0,
    remainingOperatingCopper: 1200, contingencyReserveCopper: 300, reserveCopper: 1500, shortageCopper: 1000
  };
  const split = prepareShipFinancePresentation(holding, ship, { money: bundleMoney });
  assert.equal(split.mandatoryShortageCopper, 0);
  assert.equal(split.futureLegsShortageCopper, 700, "uncovered accepted legs are shown before optional reserve");
  assert.equal(split.contingencyShortageCopper, 300);
  assert.equal(split.futureLegsShortageCopper + split.contingencyShortageCopper, split.reserveShortageCopper);
}

const saved = {
  ...ship,
  activeVoyage: { quote: { contract: { cargo: { name: "Почта" }, rewardCopper: 500 } },
    outcome: { rewardCopper: 250, expenseCopper: 100 }, outcomeApplied: false }
};
finance = prepareShipFinancePresentation(holding, freeze(saved), { money });
assert.equal(finance.pendingPayments[0].amountCopper, 250, "saved outcomes replace nominal promises but are not received money");
assert.match(finance.pendingPayments[0].basisLabel, /сохранённому исходу/);
assert.equal(prepareShipFinancePresentation(holding, { ...saved, activeVoyage: { ...saved.activeVoyage, outcomeApplied: true } }, { money }).pendingPayments.length, 0);

const baseReport = {
  version: 1, id: "sale-start", knownSinceQd: 0, startedAtQd: 0, completedAtQd: 20,
  incomeCopper: 800, expenseCopper: 200, portExpenseCopper: 20, fundingCopper: 1000,
  plannedOperatingCopper: 180, plannedPreparationCopper: 0, plannedRewardCopper: 0, plannedDurationQd: 16,
  returnedCopper: 1600, startedLegs: 2, completedLegs: 2,
  details: [{ kind: "return", clockQd: 20, amountCopper: -1600, reason: "Возврат" },
    { kind: "outing-complete", clockQd: 20, amountCopper: 0, reason: "Дом" }]
};
const sale = { ownShipId: "ship", operationId: "sale-start", upfrontOperationId: "sale-start:upfront",
  upfrontCopper: 70, revenueCopper: 800, marketLabel: "Порт", status: "delivered" };
const finishedShip = { ...ship, activeVoyage: null, lastOuting: baseReport };
const saleHolding = { ...holding, special: { market: { outbound: { orders: [
  { ...sale, ownShipId: "another-ship", upfrontCopper: 900 },
  { ...sale, operationId: "older-sale", upfrontCopper: 999 }, sale
] } } } };
freeze(saleHolding);freeze(finishedShip);
const projected = shipOutingSummary(finishedShip);
finance = prepareShipFinancePresentation(saleHolding, finishedShip, { money, outingReport: projected });
assert.equal(finance.outing.marketExpenseCopper, 70, "only this ship and this outing's paid market receipt belongs to the result");
assert.equal(finance.outing.netCopper, 530);
assert.equal(finance.outing.totalExpenseCopper, 270);
assert.equal(finance.outing.plannedNetCopper, 550);
assert.equal(finance.outing.varianceCopper, -20);
assert.equal(finance.outing.balanceCopper, 1600, "returned cash retains allocated reserves and must remain distinct from earned money");
assert.equal(finance.outing.canComparePlan, true);
assert.equal(finance.outing.details.find((row) => row.kind === "return").displayAmountCopper, 1600);
assert.equal(finance.outing.details.find((row) => row.kind === "outing-complete").hasAmount, false);
assert.equal(projected.netCopper, 600, "the base ledger summary must not be rewritten by the cross-source presentation");
const again = prepareShipFinancePresentation(saleHolding, finishedShip, { money, outingReport: projected });
assert.deepEqual(again, finance, "repeat viewing never counts the market cost a second time");

const missingReceipt = { ...saleHolding, special: { market: { outbound: { orders: [{ ...sale, upfrontOperationId: "" }] } } } };
finance = prepareShipFinancePresentation(missingReceipt, finishedShip, { money, outingReport: projected });
assert.equal(finance.outing.netCopper, 600);
assert.equal(finance.outing.saleCostsUnknown, true, "a price snapshot alone is not evidence that it was paid");
assert.equal(finance.outing.canComparePlan, false);
const partialShip = { ...finishedShip, lastOuting: { ...baseReport, partial: true } };
finance = prepareShipFinancePresentation(saleHolding, partialShip, { money, outingReport: shipOutingSummary(partialShip) });
assert.equal(finance.outing.partial, true);
assert.equal(finance.outing.canComparePlan, false);

// Archived sales use the same visibility policy as new transport orders.
{
  const oldSale = { ...sale, marketId: "market-location:a", marketLabel: "LEGACY PRIVATE PORT" };
  const oldHolding = { ...holding, special: { market: { outbound: { orders: [oldSale] } } } };
  const oldShip = { ...finishedShip, lastOuting: { ...baseReport, details: [
    { kind: "leg-start", clockQd: 0, amountCopper: 0, reason: "Дом → LEGACY PRIVATE PORT" },
    { kind: "expense", clockQd: 0, amountCopper: -200, reason: "Автоматические расходы: Дом — LEGACY PRIVATE PORT" }
  ] } };
  const data = { catalog: { eventRegions: [{ value: "a", countryId: "private" }],
    marketEconomy: { countries: [{ id: "private", visibility: "gm" }] } } };
  const before = structuredClone({ oldHolding, oldShip, data });
  for (const isGM of [true, false]) {
    const view = prepareShipFinancePresentation(oldHolding, oldShip, {
      data, isGM, money, outingReport: shipOutingSummary(oldShip)
    });
    assert.equal(JSON.stringify(view).includes("LEGACY PRIVATE PORT"), isGM);
    assert.equal(view.outing.marketExpenseCopper, 70);
    assert.equal(view.outing.netCopper, 530);
    const pending = prepareShipFinancePresentation(oldHolding, oldShip, {
      data, isGM, money, ownSale: { ...oldSale, status: "booked" }
    });
    assert.equal(pending.pendingPayments[0].label, `Продажа: ${isGM ? "LEGACY PRIVATE PORT" : "Скрытый рынок"}`);
  }
  assert.deepEqual({ oldHolding, oldShip, data }, before, "legacy visibility never repairs or rewrites stored history");
  data.catalog.marketEconomy.countries[0].visibility = "public";
  assert.ok(JSON.stringify(prepareShipFinancePresentation(oldHolding, oldShip, {
    data, isGM: false, money, outingReport: shipOutingSummary(oldShip)
  })).includes("LEGACY PRIVATE PORT"), "public archived names remain available to players");
}

const template = readFileSync(new URL("../../templates/parts/ship-window/finance.hbs", import.meta.url), "utf8");
const adjustmentPosition = template.indexOf('data-ship-disclosure="funds:');
assert.ok(adjustmentPosition > 0, "finance template must contain manual adjustment disclosure");
const balancePosition = template.indexOf("Баланс и обязательства");
assert.ok(balancePosition >= 0 && balancePosition < adjustmentPosition, "the approved compact balance summary precedes the manual adjustment form");
for (const amount of ["moneySummary.walletCopper", "moneySummary.obligationsCopper", "moneySummary.reserveCopper", "moneySummary.freeCopper"]) {
  const position = template.indexOf(amount);
  assert.ok(position >= 0 && position < adjustmentPosition, `${amount} is visible before a financial operation`);
}
assert.doesNotMatch(template, /fblsShipGold/, "ship finance uses unified З / С / М currency formatting");
assert.match(template, /moneySummary\.contingencyReserveCopper/, "finance separates committed future legs from contingency reserve");
const futureLegsPosition = template.indexOf("financePresentation.futureLegsShortageCopper");
const contingencyPosition = template.indexOf("financePresentation.contingencyShortageCopper");
assert.ok(futureLegsPosition >= 0 && contingencyPosition >= 0 && futureLegsPosition < contingencyPosition,
  "uncovered committed legs warning precedes optional reserve warning");
assert.ok(template.indexOf("Неоплаченные обязательства") > adjustmentPosition, "the approved bill breakdown follows the operation, under a disclosure");
assert.match(template, /report.canComparePlan/);
assert.match(template, /#if hasAmount/);
assert.match(template, /Себестоимость складского груза/);
console.log("Ship finance presentation: full accepted bundle plan, saved versus received payments, bills/reserves, market-fee attribution, transfers, partial records and GM/player read-only parity passed.");
