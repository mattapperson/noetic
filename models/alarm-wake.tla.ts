/**
 * TLA-ts model of `alarmWake` in `packages/platform-cloudflare-worker/src/alarm-wake.ts`.
 *
 * Verifies that `alarm()` re-scanning on `changeVersion` changes never overwrites
 * or deletes an alarm announced by `harness.onWakeTimeChange()`.
 */

type Time = 0 | 1 | 2;

let storedAlarm: Time = 2;
let harnessWakeAt: Time = 2;
let wanted: Time = 2;

let changeVersion = 0;

let alarmPc: 0 | 1 = 0;
let alarmCapturedNext: Time = 0;
let alarmSeenVersion = 0;

let cbPc: 0 | 1 = 0;
let cbAt: Time = 0;

export const turnParksEarlier = () => {
  if (harnessWakeAt === 1 || cbPc !== 0 || changeVersion >= 2) {
    return;
  }
  harnessWakeAt = 1;
  changeVersion += 1;
  cbAt = 1;
  cbPc = 1;
};

export const runWakeTimeCallback = () => {
  if (cbPc !== 1) {
    return;
  }
  wanted = cbAt;
  storedAlarm = cbAt;
  cbAt = 0;
  cbPc = 0;
};

export const alarmStartAndReadNext = () => {
  if (alarmPc !== 0) {
    return;
  }
  storedAlarm = 0;
  if (harnessWakeAt === 2) {
    harnessWakeAt = 0;
  }
  alarmSeenVersion = changeVersion;
  alarmCapturedNext = harnessWakeAt;
  alarmPc = 1;
};

export const alarmSetNext = () => {
  if (alarmPc !== 1) {
    return;
  }
  if (changeVersion !== alarmSeenVersion) {
    alarmSeenVersion = changeVersion;
    alarmCapturedNext = harnessWakeAt;
    return;
  }
  wanted = alarmCapturedNext;
  storedAlarm = alarmCapturedNext;
  alarmCapturedNext = 0;
  alarmPc = 0;
};

export const invAlarmNotLost = () => {
  if (alarmPc !== 0 || cbPc !== 0) {
    return true;
  }
  if (harnessWakeAt === 0) {
    return true;
  }
  return storedAlarm !== 0 && storedAlarm <= harnessWakeAt && wanted === storedAlarm;
};
