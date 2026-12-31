import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import Handlebars from "handlebars";
import path from "node:path";
import { pathToFileURL } from "node:url";
import {
  calendariaDateKey,
  calendariaDateTimeToInput,
  calendariaMonthNumber,
  getCalendariaSeasonSnapshot,
  getCalendariaSnapshot,
  normalizeCalendariaDateTime,
  parseCalendariaDateInput,
  resolveCalendariaSeason
} from "../integrations/calendaria-bridge.js";
import { FinanceEconomyDomain } from "../apps/domains/finance/economy-domain.js";
import { normalizeBuildingProduction } from "../engines/production/operations.js";

const MONTHS = [
  ["Хладоход", "winter", "Ухудно (2 половина)"],
  ["Теплорост", "spring", "Зарость (1 половина)"],
  ["Теплоход", "spring", "Зарость (1 половина)"],
  ["Зноерост", "summer", "Зарость (2 половина)"],
  ["Зноеход", "summer", "Зарость (2 половина)"],
  ["Дождерост", "autumn", "Ухудно (1 половина)"],
  ["Дождеход", "autumn", "Ухудно (1 половина)"],
  ["Хладорост", "winter", "Ухудно (2 половина)"]
];

function restoreGlobal(name, value, existed) {
  if (existed) globalThis[name] = value;
  else delete globalThis[name];
}


/** Verifies public month numbering, calendar time bounds and settlement seasons with an isolated Calendaria fixture. */
export async function checkCalendariaCharacterization() {
  const header = Handlebars.compile(readFileSync(new URL("../../templates/parts/skyhold-header.hbs", import.meta.url), "utf8"));
  for (const canEdit of [false, true]) {
    const render = (calendarContext) => header({ hasHolding: true, isPlayer: !canEdit, canEdit, calendarContext });
    const html = render({ available: true, currentText: "1 июня", seasonText: "Зима", lastText: "1 января", lastInput: "1000-01-01" });
    assert.match(html, /1 июня<\/strong>/);
    assert.match(html, /Обновление · Зима/);
    assert.equal(html.includes("data-calendaria-last-field"), canEdit);
    assert.ok(html.includes(canEdit ? 'value="1000-01-01"' : "1 января"));
    assert.match(render({ available: false, lastText: "Внутренний календарь · 17 QD" }), /17 QD/);
  }

  const calendar = {
    days: { hoursPerDay: 24 },
    monthsArray: MONTHS.map(([name], index) => ({
      name,
      days: 30,
      numericRepresentation: index + 1
    }))
  };

  MONTHS.forEach(([name, key, label], monthIndex) => {
    const monthNumber = monthIndex + 1;
    const resolved = resolveCalendariaSeason({ year: 881, month: monthNumber, day: 18 }, calendar);
    assert.equal(resolved?.monthName, name, `${name} must resolve from the Calendaria public month number`);
    assert.equal(resolved?.monthNumber, monthIndex + 1, `${name} must preserve its human month number`);
    assert.equal(resolved?.key, key, `${name} must map to the expected production season`);
    assert.equal(resolved?.label, label, `${name} must map to the expected display season`);
  });

  assert.equal(calendariaMonthNumber({ month: 8 }, calendar), 8, "Calendaria public month 8 must display as month 8");
  assert.equal(calendariaMonthNumber({ month: 9 }, calendar), "", "out-of-range month 9 must not display for an 8-month calendar");
  assert.deepEqual(
    normalizeCalendariaDateTime({ year: 881, month: 7, dayOfMonth: 17, hour: 18, minute: 45 }, calendar),
    { year: 881, month: 8, hour: 18, minute: 45, day: 18 },
    "internal Calendaria components must be converted to public month/day numbers"
  );
  assert.equal(calendariaDateKey({ year: 881, month: 8, day: 18 }, calendar), "881-8-18", "date keys must use human month numbers");

  const hadCalendaria = Object.hasOwn(globalThis, "CALENDARIA");
  const previousCalendaria = globalThis.CALENDARIA;
  let timestampInput = null;
  globalThis.CALENDARIA = {
    api: {
      getActiveCalendar: () => calendar,
      getCurrentDateTime: () => ({ year: 881, month: 8, day: 18, hour: 13, minute: 0 }),
      getCurrentSeason: () => ({ name: "Зарость (1 половина)" }),
      getCurrentWeather: () => null,
      formatDate: () => "18 Хладорост 881",
      dateToTimestamp: (dateTime) => {
        timestampInput = { ...dateTime };
        return 12345;
      }
    }
  };

  try {
    assert.equal(
      calendariaDateTimeToInput({ year: 881, month: 8, day: 18, hour: 13, minute: 0 }),
      "881-08-18 13:00",
      "date input must keep Calendaria's public month number"
    );
    const parsed = parseCalendariaDateInput("881-08-18 13:00");
    assert.equal(parsed?.month, 8, "date input month 8 must stay as Calendaria public month 8");
    assert.equal(parsed?.day, 18, "date parsing must preserve the day");
    assert.equal(
      calendariaDateTimeToInput({ year: 881, month: 8, day: 3, hour: 18, minute: 45 }),
      "881-08-03 18:45",
      "Calendaria public month 8 must render as month 08, not as month 09"
    );
    assert.equal(parseCalendariaDateInput("881-09-03 18:45"), null, "manual input must reject month 09 for an 8-month calendar");
    assert.equal(parseCalendariaDateInput("881-08-31 18:45"), null, "manual input must reject day 31 for a 30-day month");
    assert.equal(parseCalendariaDateInput("881-08-18 24:00"), null, "manual input must reject the first hour outside a 24-hour day");
    assert.equal(parseCalendariaDateInput("881-08-18 99:00"), null, "manual input must reject hours that would silently roll into another date");
    assert.equal(parseCalendariaDateInput("881-08-18 23:59")?.hour, 23, "the last valid hour must remain available");
    calendar.days.hoursPerDay = 30;
    assert.equal(parseCalendariaDateInput("881-08-18 29:59")?.hour, 29, "custom calendars must allow every hour in their configured day");
    assert.equal(parseCalendariaDateInput("881-08-18 30:00"), null, "custom calendars must reject their own day boundary");
    calendar.days.hoursPerDay = 24;

    const snapshot = getCalendariaSnapshot();
    assert.equal(snapshot.dateKey, "881-8-18", "snapshot date keys must use human month numbers");
    assert.equal(snapshot.season?.key, "winter", "snapshot season must be derived from Хладорост, not a stale native season");
    assert.equal(snapshot.season?.label, "Ухудно (2 половина)", "snapshot must display the canonical winter label");
    assert.equal(snapshot.nativeSeason?.name, "Зарость (1 половина)", "snapshot must retain the native season for diagnostics");
    assert.equal(timestampInput?.month, 8, "timestamp conversion must receive Calendaria's public month number");
    assert.equal(
      resolveCalendariaSeason({ year: 881, month: 8, day: 18 }, calendar)?.key,
      "winter",
      "Calendaria bridge must resolve the canonical season key derived from the current month"
    );
    const settlementSnapshot = getCalendariaSeasonSnapshot({ year: 881, month: 2, day: 18, hour: 0, minute: 0 });
    assert.equal(settlementSnapshot?.season?.key, "spring", "an arbitrary settlement date must resolve independently from the current world date");
    assert.equal(snapshot.season?.key, "winter", "resolving a settlement season must not replace the current world snapshot");
    assert.equal(
      getCalendariaSeasonSnapshot(null, "18 Хладорост, 881")?.season?.key,
      "winter",
      "legacy text-only settlement dates must still resolve their season"
    );
    assert.equal(
      getCalendariaSeasonSnapshot({ year: 881, month: 8, day: 18 }, "18 Хладорост, 881")?.season?.key,
      "winter",
      "legacy off-by-one structured dates must fall back to their stored month text"
    );

    // Live v74 tenday path must pass settlement Calendaria season into agriculture instead of falling back to lastQd=0 (spring).
    const makeSeasonHolding = (lastDateTime) => {
      const field = {
        id: "season-field", name: "Поле", constructionStatus: "built", lifecycle: "active", condition: "intact",
        visibility: "public", labor: { version: 2, capacityQd: 36 }, functions: { production: true },
        production: {
          version: 2,
          operations: [{
            id: "plot", kind: "agriculture", label: "Посев", enabled: true, visibility: "public",
            cropId: "wheat", autoSow: true, phase: "empty", phaseProgressQd: 0,
            finance: { dailyRateCopper: 6, operatingUpkeepCopper: 0 },
            crops: [{
              id: "wheat", resourceId: "grain", name: "Зерно", outputQty: 10, seeds: [],
              sowingSeasons: ["spring"], sowingWorkQd: 2, growingQd: 8, harvestWorkQd: 2,
              expiryRule: "never", readyExpiryQd: 0
            }]
          }]
        }
      };
      field.production = normalizeBuildingProduction(field);
      return {
        id: "season-test",
        gm: { calendaria: { lastQd: 0, lastDateTime } },
        people: { list: [{ id: "farmer", name: "Пахарь", age: 30, volunteerLabor: true,
          workAllocations: [{ id: "w1", sourceId: "season-field", functionId: "agriculture:plot", normalQd: 4, overtimeQd: 0 }] }] },
        buildings: { list: [field] },
        storage: { moneyCopper: 100, resources: [] }
      };
    };
    const harness = { _periodLabel: () => "десятник", _formatNumber: String, _formatCopperCurrency: (value) => `${value} ММ` };
    const winterHolding = makeSeasonHolding({ year: 881, month: 8, day: 18, hour: 0, minute: 0 });
    const winterRun = await FinanceEconomyDomain._runTendayCycleV74.call(
      harness, { holdings: [winterHolding], catalog: { resources: [] } }, winterHolding,
      { operationId: "cal-season-winter", rationUnitsPerResident: 0 }
    );
    assert.equal(winterRun.ok, true);
    const winterOp = winterHolding.buildings.list[0].production.operations[0];
    assert.equal(winterOp.phase, "empty", "winter Calendaria date must block spring sowing even when lastQd is 0");
    assert.ok(winterRun.report.production.operations[0].warnings.includes("season"),
      "winter Calendaria block must report season warning");

    const springHolding = makeSeasonHolding({ year: 881, month: 2, day: 1, hour: 0, minute: 0 });
    const springRun = await FinanceEconomyDomain._runTendayCycleV74.call(
      harness, { holdings: [springHolding], catalog: { resources: [] } }, springHolding,
      { operationId: "cal-season-spring", rationUnitsPerResident: 0 }
    );
    assert.equal(springRun.ok, true);
    const springOp = springHolding.buildings.list[0].production.operations[0];
    assert.notEqual(springOp.phase, "empty", "spring Calendaria date must allow spring sowing in v74 tenday");
  } finally {
    restoreGlobal("CALENDARIA", previousCalendaria, hadCalendaria);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkCalendariaCharacterization();
  console.log("FBL Skyhold Calendaria: date input, calendar bounds and production seasons passed.");
}
