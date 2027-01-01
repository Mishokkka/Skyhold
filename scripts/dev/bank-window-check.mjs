import assert from "node:assert/strict";
import { BANK_PRESETS } from "../data/banks.js";
import { SkyholdData, registerMarketOperationExecutor, handleSkyholdSocketPayload } from "../data/store.js";
import { openBankDeposit } from "../engines/economy/bank-deposits.js";

globalThis.foundry = { applications: { api: { ApplicationV2: class {
  constructor(options) { this.id = options.id; }
  // Foundry V13/V14 owns this getter; application view state must not replace it.
  get state() { return 0; }
  async _prepareContext() { return {}; }
  async _onRender() {}
  render() { return this; }
  async close() {}
}, HandlebarsApplicationMixin: (Base) => Base } } };
const gm = { id: "gm", isGM: true, active: true };
globalThis.game = { user: gm, users: [gm], settings: { get() {} }, modules: new Map(), socket: { emit() {} } };
const warnings = []; globalThis.ui = { notifications: { warn: (text) => warnings.push(text) } };
const { SkyholdBankApp } = await import("../apps/bank-app.js");
let data = { meta: { revision: 1 }, catalog: { banks: structuredClone(BANK_PRESETS) }, holdings: [
  { id: "village", name: "Поселение", visibility: "public", gm: { playersCanUseStorage: true }, special: {}, storage: { moneyCopper: 10000 } }
] };
SkyholdData.view = () => data;
let writes = 0;
SkyholdData.transaction = async (updater) => { const draft = structuredClone(data); updater(draft); draft.meta.revision++; writes++; data = draft; };
const event = { preventDefault() {} };
const action = (app, name, values = {}) => app._action(event, { dataset: { action: name, ...values } });
const app = new SkyholdBankApp({ holdingId: "village" });
let renders = 0; app.requestRender = () => { renders++; };
const before = JSON.stringify(data);
{
  const saved = data;
  data = structuredClone(saved);
  data.catalog.banks = Array.from({ length: 12 }, (_, i) => ({ ...structuredClone(BANK_PRESETS[0]), id: `test-${i}`, name: `Bank ${i}` }));
  const paged = new SkyholdBankApp({ holdingId: "village" });
  paged.requestRender = () => {};
  const first = await paged._prepareContext({});
  assert.ok(first.comparison.next);
  await action(paged, "bank-review");
  await action(paged, "bank-page", { delta: "1" });
  const second = await paged._prepareContext({});
  assert.ok(second.comparison.rows.some(row => row.selected));
  assert.equal(second.confirmation, null);
  const handlers = {};
  paged.element = { ownerDocument: {}, querySelectorAll: () => [], querySelector: () => null, addEventListener(name, fn) { handlers[name] = fn; } };
  await paged._onRender({}, {});
  handlers.input({ target: { dataset: { bankViewField: "amount" }, type: "number", value: "700", closest() { return this; } } });
  assert.equal(paged._bankViewState.page, 1);
  await action(paged, "bank-review");
  assert.equal(paged._confirmation.operation.bankId, second.comparison.selected.bankId);
  await action(paged, "bank-cancel");
  paged._bankViewState.query = "Bank 0";
  assert.throws(() => paged._review(), /Список предложений изменился/);
  assert.equal(paged._confirmation, null);
  data.holdings[0].special.banking = { deposits: Array.from({ length: 11 }, (_, i) => ({
    id: `deposit-${i}`, kind: "storage", status: "active", principalCopper: 500, annualRateBps: 0
  })) };
  Object.assign(paged._bankViewState, { tab: "contracts", contractKind: "deposits", contractId: "deposit-0", payment: 123 });
  await action(paged, "bank-page", { scope: "contracts", delta: "1" });
  const payment = (await paged._prepareContext({})).contracts.payment;
  assert.equal(payment.operation.depositId, "deposit-10");
  assert.equal(payment.operation.amountCopper, 500, "do not carry a payment across contracts");
  const banking = data.holdings[0].special.banking;
  const settle = async (type, result) => {
    registerMarketOperationExecutor(async () => ({ ok: true, ...result }));
    paged._pendingOperation = { type, operationId: `test-${type}-${result.depositId ?? result.loanId}` };
    await paged._submit(true);
    return (await paged._prepareContext({})).contracts;
  };
  const lastDeposit = banking.deposits.pop();
  assert.equal((await settle("bank-deposit", { depositId: lastDeposit.id })).payment, null, "wait for the new contract instead of offering a different payment");
  banking.deposits.push(lastDeposit);
  assert.equal((await paged._prepareContext({})).contracts.payment.id, lastDeposit.id);
  lastDeposit.principalCopper = 300;
  assert.equal((await settle("bank-withdraw", { depositId: lastDeposit.id })).payment.id, lastDeposit.id);
  await action(paged, "bank-page", { scope: "contracts", delta: "-1" });
  assert.equal((await paged._prepareContext({})).contracts.page, 0);
  banking.deposits[10].status = "closed";
  assert.equal((await settle("bank-withdraw", { depositId: "deposit-10" })).archived.id, "deposit-10");
  banking.loans = Array.from({ length: 11 }, (_, i) => ({ id: `loan-${i}`, status: "active", principalCopper: 500, annualRateBps: 0 }));
  assert.equal((await settle("bank-borrow", { loanId: "loan-10" })).payment.id, "loan-10");
  banking.loans[10].status = "paid";
  assert.equal((await settle("bank-repay", { loanId: "loan-10" })).archived.id, "loan-10");
  await action(paged, "bank-tab", { tab: "admin" });
  await paged._prepareContext({});
  await action(paged, "bank-page", { scope: "editor", delta: "1" });
  assert.equal((await paged._prepareContext({})).editor.bank.id, "test-8");
  Object.assign(paged._bankViewState, { editorPage: 0, editorQuery: "Bank 3" });
  assert.equal((await paged._prepareContext({})).editor.bank.id, "test-3");
  paged._bankViewState.editorQuery = "absent";
  assert.equal((await paged._prepareContext({})).editor.bank, null);
  await action(paged, "bank-add");
  const created = (await paged._prepareContext({})).editor;
  assert.equal(created.bank.id, paged._draftBanks.at(-1).id);
  assert.ok(created.rows.some(row => row.selected));
  assert.equal(writes, 0);
  data = saved;
}
let context = await app._prepareContext({});
assert.equal(JSON.stringify(data), before, "opening the window is read-only");
assert.equal(context.comparison.selected.principal, 1011);
app._bankViewState.page = 999; await app._prepareContext({}); assert.equal(app._bankViewState.page, 0, "a shortened catalog clamps the stored page, preserving navigation");
await action(app, "bank-review"); assert.equal(writes, 0, "review never submits an operation");
assert.equal(app._confirmation.operation.amountCopper, 1011);
data.meta.revision++;
assert.equal((await app._prepareContext({})).confirmationStale, true, "render cannot silently refresh a reviewed contract");
await action(app, "bank-cancel");

app._bankViewState.tab = "admin"; context = await app._prepareContext({});
assert.equal(context.editor.bank.id, "merchant");
assert.equal(context.saveStatus.state, "saved");
const buttons = [{ disabled: true }, { disabled: true }], listeners = {}, status = { textContent: "", dataset: {}, setAttribute() {} };
app.element = { ownerDocument: {}, querySelectorAll: (selector) => selector.includes('data-action="bank-save"') ? buttons : selector === "[data-save-status]" ? [status] : [],
  querySelector: () => status, addEventListener: (name, fn) => { listeners[name] = fn; } };
await app._onRender(context, {});
const field = { dataset: { bankField: "name" }, type: "text", value: "Мой банк", closest: (selector) => selector.includes("data-bank-view-field") ? field : selector === "[data-bank-id]" ? { dataset: { bankId: "merchant" } } : null };
listeners.input({ target: field, type: "input" });
assert.equal(buttons[0].disabled, false, "first edit immediately enables Save without replacing the focused input");
assert.match(status.textContent, /Есть изменения/); assert.equal(status.dataset.saveState, "dirty");
await action(app, "bank-tab", { tab: "borrow" }); await action(app, "bank-tab", { tab: "admin" });
assert.equal((await app._prepareContext({})).editor.bank.name, "Мой банк");
app._draftBanks[0].offers[0].annualRateBps = 25000;
await action(app, "bank-save"); assert.equal(writes, 0); assert.match(app._editorError, /ставку/);
assert.equal((await app._prepareContext({})).saveStatus.state, "error", "a rejected catalog save must not look saved");
assert.equal(app._draftBanks[0].offers[0].annualRateBps, 25000);
await action(app, "bank-discard"); assert.equal((await app._prepareContext({})).editor.bank.name, BANK_PRESETS[0].name);
app._ensureDraft(); app._draftBanks[0].name = "Сохранённый банк";
await action(app, "bank-save"); assert.equal(writes, 1); assert.equal(data.catalog.banks[0].name, "Сохранённый банк");
app._ensureDraft(); app._draftBanks[0].name = "Конкурирующий черновик"; data.catalog.banks[1].name = "Чужое изменение";
await action(app, "bank-save"); assert.equal(writes, 1); assert.ok(app._draftBanks); assert.match(app._editorError, /другом окне/);
await action(app, "bank-discard");

game.user = { id: "player", isGM: false };
app._bankViewState.tab = "admin"; context = await app._prepareContext({});
assert.equal(context.admin, false); assert.equal(context.editor, null); assert.equal(context.canTransact, true);
await action(app, "bank-add"); assert.equal(app._draftBanks, null, "player cannot create a draft");
game.users = []; context = await app._prepareContext({}); assert.equal(context.canTransact, false); assert.match(context.readonlyMessage, /нет активного GM/);
data.holdings[0].gm.playersCanUseStorage = false; context = await app._prepareContext({}); assert.match(context.readonlyMessage, /не разрешил/);
game.user = gm; game.users = [gm]; data.holdings[0].gm.playersCanUseStorage = true;

openBankDeposit({ data, holding: data.holdings[0], bankId: "merchant", offerId: "reserve", amountCopper: 1000, operationId: "storage-contract" });
app._bankViewState.tab = "contracts"; app._bankViewState.contractKind = "deposits"; context = await app._prepareContext({});
assert.equal(app._bankViewState.contractId, "storage-contract", "the first visible contract accepts a custom amount without an extra selection click");
app._bankViewState.payment = 300; context = await app._prepareContext({}); assert.equal(context.contracts.payment.operation.amountCopper, 300);
await action(app, "bank-review");
let rejectPending, seenId;
registerMarketOperationExecutor((operation) => { seenId = operation.operationId; return new Promise((_resolve, reject) => { rejectPending = reject; }); });
const pending = action(app, "bank-confirm"); await Promise.resolve();
assert.equal(app._busy, true); assert.ok(renders > 0); assert.equal((await app._prepareContext({})).busy, true);
await action(app, "bank-review"); assert.equal(app._pendingOperation.operationId, seenId);
rejectPending(Object.assign(new Error("timeout"), { code: "timeout" })); await pending;
assert.equal(app._pendingOperation.operationId, seenId);
await app.close();
const reopened = new SkyholdBankApp({ holdingId: "village" }); reopened.requestRender = () => {};
assert.equal(reopened._pendingOperation.operationId, seenId, "close/reopen preserves the uncertain operation ID");
registerMarketOperationExecutor(async (operation) => { assert.equal(operation.operationId, seenId); return { ok: true, depositId: "storage-contract", replay: true }; });
await reopened._prepareContext({}); await action(reopened, "bank-retry");
assert.equal(reopened._pendingOperation, null);

for (const outcome of ["success-closed", "success-reopened", "rejected-reopened", "timeout-reopened", "newer-request"]) {
  SkyholdBankApp.instances.clear(); SkyholdBankApp.sessions.clear();
  const original = new SkyholdBankApp({ holdingId: "village" }); original.requestRender = () => {};
  SkyholdBankApp.instances.set("village", original);
  await original._prepareContext({}); original._review();
  let finish, fail;
  registerMarketOperationExecutor(() => new Promise((resolve, reject) => { finish = resolve; fail = reject; }));
  const inFlight = action(original, "bank-confirm"); await Promise.resolve();
  const pendingId = original._pendingOperation.operationId;
  await original.close();
  let next;
  if (outcome !== "success-closed") {
    next = new SkyholdBankApp({ holdingId: "village" }); next.requestRender = () => {};
    SkyholdBankApp.instances.set("village", next);
    assert.equal(next._pendingOperation.operationId, pendingId);
  }
  if (outcome === "newer-request") {
    next._pendingOperation = { operationId: "newer-operation" };
    SkyholdBankApp.sessions.get("village").pending = next._pendingOperation;
  }
  if (outcome === "rejected-reopened") fail(Object.assign(new Error("stale"), { code: "conflict" }));
  else if (outcome === "timeout-reopened") fail(Object.assign(new Error("uncertain"), { code: "timeout" }));
  else finish({ ok: true, loanId: "settled-contract" });
  await inFlight;
  if (!next) next = new SkyholdBankApp({ holdingId: "village" });
  const expectedId = outcome === "newer-request" ? "newer-operation" : outcome === "timeout-reopened" ? pendingId : null;
  assert.equal(next._pendingOperation?.operationId ?? null, expectedId, outcome);
  if (outcome.startsWith("success-")) assert.equal(next._bankViewState.resultContractId, "settled-contract");
  if (outcome === "newer-request") assert.notEqual(next._bankViewState.resultContractId, "settled-contract");
  assert.equal(SkyholdBankApp.sessions.get("village").pending?.operationId ?? null, expectedId, "Saved session follows the same settlement");
  assert.equal((await next._prepareContext({})).blocked, Boolean(expectedId));
}
{
  SkyholdBankApp.instances.clear(); SkyholdBankApp.sessions.clear();
  const player = { id: "player", isGM: false, active: true }, emitted = [];
  game.user = player; game.users = { contents: [gm, player], get: (id) => [gm, player].find((row) => row.id === id) };
  game.socket.emit = (_channel, payload) => emitted.push(payload);
  const original = new SkyholdBankApp({ holdingId: "village" }); original.requestRender = () => {};
  SkyholdBankApp.instances.set("village", original);
  await original._prepareContext({}); original._review();
  const inFlight = action(original, "bank-confirm"); await Promise.resolve();
  const operationId = original._pendingOperation.operationId;
  await original.close();
  const next = new SkyholdBankApp({ holdingId: "village" }); next.requestRender = () => {};
  SkyholdBankApp.instances.set("village", next); await next._prepareContext({});
  await action(next, "bank-retry");
  const retainedId = next._pendingOperation?.operationId;
  const sessionId = SkyholdBankApp.sessions.get("village").pending?.operationId;
  const waiting = (await next._prepareContext({})).busy;
  // Complete the actual player socket wait before checking the captured retry state.
  await handleSkyholdSocketPayload({ type: "playerMarketOperationResponse", requestId: operationId, operationId,
    userId: player.id, gmId: gm.id, ok: true, result: { ok: true, loanId: "player-contract" } }, gm.id);
  await inFlight;
  assert.equal(retainedId, operationId, "retry during an existing player request must retain the original operation ID");
  assert.equal(sessionId, operationId, "the saved session retains the request until its actual response");
  assert.equal(waiting, true, "a reopened window shows the request that is still in flight");
  assert.equal(emitted.length, 1, "reopening and retrying cannot emit a second monetary request");
  assert.equal(next._pendingOperation, null); assert.equal(next._busy, false, "the actual reply releases the reopened window");
  game.user = gm; game.users = [gm]; game.socket.emit = () => {};
}
SkyholdBankApp.instances.clear(); SkyholdBankApp.sessions.clear();
// A selected contract may disappear after another client completes it.
{
  const holding = data.holdings[0];
  holding.special.banking.deposits.push({ id: "second-storage", bankName: "Второй банк", offerName: "Хранение", kind: "storage", status: "active", principalCopper: 500, annualRateBps: 0 });
  holding.special.banking.deposits.find((row) => row.id === "storage-contract").status = "closed";
  const changed = new SkyholdBankApp({ holdingId: "village" }); changed.requestRender = () => {};
  Object.assign(changed._bankViewState, { tab: "contracts", contractKind: "deposits", contractId: "storage-contract", payment: 200 });
  const visible = await changed._prepareContext({});
  assert.equal(visible.contracts.payment.amount, 500);
  changed._review();
  assert.equal(changed._confirmation.operation.depositId, "second-storage");
  assert.equal(changed._confirmation.operation.amountCopper, 500, "confirmation must match the visible amount, not a draft from the closed contract");
}
for (const outcome of ["saved-closed", "saved-reopened", "failed-reopened", "newer-edit"]) {
  SkyholdBankApp.instances.clear(); SkyholdBankApp.sessions.clear();
  const original = new SkyholdBankApp({ holdingId: "village" }); original.requestRender = () => {}; original._bankViewState.tab = "admin";
  SkyholdBankApp.instances.set("village", original);
  await original._prepareContext({}); original._ensureDraft(); original._draftBanks[0].name = `Каталог ${outcome}`;
  let complete;
  SkyholdData.transaction = (updater) => new Promise((resolve, reject) => {
    complete = () => {
      if (outcome === "failed-reopened") { reject(new Error("catalog write failed")); return; }
      const draft = structuredClone(data); updater(draft); draft.meta.revision++; data = draft; resolve();
    };
  });
  const saving = action(original, "bank-save"); await Promise.resolve(); await original.close();
  let next;
  if (outcome !== "saved-closed") {
    next = new SkyholdBankApp({ holdingId: "village" }); next.requestRender = () => {}; SkyholdBankApp.instances.set("village", next);
    assert.equal(next._busy, true, "reopened editor waits for the existing catalog write");
    assert.equal((await next._prepareContext({})).saveStatus.state, "saving");
    if (outcome === "newer-edit") next._draftBanks[0].name = "Более новая правка";
  }
  complete(); await saving;
  next ??= new SkyholdBankApp({ holdingId: "village" }); next.requestRender = () => {};
  const result = await next._prepareContext({});
  assert.equal(result.busy, false, outcome);
  assert.equal(result.dirty, ["failed-reopened", "newer-edit"].includes(outcome), outcome);
  if (outcome === "failed-reopened") assert.match(next._editorError, /catalog write failed/);
  if (outcome === "newer-edit") {
    SkyholdData.transaction = async (updater) => { const draft = structuredClone(data); updater(draft); data = draft; };
    await action(next, "bank-save");
    assert.equal(data.catalog.banks[0].name, "Более новая правка", "a newer draft survives and uses the committed base token");
  }
}
SkyholdBankApp.instances.clear(); SkyholdBankApp.sessions.clear();
{
  const unrelated = new SkyholdBankApp({ holdingId: "village" }); unrelated.requestRender = () => {}; unrelated._bankViewState.tab = "admin";
  await unrelated._prepareContext({}); unrelated._ensureDraft(); unrelated._draftBanks[0].name = "Неотправленная правка";
  unrelated._pendingOperation = { type: "bank-deposit", operationId: "uncertain-money" };
  SkyholdData.transaction = async () => { throw Object.assign(new Error("GM catalog conflict"), { code: "conflict" }); };
  await action(unrelated, "bank-save");
  assert.equal(unrelated._pendingOperation?.operationId, "uncertain-money", "an unrelated catalog failure must not forget an uncertain money operation");
}
{
  const pointerApp = new SkyholdBankApp({ holdingId: "village" }), handlers = {};
  let renderCalls = 0;
  pointerApp.render = () => { renderCalls++; return pointerApp; };
  pointerApp.element = { ownerDocument: {}, querySelectorAll: () => [], addEventListener: (name, fn) => { handlers[name] = fn; } };
  await pointerApp._onRender({}, {});
  const target = { disabled: false, closest() { return this; } };
  const field = { dataset: { bankViewField: "amount" }, type: "number", value: "777", closest() { return this; } };
  handlers.pointerdown({ button: 0, target });
  handlers.change({ target: field, type: "change" });
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(renderCalls, 0, "blur/change must not replace the held action button");
  assert.equal(pointerApp._bankViewState.amount, 777, "the current amount is available to the subsequent click");
  handlers.pointerup();
  await new Promise((resolve) => setTimeout(resolve, 10));
  assert.equal(renderCalls, 1, "release flushes the queued render after the click dispatch");
  handlers.pointerdown({ button: 0, target }); pointerApp.requestRender({ focus: false }); handlers.pointercancel();
  await new Promise((resolve) => setTimeout(resolve, 10)); assert.equal(renderCalls, 2, "cancelled gestures also release queued renders");
  await pointerApp.close();
}
// PR #68: confirmationStale must not flash while the confirmed bank operation is in flight.
{
  const inFlightApp = new SkyholdBankApp({ holdingId: "village" });
  inFlightApp.requestRender = () => {};
  await inFlightApp._prepareContext({});
  inFlightApp._review();
  const opId = inFlightApp._confirmation.operation.operationId;
  data.meta.revision++;
  const staleBeforeSubmit = await inFlightApp._prepareContext({});
  assert.equal(staleBeforeSubmit.confirmationStale, true, "a revision bump before submission still marks the confirmation stale");
  SkyholdBankApp.inFlight.add(opId);
  inFlightApp._busy = true;
  const duringFlight = await inFlightApp._prepareContext({});
  assert.equal(duringFlight.confirmationStale, false, "an in-flight confirmation must not flash a false stale-quote warning");
  SkyholdBankApp.inFlight.delete(opId);
  inFlightApp._busy = false;
  await inFlightApp.close();
}
// Audit Step 3 (B1): GM-only bank visibility must mask contract rows, payment, archive and even already-open confirmations for players.
{
  const priorUser = game.user;
  const priorUsers = game.users;
  const priorData = data;
  try {
    const secretBank = { ...structuredClone(BANK_PRESETS[0]), id: "shadow-bank", name: "Тайная Ложа", visibility: "gm",
      offers: [{ ...structuredClone(BANK_PRESETS[0].offers[0]), id: "shadow-loan", name: "Тайный вексель" }],
      depositOffers: [{ ...structuredClone(BANK_PRESETS[0].depositOffers[1]), id: "shadow-dep", name: "Тайный вклад" }] };
    const publicBank = { ...structuredClone(BANK_PRESETS[1]), id: "open-bank", name: "Открытый банк", visibility: "public", active: false };
    data = {
      meta: { revision: 10 },
      catalog: { banks: [secretBank, publicBank] },
      holdings: [{
        id: "village", name: "Поселение", visibility: "public", gm: { playersCanUseStorage: true }, storage: { moneyCopper: 10000 },
        special: {
          banking: {
            relationships: {},
            loans: [
              { id: "loan-secret-active", bankId: "shadow-bank", bankName: "Тайная Ложа", offerId: "shadow-loan", offerName: "Тайный вексель", status: "active", originalPrincipalCopper: 1000, principalCopper: 1000, annualRateBps: 1000, termDays: 60, interestCopper: 0, interestRemainder: 0, elapsedQd: 0, paidCopper: 0 },
              { id: "loan-secret-paid", bankId: "shadow-bank", bankName: "Тайная Ложа", offerId: "shadow-loan", offerName: "Тайный вексель", status: "paid", originalPrincipalCopper: 500, principalCopper: 0, annualRateBps: 1000, termDays: 60, interestCopper: 0, interestRemainder: 0, elapsedQd: 40, paidCopper: 500 },
              { id: "loan-public-active", bankId: "open-bank", bankName: "Открытый банк", offerId: "estate", offerName: "Хозяйственный заём", status: "active", originalPrincipalCopper: 800, principalCopper: 800, annualRateBps: 700, termDays: 240, interestCopper: 0, interestRemainder: 0, elapsedQd: 0, paidCopper: 0 }
            ],
            deposits: [
              { id: "dep-secret-active", bankId: "shadow-bank", bankName: "Тайная Ложа", offerId: "shadow-dep", offerName: "Тайный вклад", kind: "term", status: "active", originalPrincipalCopper: 1000, principalCopper: 1000, annualRateBps: 300, termDays: 60, interestCopper: 0, interestRemainder: 0, elapsedQd: 0, withdrawnCopper: 0 },
              { id: "dep-secret-closed", bankId: "shadow-bank", bankName: "Тайная Ложа", offerId: "shadow-dep", offerName: "Тайный вклад", kind: "term", status: "closed", originalPrincipalCopper: 1000, principalCopper: 0, annualRateBps: 300, termDays: 60, interestCopper: 0, interestRemainder: 0, elapsedQd: 240, withdrawnCopper: 1007 }
            ]
          }
        }
      }]
    };
    const snapshotBefore = JSON.stringify(data.holdings[0].special.banking);
    const player = { id: "player", isGM: false, active: true };
    game.user = player;
    game.users = [gm, player];

    const playerApp = new SkyholdBankApp({ holdingId: "village" });
    playerApp.requestRender = () => {};
    Object.assign(playerApp._bankViewState, { tab: "contracts", contractKind: "loans", history: false, contractId: "loan-secret-active" });
    const activeLoansCtx = await playerApp._prepareContext({});
    assert.equal(activeLoansCtx.contracts.rows[0].bankName, "Скрытый банк");
    assert.equal(activeLoansCtx.contracts.rows[0].offerName, "Скрытый заём");
    assert.equal(activeLoansCtx.contracts.rows[1].bankName, "Открытый банк", "inactive public bank remains visible to player");
    assert.equal(activeLoansCtx.contracts.payment.bankName, "Скрытый банк");
    assert.equal(activeLoansCtx.contracts.payment.offerName, "Скрытый заём");
    assert.equal(activeLoansCtx.contracts.payment.canReview, true);
    playerApp._review();
    const reviewCtx = await playerApp._prepareContext({});
    assert.equal(reviewCtx.confirmation.bankName, "Скрытый банк");
    assert.equal(reviewCtx.confirmation.name, "Скрытый заём");
    assert.ok(!JSON.stringify(reviewCtx).includes("Тайная Ложа"));
    assert.ok(!JSON.stringify(reviewCtx).includes("Тайный вексель"));
    await action(playerApp, "bank-cancel");

    // Archived loan & deposit for player must never disclose secret bank/offer names.
    Object.assign(playerApp._bankViewState, { contractKind: "loans", history: true, contractId: "loan-secret-paid" });
    const archivedLoanCtx = await playerApp._prepareContext({});
    assert.equal(archivedLoanCtx.contracts.archived.bankName, "Скрытый банк");
    assert.equal(archivedLoanCtx.contracts.archived.offerName, "Скрытый заём");
    assert.ok(!JSON.stringify(archivedLoanCtx).includes("Тайная Ложа"));

    Object.assign(playerApp._bankViewState, { contractKind: "deposits", history: true, contractId: "dep-secret-closed" });
    const archivedDepCtx = await playerApp._prepareContext({});
    assert.equal(archivedDepCtx.contracts.archived.bankName, "Скрытый банк");
    assert.equal(archivedDepCtx.contracts.archived.offerName, "Скрытый вклад");
    assert.ok(!JSON.stringify(archivedDepCtx).includes("Тайная Ложа"));
    assert.ok(!JSON.stringify(archivedDepCtx).includes("Тайный вклад"));

    // Live visibility flip while confirmation is already open must immediately mask stale confirmation labels.
    publicBank.active = true;
    Object.assign(playerApp._bankViewState, { tab: "borrow", amount: 1000, days: 60 });
    await playerApp._prepareContext({});
    playerApp._review();
    assert.equal((await playerApp._prepareContext({})).confirmation.bankName, "Открытый банк");
    publicBank.visibility = "gm";
    data.meta.revision++;
    const flippedBorrowCtx = await playerApp._prepareContext({});
    assert.equal(flippedBorrowCtx.confirmationStale, true);
    assert.equal(flippedBorrowCtx.canConfirm, false);
    assert.equal(flippedBorrowCtx.confirmation.bankName, "Скрытый банк");
    assert.equal(flippedBorrowCtx.confirmation.name, "Скрытый заём");
    assert.equal(flippedBorrowCtx.confirmation.message, "", "hidden new-offer terms must not linger on a stale confirmation");
    assert.ok(!JSON.stringify(flippedBorrowCtx).includes("Открытый банк"));
    await action(playerApp, "bank-cancel");

    // Same live flip while player holds open repayment confirmation on an existing loan.
    publicBank.visibility = "public";
    Object.assign(playerApp._bankViewState, { tab: "contracts", contractKind: "loans", history: false, contractId: "loan-public-active" });
    await playerApp._prepareContext({});
    playerApp._review();
    assert.equal((await playerApp._prepareContext({})).confirmation.bankName, "Открытый банк");
    publicBank.visibility = "gm";
    data.meta.revision++;
    const flippedRepayCtx = await playerApp._prepareContext({});
    assert.equal(flippedRepayCtx.confirmationStale, true);
    assert.equal(flippedRepayCtx.confirmation.bankName, "Скрытый банк");
    assert.equal(flippedRepayCtx.confirmation.name, "Скрытый заём");
    assert.ok(!JSON.stringify(flippedRepayCtx).includes("Открытый банк"));

    // GM still sees real saved names for all secret & archived contracts.
    game.user = gm;
    const gmApp = new SkyholdBankApp({ holdingId: "village" });
    gmApp.requestRender = () => {};
    Object.assign(gmApp._bankViewState, { tab: "contracts", contractKind: "loans", history: false, contractId: "loan-secret-active" });
    const gmActiveCtx = await gmApp._prepareContext({});
    assert.equal(gmActiveCtx.contracts.rows[0].bankName, "Тайная Ложа");
    assert.equal(gmActiveCtx.contracts.payment.offerName, "Тайный вексель");
    assert.equal(JSON.stringify(data.holdings[0].special.banking), snapshotBefore, "masking never mutates saved world data");
    await playerApp.close();
    await gmApp.close();
  } finally {
    game.user = priorUser;
    game.users = priorUsers;
    data = priorData;
  }
}
console.log("Bank window checks passed: review/staleness, editor validation/conflicts/drafts, GM/player/offline, first-contract payment, busy feedback and close/reopen retry.");
