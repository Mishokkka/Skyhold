// Extracted SkyholdApp domain methods. These functions are mixed into SkyholdApp.prototype.
import { FinanceControlsDomain } from "./finance/controls-domain.js";
import { FinanceEconomyDomain } from "./finance/economy-domain.js";
import { FinanceInternalDemandDomain } from "./finance/internal-demand-domain.js";
import { FinanceStorageDomain } from "./finance/storage-domain.js";
import { FinanceTreasuryDomain } from "./finance/treasury-domain.js";
import { composeDomainGroup } from "./compose-domain.js";

export const FinanceDomain = composeDomainGroup("FinanceDomain", [
  ["FinanceTreasuryDomain", FinanceTreasuryDomain],
  ["FinanceControlsDomain", FinanceControlsDomain],
  ["FinanceStorageDomain", FinanceStorageDomain],
  ["FinanceInternalDemandDomain", FinanceInternalDemandDomain],
  ["FinanceEconomyDomain", FinanceEconomyDomain]
]);
