const RETRY_MS = [60, 120, 250, 500, 1000];

export function createRemoteRevisionController(readStatus, notify) {
  let targetRevision = -1;
  let lastNotifiedRevision = -1;
  let timer;

  function safeNotify() {
    try { notify(); }
    catch (error) { console.error("FBL Skyhold | Remote refresh failed", error); }
  }

  function check(attempt) {
    timer = undefined;
    let status;
    try { status = readStatus(); }
    catch (error) { console.error("FBL Skyhold | Remote storage status failed", error); }
    if ((status?.mode === "healthy" || status?.mode === "recovered-forward") && status.effectiveRevision >= targetRevision) {
      lastNotifiedRevision = status.effectiveRevision;
      safeNotify();
    } else if (attempt < RETRY_MS.length) {
      timer = setTimeout(() => check(attempt + 1), RETRY_MS[attempt]);
    }
  }

  return (revision) => {
    if (!Number.isSafeInteger(revision) || revision < 0) return safeNotify();
    if (revision <= lastNotifiedRevision) return;
    targetRevision = Math.max(targetRevision, revision);
    clearTimeout(timer);
    check(0);
  };
}
