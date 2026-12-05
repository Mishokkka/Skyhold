import { TEMPLATE_CATALOG_VERSION } from "./building-template-version.js";
import { SKYHOLD_SCHEMA_VERSION } from "./schema-version.js";
import { isPlainObject } from "./utils.js";

export const UNSUPPORTED_WORLD_DATA = "unsupported-world-data";

function savedVersion(value) {
  const version = Number(value);
  return Number.isInteger(version) && version > 0 ? version : null;
}

/** Fail before recovery can substitute metadata from a different save. */
export function assertSupportedWorldDataVersion(meta) {
  const schema = savedVersion(meta?.schemaVersion);
  const catalog = savedVersion(meta?.templateCatalogVersion);
  if (schema === SKYHOLD_SCHEMA_VERSION && catalog === TEMPLATE_CATALOG_VERSION) return;
  rejectWorldData(schema, catalog);
}

/** Validate the selected on-disk root before normalization can replace its version metadata. */
export function assertSupportedWorldData(data) {
  assertSupportedWorldDataVersion(data?.meta);
  if (!Array.isArray(data.holdings) || !isPlainObject(data.catalog)) {
    throw Object.assign(new Error("Skyhold не может открыть сохранение: повреждены данные владений или каталога."), { code: UNSUPPORTED_WORLD_DATA });
  }
  if (data.meta?.sharedMarkets?.enabled !== true) {
    const message = "Skyhold не может открыть сохранение без включённых общих рынков (meta.sharedMarkets.enabled !== true). Откройте копию мира на предыдущей версии Skyhold с миграциями (коммит 830a292) и завершите объединение рынков перед обновлением, либо создайте новый мир.";
    throw Object.assign(new Error(message), { code: UNSUPPORTED_WORLD_DATA });
  }
}

function rejectWorldData(schema, catalog) {
  const newer = schema > SKYHOLD_SCHEMA_VERSION || catalog > TEMPLATE_CATALOG_VERSION;
  const guidance = newer
    ? "Установите версию Skyhold, поддерживающую это сохранение."
    : schema !== null && schema < 72
      ? "Для этого сохранения используйте предыдущую версию Skyhold с миграциями (коммит 830a292). Для нового формата создайте новый мир."
      : "Для старого сохранения используйте совместимую версию Skyhold. Для нового формата создайте новый мир или восстановите совместимую резервную копию.";
  const message = `Skyhold не может открыть сохранение (схема ${schema ?? "не указана"}, каталог ${catalog ?? "не указан"}). Требуются схема ${SKYHOLD_SCHEMA_VERSION} и каталог ${TEMPLATE_CATALOG_VERSION}. ${guidance}`;
  throw Object.assign(new Error(message), { code: UNSUPPORTED_WORLD_DATA });
}
