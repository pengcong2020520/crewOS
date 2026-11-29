// One fetch at a time. Events arriving during a fetch request one more fetch;
// an older response may never replace a newer rendered project snapshot.
export function createRefreshCoordinator(load, apply) {
  let inFlight = null;
  let pending = false;
  let shownSeq = -1;

  async function drain() {
    do {
      pending = false;
      const snapshot = await load();
      if (!Number.isSafeInteger(snapshot?.seq) || snapshot.seq < 0) throw new Error('SNAPSHOT_SEQ_INVALID');
      if (snapshot.seq >= shownSeq) {
        shownSeq = snapshot.seq;
        await apply(snapshot);
      }
    } while (pending);
  }

  function request(eventSeq = 0) {
    if (Number.isSafeInteger(eventSeq) && eventSeq > 0 && eventSeq <= shownSeq && !inFlight) {
      return Promise.resolve();
    }
    pending = true;
    if (!inFlight) {
      inFlight = drain().finally(() => {
        inFlight = null;
        if (pending) void request().catch(() => {});
      });
    }
    return inFlight;
  }

  return { request, shownSeq: () => shownSeq };
}
