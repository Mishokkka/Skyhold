import assert from "node:assert/strict";
import { pathToFileURL } from "node:url";
import { BANK_PRESETS, bankCatalog, validateBankCatalog } from "../data/banks.js";
import { bankTermsToken, quoteBankLoan, issueBankLoan, prepareBankingModel, loanPrincipalForNet } from "../engines/economy/banking.js";
import { quoteBankDeposit, openBankDeposit, advanceBankDeposits, quoteBankWithdrawal, withdrawBankDeposit } from "../engines/economy/bank-deposits.js";
import { createBankOperationExecutor } from "../apps/bank-operation-executor.js";
import { mergeHoldingDefaults } from "../data/normalizers.js";
import { prepareBankComparison, prepareBankContracts, bankEditorContext } from "../apps/domains/finance/bank-context.js";
import { createEconomyHarness, makeHolding } from "./economy-characterization-check.mjs";
import { formatCopperCurrencyCompact as money } from "../core/currency.js";
import { checkBankWorkflowIntegration } from "./bank-workflow-integration-check.mjs";

const fixture = () => ({ meta: { revision: 1 }, catalog: { banks: [structuredClone(BANK_PRESETS[0])] }, holdings: [mergeHoldingDefaults({ id: "village", visibility: "public", gm: { playersCanUseStorage: true }, storage: { moneyCopper: 10000 } })] });
const open = (data, offerId = "term", amountCopper = 1000) => openBankDeposit({ data, holding: data.holdings[0], bankId: "merchant", offerId, amountCopper, operationId: `deposit-${offerId}` });
export async function checkBankDeposits() {
  {
    const data = fixture(), holding = data.holdings[0];
    holding.storage.moneyCopper = 1000000000;
    const request = { data, holding, bankId: "merchant", offerId: "working-capital", amountCopper: 1000 };
    assert.equal(quoteBankLoan(request).ok, false, "Quote rejects treasury overflow before confirmation");
    const comparison = prepareBankComparison({ data, holding, model: prepareBankingModel(data, holding),
      state: { tab: "borrow", amount: 1000, days: 60 }, canTransact: true });
    assert.equal(comparison.selected.canReview, false);
    assert.match(comparison.selected.message, /размер казны/);
    holding.storage.moneyCopper = 999999010;
    assert.equal(quoteBankLoan(request).ok, true, "Net proceeds, after the fee, may exactly fill the treasury");
    issueBankLoan({ ...request, operationId: "exact-treasury-limit" });
    assert.equal(holding.storage.moneyCopper, 1000000000);
  }
  for (const rate of [0, 1, 299, 10000]) for (const days of [1, 60, 2400]) for (const amount of [1, 999, 1000000]) {
    const data = fixture(), holding = data.holdings[0];
    holding.storage.moneyCopper = amount;
    Object.assign(data.catalog.banks[0].depositOffers[1], { annualRateBps: rate, termDays: days });
    open(data, "term", amount);
    const split = structuredClone(holding), elapsed = days * 4 + 13;
    advanceBankDeposits(holding, elapsed);
    for (let left = elapsed; left > 0;) { const step = Math.min(left, left % 17 + 1); advanceBankDeposits(split, step); left -= step; }
    assert.deepEqual(split, holding, "Arbitrary period partitions conserve interest and the maturity boundary");
    const expected = Number(BigInt(amount) * BigInt(rate) * BigInt(days) / 2400000n);
    assert.equal(withdrawBankDeposit({ holding, depositId: "deposit-term", amountCopper: amount }).interestCopper, expected);
    assert.equal(holding.storage.moneyCopper, amount + expected, "Whole-term payout matches an independent day-based formula");
  }
  {
    const data = fixture(), holding = data.holdings[0];
    assert.equal(quoteBankLoan({ data, holding, bankId: "merchant", offerId: "working-capital", amountCopper: 1 }).ok, false);
    const noLoan = JSON.stringify(holding);
    assert.throws(() => issueBankLoan({ data, holding, bankId: "merchant", offerId: "working-capital", amountCopper: 1, operationId: "zero-proceeds" }));
    assert.equal(JSON.stringify(holding), noLoan, "zero-proceeds rejection cannot even create empty banking state");
    for (const net of [1, 99, 100, 1000, 9999]) for (const fee of [0, 1, 100, 333, 5000]) {
      const principal = loanPrincipalForNet(net, fee);
      assert.equal(principal - Math.ceil(principal * fee / 10000), net, "net amount includes rounded commission exactly");
    }
    const original = JSON.stringify(data);
    assert.equal(quoteBankDeposit({ data, holding, bankId: "merchant", offerId: "term", amountCopper: 10001 }).ok, false);
    assert.throws(() => open(data, "term", 0)); assert.equal(JSON.stringify(data), original);
    open(data); assert.equal(holding.storage.moneyCopper, 9000);
    const split = structuredClone(holding);
    advanceBankDeposits(holding, 280);
    for (let i = 0; i < 70; i++) advanceBankDeposits(split, 4);
    assert.deepEqual(split.special.banking, holding.special.banking, "split accrual is exact and stops at maturity");
    const deposit = holding.special.banking.deposits[0];
    assert.equal(deposit.interestCopper, 7); assert.equal(deposit.status, "matured"); assert.equal(deposit.elapsedQd, 240);
    assert.equal(holding.storage.moneyCopper, 9000, "interest stays on the contract until withdrawal");
    assert.deepEqual(mergeHoldingDefaults(holding).special.banking, holding.special.banking, "optional deposit fields survive reload");
    data.catalog.banks = []; // Closed or removed creditors must still return existing deposits.
    const result = withdrawBankDeposit({ holding, depositId: deposit.id, amountCopper: 1000, closedAt: "closed" });
    assert.equal(result.receivedCopper, 1007); assert.equal(holding.storage.moneyCopper, 10007); assert.equal(deposit.status, "closed");
    assert.throws(() => withdrawBankDeposit({ holding, depositId: deposit.id, amountCopper: 1000 }));
  }
  {
    const data = fixture(), holding = data.holdings[0]; open(data, "reserve");
    advanceBankDeposits(holding, 10000);
    const deposit = holding.special.banking.deposits[0]; assert.equal(deposit.interestCopper, 0);
    withdrawBankDeposit({ holding, depositId: deposit.id, amountCopper: 100 });
    assert.equal(deposit.principalCopper, 900); assert.equal(deposit.status, "active");
    const original = JSON.stringify(holding);
    assert.throws(() => withdrawBankDeposit({ holding, depositId: deposit.id, amountCopper: 901 }));
    assert.equal(JSON.stringify(holding), original);
    holding.storage.moneyCopper = 1000000000;
    assert.equal(quoteBankWithdrawal({ holding, depositId: deposit.id, amountCopper: 900 }).ok, false);
  }
  {
    const data = fixture(), holding = data.holdings[0]; holding.storage.moneyCopper = 100000000;
    Object.assign(data.catalog.banks[0].depositOffers[1], { annualRateBps: 10000, termDays: 2400 });
    assert.equal(quoteBankDeposit({ data, holding, bankId: "merchant", offerId: "term", amountCopper: 100000000 }).ok, false, "a whole-only withdrawal must fit even an empty treasury at maturity");
  }
  {
    const data = fixture(), holding = data.holdings[0]; open(data); advanceBankDeposits(holding, 239);
    const id = holding.special.banking.deposits[0].id;
    assert.equal(quoteBankWithdrawal({ holding, depositId: id, amountCopper: 500 }).ok, false);
    assert.equal(withdrawBankDeposit({ holding, depositId: id, amountCopper: 1000 }).receivedCopper, 1000, "early closure loses interest, never principal");
    assert.equal(holding.storage.moneyCopper, 10000);
  }
  {
    const data = fixture(), holding = data.holdings[0];
    open(data); data.catalog.banks[0].depositOffers[1].annualRateBps = 9000;
    assert.equal(holding.special.banking.deposits[0].annualRateBps, 300, "rate is fixed in the deposit contract");
    assert.equal(prepareBankingModel(data, holding).deposited.get("merchant"), 1000);
    data.catalog.banks[0].depositOffers[1].limitCopper = 1000;
    assert.equal(quoteBankDeposit({ data, holding, bankId: "merchant", offerId: "term", amountCopper: 1 }).ok, false);
    const other = structuredClone(holding); other.special.banking = {};
    assert.equal(quoteBankDeposit({ data, holding: other, bankId: "merchant", offerId: "term", amountCopper: 1000 }).ok, true, "limits belong to each holding");
    const old = fixture(); delete old.catalog.banks[0].depositOffers;
    assert.deepEqual(bankCatalog(old)[0].depositOffers, [], "opening old data does not invent new catalog products");
    const invalid = structuredClone(BANK_PRESETS); invalid[0].offers[0].annualRateBps = 25000;
    assert.ok(validateBankCatalog(invalid)); assert.equal(invalid[0].offers[0].annualRateBps, 25000, "editor rejects instead of clamping");
  }
  {
    let data = fixture(); const skipKey = Symbol(); let failWrite = false;
    const executor = createBankOperationExecutor({ getUser: (id) => ({ id, isGM: id === "gm" }), skipTransaction: (result) => ({ [skipKey]: true, result }),
      updateHolding: async (id, updater) => { const draft = structuredClone(data), result = updater(draft.holdings.find((row) => row.id === id), draft);
        if (result?.[skipKey]) return result.result;
        if (failWrite) throw new Error("write failed"); draft.meta.revision++; data = draft; return result; } });
    const op = (type, id, extra = {}) => ({ type, operationId: id, holdingId: "village", bankId: "merchant", offerId: "term", amountCopper: 1000,
      expectedRevision: data.meta.revision, sourceToken: bankTermsToken(data, data.holdings[0]), ...extra });
    const request = op("bank-deposit", "player-deposit");
    assert.equal((await executor(request, { userId: "player", remote: true })).placedCopper, 1000);
    assert.equal((await executor(request, { userId: "player", remote: true })).replay, true);
    assert.equal(data.holdings[0].storage.moneyCopper, 9000);
    await assert.rejects(executor({ ...request, operationId: "stale-deposit" }, { userId: "player", remote: true }), { code: "conflict" });
    await assert.rejects(executor(request, { userId: "gm", remote: true }), { code: "forbidden" });
    const withdraw = op("bank-withdraw", "player-withdraw", { depositId: "player-deposit" });
    assert.equal((await executor(withdraw, { userId: "player", remote: true })).receivedCopper, 1000);
    assert.equal((await executor(withdraw, { userId: "player", remote: true })).replay, true);
    assert.equal(data.holdings[0].storage.moneyCopper, 10000);
    failWrite = true; const before = JSON.stringify(data);
    await assert.rejects(executor(op("bank-deposit", "failed-write"), { userId: "gm" }), /write failed/); assert.equal(JSON.stringify(data), before);
    failWrite = false; data.holdings[0].gm.playersCanUseStorage = false;
    await assert.rejects(executor(op("bank-deposit", "not-allowed"), { userId: "player", remote: true }), { code: "forbidden" });
  }
  {
    const holding = makeHolding(); holding.storage.moneyCopper = 2000;
    const data = fixture(); data.holdings = [holding];
    openBankDeposit({ data, holding, bankId: "merchant", offerId: "term", amountCopper: 1000, operationId: "economy-deposit" });
    const before = structuredClone(holding), preview = structuredClone(holding), economy = createEconomyHarness();
    const previewWorld = { ...data, catalog: { ...data.catalog, resources: [] }, holdings: [preview] };
    let lastReport = null;
    for (let step = 0; step < 6; step += 1) {
      const result = await economy._runTendayCycleV74(previewWorld, preview, { operationId: `economy-deposit-preview-${step + 1}` });
      assert.equal(result.ok, true);
      lastReport = result.report;
    }
    assert.deepEqual(holding, before, "offline preview works on a draft");
    assert.equal(preview.special.banking.deposits[0].status, "matured");
    assert.ok(lastReport.treasury.lines.some((line) => line.includes("по вкладу")));
    assert.equal(preview.storage.moneyCopper, 1000, "economy never spends placed money or silently returns it");
  }
  {
    const data = fixture(), holding = data.holdings[0];
    holding.special.banking = { relationships: { merchant: -30 } };
    const model = prepareBankingModel(data, holding);
    const comparison = prepareBankComparison({ data, holding, model, state: { tab: "borrow", amount: 1000, days: 60 }, canTransact: true });
    assert.equal(comparison.selected.canReview, false);
    assert.equal(comparison.selected.feeText, money(11), "unavailable offers retain their real commission in the passport");
  }
  {
    const data = fixture(), holding = data.holdings[0];
    data.catalog.banks = Array.from({ length: 100 }, (_, i) => ({ ...structuredClone(BANK_PRESETS[0]), id: `bank-${i}`, offers: Array.from({ length: 20 }, (_, j) => ({ ...BANK_PRESETS[0].offers[0], id: `offer-${j}` })) }));
    const model = prepareBankingModel(data, holding), state = { tab: "borrow", amount: 1000, days: 60 };
    const comparison = prepareBankComparison({ data, holding, model, state, canTransact: true });
    assert.equal(comparison.total, 2000); assert.equal(comparison.rows.length, 10); assert.equal(comparison.selected.principal, 1011);
    assert.equal(bankEditorContext(model.banks, {}).bank.groups[0].rows.length, 20, "only the selected bank exposes editor fields");
    const withLoan = fixture(); issueBankLoan({ data: withLoan, holding: withLoan.holdings[0], bankId: "merchant", offerId: "working-capital", amountCopper: 1000, operationId: "existing-loan" });
    assert.equal(withLoan.holdings[0].special.banking.loans.length, 1);
  }
  {
    // GM-only banks stay hidden from players in comparisons and new bookings, while existing contracts remain serviceable.
    let data = fixture();
    data.catalog.banks[0].visibility = "gm";
    const holding = data.holdings[0];
    holding.storage.moneyCopper = 5000;
    const playerModel = prepareBankingModel(data, holding, { isGM: false });
    const gmModel = prepareBankingModel(data, holding, { isGM: true });
    assert.equal(playerModel.banks.length, 0, "players must not see GM-only banks in banking model");
    assert.equal(gmModel.banks.length, 1, "GM must still see GM-only banks");
    assert.equal(prepareBankComparison({ data, holding, model: playerModel, state: { tab: "borrow", amount: 1000, days: 60 }, canTransact: true, isGM: false }).rows.length, 0);
    assert.equal(prepareBankComparison({ data, holding, model: playerModel, state: { tab: "deposit", amount: 1000, days: 60 }, canTransact: true, isGM: false }).rows.length, 0);
    assert.equal(prepareBankComparison({ data, holding, model: gmModel, state: { tab: "borrow", amount: 1000, days: 60 }, canTransact: true, isGM: true }).rows.length, 1);
    const skipKey = Symbol();
    const executor = createBankOperationExecutor({
      getUser: (id) => ({ id, isGM: id === "gm" }),
      skipTransaction: (result) => ({ [skipKey]: true, result }),
      updateHolding: async (id, updater) => {
        const draft = structuredClone(data);
        const result = updater(draft.holdings.find((row) => row.id === id), draft);
        if (result?.[skipKey]) return result.result;
        draft.meta.revision += 1;
        data = draft;
        return result;
      }
    });
    const req = (type, operationId, extra = {}, isGM = false) => ({
      type, operationId, holdingId: "village", bankId: "merchant", offerId: type === "bank-deposit" ? "term" : "working-capital",
      amountCopper: 1000, expectedRevision: data.meta.revision,
      sourceToken: bankTermsToken(data, data.holdings[0], { isGM }), ...extra
    });
    await assert.rejects(executor(req("bank-borrow", "player-gm-loan", {}, false), { userId: "player", remote: true }), { code: "invalid" });
    await assert.rejects(executor(req("bank-deposit", "player-gm-dep", {}, false), { userId: "player", remote: true }), { code: "invalid" });
    assert.equal((await executor(req("bank-borrow", "gm-secret-loan", {}, true), { userId: "gm" })).principalCopper, 1000);
    assert.equal((await executor(req("bank-deposit", "gm-secret-dep", {}, true), { userId: "gm" })).placedCopper, 1000);
    // Existing contracts at a GM-only bank must still be serviceable by an authorized player,
    // while hiding the bank and product names in both active and archived contract projections.
    const activeLoanPlayer = prepareBankContracts({ holding: data.holdings[0], data, model: playerModel, state: { contractKind: "loans", history: false }, canTransact: true, blocked: false, isGM: false });
    assert.equal(activeLoanPlayer.rows[0].bankName, "Скрытый банк");
    assert.equal(activeLoanPlayer.rows[0].offerName, "Скрытый заём");
    assert.equal(activeLoanPlayer.payment.bankName, "Скрытый банк");
    assert.equal(activeLoanPlayer.payment.offerName, "Скрытый заём");
    assert.equal(activeLoanPlayer.payment.canReview, true, "masked hidden-bank loan remains repayable by authorized player");
    const activeLoanGm = prepareBankContracts({ holding: data.holdings[0], data, model: gmModel, state: { contractKind: "loans", history: false }, canTransact: true, blocked: false, isGM: true });
    assert.equal(activeLoanGm.rows[0].bankName, BANK_PRESETS[0].name);
    assert.equal(activeLoanGm.payment.offerName, BANK_PRESETS[0].offers[0].name);
    const activeDepositPlayer = prepareBankContracts({ holding: data.holdings[0], data, model: playerModel, state: { contractKind: "deposits", history: false }, canTransact: true, blocked: false, isGM: false });
    assert.equal(activeDepositPlayer.rows[0].bankName, "Скрытый банк");
    assert.equal(activeDepositPlayer.rows[0].offerName, "Скрытый вклад");
    assert.equal(activeDepositPlayer.payment.canReview, true, "masked hidden-bank deposit remains withdrawable by authorized player");
    assert.equal((await executor(req("bank-repay", "player-repay-gm", { loanId: "gm-secret-loan", amountCopper: 1000 }, false), { userId: "player", remote: true })).paidCopper, 1000);
    assert.equal((await executor(req("bank-withdraw", "player-withdraw-gm", { depositId: "gm-secret-dep", amountCopper: 1000 }, false), { userId: "player", remote: true })).receivedCopper, 1000);
    // Archived loans/deposits from a GM-only bank must stay masked for players and unmasked for GM.
    const archivedLoanPlayer = prepareBankContracts({ holding: data.holdings[0], data, model: playerModel, state: { contractKind: "loans", history: true }, canTransact: false, blocked: false, isGM: false });
    assert.equal(archivedLoanPlayer.rows[0].bankName, "Скрытый банк");
    assert.equal(archivedLoanPlayer.archived.bankName, "Скрытый банк");
    assert.equal(archivedLoanPlayer.archived.offerName, "Скрытый заём");
    assert.ok(!JSON.stringify(archivedLoanPlayer).includes(BANK_PRESETS[0].name));
    assert.ok(!JSON.stringify(archivedLoanPlayer).includes(BANK_PRESETS[0].offers[0].name));
    const archivedDepositPlayer = prepareBankContracts({ holding: data.holdings[0], data, model: playerModel, state: { contractKind: "deposits", history: true }, canTransact: false, blocked: false, isGM: false });
    assert.equal(archivedDepositPlayer.rows[0].bankName, "Скрытый банк");
    assert.equal(archivedDepositPlayer.archived.offerName, "Скрытый вклад");
    assert.ok(!JSON.stringify(archivedDepositPlayer).includes(BANK_PRESETS[0].name));
    assert.equal(prepareBankContracts({ holding: data.holdings[0], data, model: gmModel, state: { contractKind: "loans", history: true }, canTransact: false, blocked: false, isGM: true }).archived.bankName, BANK_PRESETS[0].name);
    // Fail-closed default: calling prepareBankContracts without isGM/data/model never discloses saved names.
    const defaultHidden = prepareBankContracts({
      holding: { special: { banking: { loans: [{ id: "a", bankId: "secret-bank", bankName: "SECRET", offerName: "PRIVATE", status: "paid", paidCopper: 100, originalPrincipalCopper: 100, annualRateBps: 500, termDays: 60 }] } } },
      state: { contractKind: "loans", history: true }, canTransact: false
    });
    assert.equal(defaultHidden.rows[0].bankName, "Скрытый банк");
    assert.equal(defaultHidden.archived.offerName, "Скрытый заём");
    assert.ok(!JSON.stringify(defaultHidden).includes("SECRET"));
    assert.ok(!JSON.stringify(defaultHidden).includes("PRIVATE"));
    // Deleting a bank from the catalog must not leak its saved name to players, while GM retains history.
    data.catalog.banks = [];
    const deletedPlayerModel = prepareBankingModel(data, data.holdings[0], { isGM: false });
    const deletedArchivedPlayer = prepareBankContracts({ holding: data.holdings[0], data, model: deletedPlayerModel, state: { contractKind: "loans", history: true }, canTransact: false, blocked: false, isGM: false });
    assert.equal(deletedArchivedPlayer.archived.bankName, "Скрытый банк");
    assert.equal(prepareBankContracts({ holding: data.holdings[0], data, state: { contractKind: "loans", history: true }, canTransact: false, blocked: false, isGM: true }).archived.bankName, BANK_PRESETS[0].name);
  }
  await checkBankWorkflowIntegration();
  console.log("Bank deposit checks passed: storage, maturity, early closure, frozen terms, limits, rounding, authority/replay, failed writes, economy and large catalogs.");
}
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) await checkBankDeposits();
