import { formatShipMoney } from "../../core/ship-gold.js";

export function foreignPortRunway(ship, summary) {
  const daily = Number(ship.portBilling?.dailyCopper ?? 0);
  if (!summary?.calculationValid || !(daily > 0)) return "";
  const days = Math.floor((summary.walletCopper - summary.portDebtCopper) / daily);
  const runway = days > 0 ? `после оплаты долга хватит на ${days} дн.` : "на борту не хватает даже на день стоянки после оплаты долга";
  return `Стоянка: ${formatShipMoney(daily)} в день · ${formatShipMoney(daily * 10)} за десятник · ${runway}.`;
}
