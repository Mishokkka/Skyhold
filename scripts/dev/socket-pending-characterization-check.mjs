import assert from "node:assert/strict";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { createSkyholdSocketApi } from "../data/socket.js";
import { createGmWriteAuthority } from "../data/gm-write-authority.js";
import { COMMAND_ERROR, shouldRetainPendingOperation } from "../data/command-result.js";

export async function checkSocketPendingCharacterization() {
  const previous = { game: globalThis.game, ui: globalThis.ui, setTimeout: globalThis.setTimeout, clearTimeout: globalThis.clearTimeout };
  const timers = new Map();
  let timerId = 0;
  try {
    globalThis.setTimeout = (callback) => { const id = ++timerId; timers.set(id, callback); return id; };
    globalThis.clearTimeout = (id) => timers.delete(id);
    const emitted = [];
    const socket = { emit: (_channel, payload) => emitted.push(payload) };
    globalThis.ui = { notifications: { warn() {} } };
    globalThis.game = { user: { id: "player", isGM: false }, socket,
      users: { contents: [{ id: "player", isGM: false, active: true }, { id: "gm", isGM: true, active: true }] } };
    const api = createSkyholdSocketApi({ getData: () => ({ meta: { revision: 0 }, holdings: [] }) });
    const acknowledge = async (request, gmId = "gm") => api.handleSkyholdSocketPayload({
      type: request.type.replace(/Request$/, "Response"), requestId: request.requestId,
      operationId: request.operationId ?? request.requestId, userId: request.userId, gmId, ok: true,
      result: { ok: true, operationId: request.operationId ?? request.requestId }
    }, gmId);
    const runNextTimer = () => {
      const [id, callback] = timers.entries().next().value;
      timers.delete(id);
      callback();
    };

    for (const method of ["requestStorageOperation", "requestMarketOperation", "requestConstructionOperation"]) {
      const operation = { operationId: `pending-${method}`, expectedRevision: 0 };
      const original = api[method](operation);
      const request = emitted.at(-1);
      const emissionCount = emitted.length;
      await assert.rejects(api[method](operation), { code: "conflict" }, `${method}: reject concurrent duplicates`);
      assert.equal(emitted.length, emissionCount, `${method}: a duplicate invocation must not emit another request`);
      await acknowledge(request);
      assert.equal((await original).ok, true, `${method}: the original caller must receive its acknowledgement`);
      assert.equal(timers.size, 0, `${method}: settled requests must leave no retry timer`);

      if (method === "requestConstructionOperation") {
        const preview = api[method]({ ...operation, preview: true });
        const first = emitted.at(-1);
        assert.notEqual(first.requestId, operation.operationId);
        await acknowledge(first);
        await preview;
        const commit = api[method]({ ...operation, confirmed: true });
        const second = emitted.at(-1);
        assert.notEqual(first.requestId, second.requestId);
        await acknowledge(first);
        assert.equal(timers.size, 1, "a late preview cannot settle a commit");
        await acknowledge(second);
        assert.equal((await commit).operationId, operation.operationId);
        for (const preview of [true, false]) {
          const before = emitted.length;
          const pending = api[method]({ ...operation, preview });
          runNextTimer();
          await assert.rejects(pending, { code: preview ? "timeout" : "outcome-unknown" });
          assert.equal(emitted.length, before + 1);
        }
        const player = game.user;
        game.user = { id: "second", isGM: true, active: true };
        game.users.contents.push(game.user);
        const remote = api[method](operation);
        assert.equal(emitted.at(-1).targetGmId, "gm");
        assert.equal(emitted.at(-1).userId, "second");
        await acknowledge(emitted.at(-1));
        assert.equal((await remote).ok, true);
        game.user = player;
        game.users.contents.pop();
        continue;
      }

      // A retry can fail after the first emission, for example when socket access
      // disappears on reconnection. Its timer callback must reject, not throw.
      const retryOperation = { ...operation, operationId: `retry-${method}` };
      let retryError;
      const retry = api[method](retryOperation).catch((error) => { retryError = error; });
      const timer = timers.entries().next().value;
      timers.delete(timer[0]);
      game.socket = { emit() { throw new Error("transport disconnected"); } };
      assert.doesNotThrow(() => timer[1](), `${method}: a retry transport failure must not escape the timer`);
      await retry;
      assert.equal(retryError?.code, COMMAND_ERROR.OUTCOME_UNKNOWN);
      assert.equal(retryError?.retryable, true);
      assert.equal(retryError?.operationId, retryOperation.operationId);
      assert.equal(timers.size, 0);
      game.socket = socket;
      const recovered = api[method](retryOperation);
      await acknowledge(emitted.at(-1));
      assert.equal((await recovered).ok, true, `${method}: transport failure must release the pending ID`);

      const metadata = { operationId: `failover-${method}`, expectedRevision: 7, sourceToken: "source-before-retry" };
      const failover = api[method](metadata);
      const firstAuthorityRequest = emitted.at(-1);
      const firstGm = game.users.contents.find((user) => user.id === "gm");
      firstGm.active = false;
      game.users.contents.push({ id: "next-gm", isGM: true, active: true });
      runNextTimer();
      const retriedRequest = emitted.at(-1);
      assert.equal(retriedRequest.targetGmId, "next-gm", `${method}: retry must select the new authority`);
      assert.deepEqual(retriedRequest.operation, metadata, `${method}: failover must preserve operation metadata`);
      assert.equal(retriedRequest.requestId, firstAuthorityRequest.requestId);
      if (method !== "requestStorageOperation") assert.equal(retriedRequest.expectedRevision, 7);
      if (method === "requestMarketOperation") assert.equal(retriedRequest.sourceToken, metadata.sourceToken);
      await acknowledge(firstAuthorityRequest);
      assert.equal((await failover).ok, true, `${method}: a late acknowledgement from the first tried GM must still settle the caller`);
      firstGm.active = true;
      game.users.contents.pop();
      assert.equal(timers.size, 0);

      const expiredOperation = { operationId: `timeout-${method}`, expectedRevision: 0 };
      const timedOut = assert.rejects(api[method](expiredOperation), (error) => {
        assert.equal(error.code, COMMAND_ERROR.OUTCOME_UNKNOWN);
        assert.equal(error.retryable, true);
        assert.equal(error.operationId, expiredOperation.operationId);
        return true;
      });
      const beforeRetry = emitted.length;
      runNextTimer();
      runNextTimer();
      await timedOut;
      assert.equal(emitted.length, beforeRetry + 1, `${method}: timeout allows exactly one retry`);
      assert.equal(timers.size, 0);
      const afterTimeout = api[method](expiredOperation);
      await acknowledge(emitted.at(-1));
      assert.equal((await afterTimeout).ok, true, `${method}: timeout must release the pending ID`);

      const lostAuthority = assert.rejects(api[method]({ operationId: `offline-${method}` }), (error) => {
        assert.equal(error.code, COMMAND_ERROR.OUTCOME_UNKNOWN);
        assert.equal(error.retryable, true);
        assert.equal(error.operationId, `offline-${method}`);
        return true;
      });
      firstGm.active = false;
      runNextTimer();
      await lostAuthority;
      firstGm.active = true;
      assert.equal(timers.size, 0, `${method}: losing authority after emit must classify outcome as unknown and release pending`);
    }

    // Parametrized S2 contract across all player remote channels:
    // pre-dispatch failure -> authority-offline / socket-unavailable;
    // post-dispatch loss (authority offline, retry emit throw, timeout) -> outcome-unknown preserving operationId.
    const workforceOp = (id) => ({
      operationId: id, holdingId: "h1", expectedRevision: 0,
      allocationsByPersonId: { p1: [] }, locks: [], productionGoals: []
    });
    const channels = [
      ["requestMarketOperation", (id) => api.requestMarketOperation({ operationId: id, expectedRevision: 0 })],
      ["requestStorageOperation", (id) => api.requestStorageOperation({ operationId: id, type: "batchMove" })],
      ["requestShipOperation", (id) => api.requestShipOperation({ operationId: id, type: "adjust", holdingId: "h1", expectedRevision: 0 })],
      ["requestPoliticsOperation", (id) => api.requestPoliticsOperation({ operationId: id, action: "petition", holdingId: "h1", expectedRevision: 0 })],
      ["requestArrivalOperation", (id) => api.requestArrivalOperation({ operationId: id, action: "vote", holdingId: "h1", expectedRevision: 0 })],
      ["requestWorkforceOperation", (id) => api.requestWorkforceOperation(workforceOp(id))]
    ];
    const activeGm = game.users.contents.find((user) => user.id === "gm");
    for (const [label, invoke] of channels) {
      // 1. Pre-dispatch authority offline (never emitted)
      activeGm.active = false;
      const beforeOffline = emitted.length;
      await assert.rejects(invoke(`pre-offline-${label}`),
        (error) => error?.code === COMMAND_ERROR.AUTHORITY_OFFLINE && error?.retryable === true && error?.operationId === `pre-offline-${label}`,
        `${label}: pre-dispatch missing GM must report authority-offline`);
      assert.equal(emitted.length, beforeOffline);
      activeGm.active = true;

      // 2. Pre-dispatch synchronous emit failure (attempt 1 throws -> socket-unavailable, never raw Error)
      game.socket = { emit() { throw new Error("boom-attempt-1"); } };
      await assert.rejects(invoke(`pre-socket-${label}`),
        (error) => error?.code === COMMAND_ERROR.SOCKET_UNAVAILABLE && error?.retryable === true && error?.operationId === `pre-socket-${label}`,
        `${label}: attempt-1 emit failure must report socket-unavailable`);
      game.socket = socket;

      // 3. Post-dispatch authority lost before retry -> outcome-unknown (exactly 1 emit)
      const beforeLost = emitted.length;
      const lostPromise = assert.rejects(invoke(`post-offline-${label}`),
        (error) => error?.code === COMMAND_ERROR.OUTCOME_UNKNOWN && error?.retryable === true && error?.operationId === `post-offline-${label}`,
        `${label}: authority loss after emit must report outcome-unknown`);
      assert.equal(emitted.length, beforeLost + 1);
      activeGm.active = false;
      runNextTimer();
      await lostPromise;
      assert.equal(emitted.length, beforeLost + 1);
      activeGm.active = true;

      // 4. Post-dispatch attempt-2 emit throws -> outcome-unknown (never raw Error or socket-unavailable)
      const throwPromise = assert.rejects(invoke(`post-socket-${label}`),
        (error) => error?.code === COMMAND_ERROR.OUTCOME_UNKNOWN && error?.retryable === true && error?.operationId === `post-socket-${label}`,
        `${label}: attempt-2 emit throw must report outcome-unknown`);
      game.socket = { emit() { throw new Error("boom-attempt-2"); } };
      runNextTimer();
      await throwPromise;
      game.socket = socket;

      // 5. Post-dispatch timeout after retry -> outcome-unknown (2 emits with identical operationId)
      const beforeTimeout = emitted.length;
      const timeoutPromise = assert.rejects(invoke(`post-timeout-${label}`),
        (error) => error?.code === COMMAND_ERROR.OUTCOME_UNKNOWN && error?.retryable === true && error?.operationId === `post-timeout-${label}`,
        `${label}: timeout after retry must report outcome-unknown`);
      runNextTimer();
      runNextTimer();
      await timeoutPromise;
      assert.equal(emitted.length, beforeTimeout + 2);
      assert.equal(emitted.at(-1).operationId ?? emitted.at(-1).requestId, emitted.at(-2).operationId ?? emitted.at(-2).requestId);
    }

    // Shared UI retention policy contract: retain uncertain outcomes (even retryable:false), clear confirmed rejections (even retryable:true).
    for (const code of [COMMAND_ERROR.OUTCOME_UNKNOWN, COMMAND_ERROR.TIMEOUT, COMMAND_ERROR.AUTHORITY_OFFLINE, COMMAND_ERROR.SOCKET_UNAVAILABLE]) {
      assert.equal(shouldRetainPendingOperation({ code, retryable: false }), true, `${code} must retain pending operationId`);
    }
    for (const code of [COMMAND_ERROR.CONFLICT, COMMAND_ERROR.INVALID, COMMAND_ERROR.FORBIDDEN, COMMAND_ERROR.EXECUTION_FAILED]) {
      assert.equal(shouldRetainPendingOperation({ code, retryable: true }), false, `confirmed ${code} must clear pending operationId`);
    }
    assert.equal(shouldRetainPendingOperation(new Error("plain")), false);

    game.user = { id: "gm-secondary", isGM: true };
    let gmTarget = { id: "gm", isGM: true };
    const gmAuthority = createGmWriteAuthority({ authority: () => gmTarget });
    let commitError;
    const commit = gmAuthority.requestCommit({ meta: { revision: 1 }, holdings: [], catalog: {} }, { baseRevision: 0 })
      .catch((error) => { commitError = error; });
    const commitTimer = timers.entries().next().value;
    timers.delete(commitTimer[0]);
    game.socket = { emit() { throw new Error("transport disconnected"); } };
    assert.doesNotThrow(() => commitTimer[1](), "a secondary GM commit retry must reject rather than escape its timer");
    await commit;
    assert.equal(commitError?.code, COMMAND_ERROR.OUTCOME_UNKNOWN);
    assert.equal(commitError?.retryable, false);
    assert.equal(timers.size, 0);
    game.socket = socket;
    const gmTimedOut = gmAuthority.requestCommit({ meta: { revision: 1 }, holdings: [], catalog: {} }, { baseRevision: 0 });
    gmTarget = null;
    runNextTimer();
    await assert.rejects(gmTimedOut, (error) => error?.code === COMMAND_ERROR.OUTCOME_UNKNOWN && error?.retryable === false);
  } finally {
    if (previous.game === undefined) delete globalThis.game;
    else globalThis.game = previous.game;
    if (previous.ui === undefined) delete globalThis.ui;
    else globalThis.ui = previous.ui;
    globalThis.setTimeout = previous.setTimeout;
    globalThis.clearTimeout = previous.clearTimeout;
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  await checkSocketPendingCharacterization();
  console.log("FBL Skyhold socket pending characterization passed.");
}
