/**
 * TLA-ts model of `sharedAlarm` in `packages/platform-cloudflare-worker/src/alarm-wake.ts`.
 *
 * Verifies:
 * 1. Throwing from `alarm(handler)` never cancels the runtime retry (`retryPending`)
 *    without scheduling a replacement alarm (`storedAlarm !== 0`), and restores due
 *    parts that did not speak at a retry time.
 * 2. When idle, `storedAlarm` covers the earliest wanted time across all parts.
 */

type Time = 0 | 1 | 2 | 3; // 0 = none, 1 = t=1 (due), 2 = t=2 (retry), 3 = t=3 (later)

let storedAlarm = 1;
let wantA = 1;
let wantB = 3;
let firing = false;
let droppedA = false;
let droppedB = false;
let spokeA = false;
let spokeB = false;

// 0 = idle, 1 = inside handler, 2 = handler threw (about to settle), 3 = handler succeeded
let alarmPc: 0 | 1 | 2 | 3 = 0;
let retryPending = false;
let lastAlarmThrew = false;
const now = 1;

const earliest = (): number => {
  if (wantA === 0) {
    return wantB;
  }
  if (wantB === 0) {
    return wantA;
  }
  return wantA < wantB ? wantA : wantB;
};

export const schedulePart = (part: 'A' | 'B', at: Time) => {
  if (alarmPc === 2 || alarmPc === 3) {
    return;
  }
  if (part === 'A') {
    wantA = at;
  } else {
    wantB = at;
  }
  if (firing) {
    if (part === 'A') {
      spokeA = true;
    } else {
      spokeB = true;
    }
    return;
  }
  const first = earliest();
  if (first === 0) {
    return;
  }
  if (storedAlarm === 0 || storedAlarm > first) {
    storedAlarm = first;
  }
};

export const alarmEnter = () => {
  if (alarmPc !== 0 || storedAlarm === 0 || storedAlarm > now) {
    return;
  }
  // Cloudflare's runtime consumes the fired alarm on entry (`getAlarm()` is null
  // until `setAlarm` is called) and will retry on throw unless `deleteAlarm` runs.
  storedAlarm = 0;
  retryPending = true;
  lastAlarmThrew = false;
  droppedA = false;
  droppedB = false;
  spokeA = false;
  spokeB = false;
  if (wantA !== 0 && wantA <= now) {
    droppedA = true;
    wantA = 0;
  }
  if (wantB !== 0 && wantB <= now) {
    droppedB = true;
    wantB = 0;
  }
  firing = true;
  alarmPc = 1;
};

export const handlerSucceed = () => {
  if (alarmPc !== 1) {
    return;
  }
  firing = false;
  retryPending = false;
  alarmPc = 3;
};

export const handlerThrow = () => {
  if (alarmPc !== 1) {
    return;
  }
  firing = false;
  lastAlarmThrew = true;
  const retryAt = now + 1;
  if (droppedA && !spokeA) {
    wantA = retryAt;
  }
  if (droppedB && !spokeB) {
    wantB = retryAt;
  }
  alarmPc = 2;
};

export const alarmSettle = () => {
  if (alarmPc !== 2 && alarmPc !== 3) {
    return;
  }
  const first = earliest();
  if (first === 0) {
    if (alarmPc !== 2) {
      // storage.deleteAlarm() clears any alarm and may prevent runtime retry.
      storedAlarm = 0;
      retryPending = false;
    }
  } else {
    storedAlarm = first;
  }
  alarmPc = 0;
};

export const invThrowPreservesRetry = () => {
  if (alarmPc !== 0 || !lastAlarmThrew) {
    return true;
  }
  return retryPending || storedAlarm !== 0;
};

export const invAlarmCoversAllWants = () => {
  if (alarmPc !== 0) {
    return true;
  }
  const first = earliest();
  if (first === 0) {
    return true;
  }
  return storedAlarm !== 0 && storedAlarm <= first;
};
