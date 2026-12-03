const storageKey = 'crewos_pending_control_v1';
const projectId = /^[a-f0-9-]{36}$/;
function validCommand(command) {
  if (!command || typeof command !== 'object' || Array.isArray(command)
    || typeof command.requestId !== 'string' || !/^[A-Za-z0-9:_-]{8,120}$/.test(command.requestId)) return false;
  const common = ['action', 'requestId'];
  if (['stop', 'retry', 'budget_raise', 'preview_stop'].includes(command.action)) {
    const keys = [...common, 'projectId', ...(command.action === 'budget_raise' ? ['stepCents', 'totalCents'] : []), ...(command.action === 'preview_stop' ? ['leaseId'] : [])];
    if (Object.keys(command).some(key => !keys.includes(key)) || !projectId.test(command.projectId)) return false;
    if (command.action === 'preview_stop') return typeof command.leaseId === 'string' && projectId.test(command.leaseId);
    return command.action !== 'budget_raise' || (Number.isSafeInteger(command.stepCents) && command.stepCents > 0 && command.stepCents <= 200
      && Number.isSafeInteger(command.totalCents) && command.totalCents >= command.stepCents && command.totalCents <= 1000);
  }
  return command.action === 'channel_config'
    && Object.keys(command).every(key => [...common, 'defaultPackId', 'defaultBudgetCents', 'stepBudgetCents', 'expectedConfigHash', 'context'].includes(key))
    && typeof command.defaultPackId === 'string' && /^[a-z][a-z0-9-]{0,79}$/.test(command.defaultPackId)
    && typeof command.expectedConfigHash === 'string' && /^[a-f0-9]{64}$/.test(command.expectedConfigHash)
    && Number.isSafeInteger(command.stepBudgetCents) && command.stepBudgetCents > 0 && command.stepBudgetCents <= 200
    && Number.isSafeInteger(command.defaultBudgetCents) && command.defaultBudgetCents >= command.stepBudgetCents && command.defaultBudgetCents <= 1000
    && (command.context === undefined || typeof command.context === 'string' && command.context.length <= 1000 && !command.context.includes('\0'));
}

// The digest only correlates this tab with its current server session; it never authorizes an API request.
export function createConsolePrivateState({ storage, now = Date.now } = {}) {
  let session = null, generation = 0, pending = null;
  function remove() { try { storage?.removeItem(storageKey); } catch { /* No session credential is stored here. */ } }
  function live() { return session && session.expiresAt > now(); }
  function validSession(value) {
    return value?.paired === true && typeof value.identityDigest === 'string' && /^[a-f0-9]{64}$/.test(value.identityDigest)
      && Number.isSafeInteger(value.expiresAt) && value.expiresAt > now() && value.expiresAt <= now() + 1_800_000;
  }
  function suspend() { generation++; session = null; pending = null; }
  function invalidate() { suspend(); remove(); }
  function bind(value) {
    generation++;
    session = validSession(value) ? { identityDigest: value.identityDigest, expiresAt: value.expiresAt } : null;
    pending = null;
    if (!session) { remove(); return; }
    try {
      const raw = storage?.getItem(storageKey);
      if (!raw) return;
      if (raw.length > 8192) throw new Error('INVALID_PENDING_CONTROL');
      const row = JSON.parse(raw);
      if (Object.keys(row).some(key => !['identityDigest', 'expiresAt', 'command'].includes(key))
        || row.identityDigest !== session.identityDigest || row.expiresAt !== session.expiresAt || !validCommand(row.command)) throw new Error('INVALID_PENDING_CONTROL');
      pending = structuredClone(row.command);
    } catch { remove(); }
  }
  function capture() { return { generation, identityDigest: session?.identityDigest }; }
  function isCurrent(ticket) { return Boolean(live() && ticket?.generation === generation && ticket.identityDigest === session.identityDigest); }
  function remember(command) {
    if (!live() || !validCommand(command) || pending && JSON.stringify(pending) !== JSON.stringify(command)) return false;
    const row = JSON.stringify({ identityDigest: session.identityDigest, expiresAt: session.expiresAt, command });
    if (row.length > 8192) return false;
    try {
      if (!storage) return false;
      storage.setItem(storageKey, row);
      pending = structuredClone(command);
      return true;
    } catch { return false; }
  }
  return { bind, invalidate, suspend, capture, isCurrent, remember,
    pending: () => { if (!live()) { invalidate(); return null; } return pending ? structuredClone(pending) : null; },
    settle: requestId => { if (pending?.requestId === requestId) { pending = null; remove(); } },
  };
}
