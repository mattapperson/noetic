/**
 * TLA-ts model of `createDurableOutboundQueue` in `packages/platform-node/src/durable-outbound-queue.ts`.
 *
 * Verifies monotonic `headSeq`, `lastAckedSeq <= headSeq`, no persisted acknowledged frames
 * when idle, and no lost committed frames across serialized `append`/`ackUpTo` and crashes
 * (including a crash after frame write followed by recovery and another crash mid-`ackUpTo`).
 */

let storedMetaHead = 0;
let storedMetaAck = 0;
let hasMeta = false;
let f1 = false;
let f2 = false;

let headSeq = 0;
let persistedHeadSeq = 0;
let lastAckedSeq = 0;

let ghostMaxWritten = 0;
let ghostCommitted1 = false;
let ghostCommitted2 = false;

let appendPc: 0 | 1 | 2 = 0;
let appendSeq = 0;

// 0 = idle, 1 = pre-flush headSeq if behind, 2 = delete frames, 3 = flush final meta
let ackPc: 0 | 1 | 2 | 3 = 0;
let ackEff = 0;
let ackDel1 = false;
let ackDel2 = false;

const setFrame = (s: 1 | 2, v: boolean) => {
  if (s === 1) {
    f1 = v;
  } else {
    f2 = v;
  }
};

export const appendStart = () => {
  if (appendPc !== 0 || ackPc !== 0 || headSeq >= 2) {
    return;
  }
  appendSeq = headSeq + 1;
  appendPc = 1;
};

export const appendWriteFrame = () => {
  if (appendPc !== 1) {
    return;
  }
  if (appendSeq === 1 || appendSeq === 2) {
    setFrame(appendSeq, true);
  }
  headSeq = appendSeq;
  if (headSeq > ghostMaxWritten) {
    ghostMaxWritten = headSeq;
  }
  appendPc = 2;
};

export const appendFlushMeta = () => {
  if (appendPc !== 2) {
    return;
  }
  storedMetaHead = headSeq;
  storedMetaAck = lastAckedSeq;
  persistedHeadSeq = headSeq;
  hasMeta = true;
  if (appendSeq === 1 && lastAckedSeq < 1) {
    ghostCommitted1 = true;
  }
  if (appendSeq === 2 && lastAckedSeq < 2) {
    ghostCommitted2 = true;
  }
  appendSeq = 0;
  appendPc = 0;
};

export const ackStart = (throughSeq: 1 | 2) => {
  if (ackPc !== 0 || appendPc !== 0) {
    return;
  }
  if (throughSeq <= lastAckedSeq) {
    return;
  }
  const effective = throughSeq < headSeq ? throughSeq : headSeq;
  ackEff = effective;
  ackDel1 = f1 && 1 <= ackEff;
  ackDel2 = f2 && 2 <= ackEff;
  if (ackEff >= 1) {
    ghostCommitted1 = false;
  }
  if (ackEff >= 2) {
    ghostCommitted2 = false;
  }
  ackPc = 1;
};

export const ackPreFlushHead = () => {
  if (ackPc !== 1) {
    return;
  }
  if (persistedHeadSeq < headSeq) {
    storedMetaHead = headSeq;
    storedMetaAck = lastAckedSeq;
    persistedHeadSeq = headSeq;
    hasMeta = true;
  }
  ackPc = 2;
};

export const ackDeleteFrames = () => {
  if (ackPc !== 2) {
    return;
  }
  if (ackDel1) {
    f1 = false;
  }
  if (ackDel2) {
    f2 = false;
  }
  ackDel1 = false;
  ackDel2 = false;
  lastAckedSeq = ackEff;
  ackPc = 3;
};

export const ackFlushMeta = () => {
  if (ackPc !== 3) {
    return;
  }
  storedMetaHead = headSeq;
  storedMetaAck = lastAckedSeq;
  persistedHeadSeq = headSeq;
  hasMeta = true;
  ackEff = 0;
  ackPc = 0;
};

export const crashAndRecover = () => {
  if (appendPc === 0 && ackPc === 0) {
    return;
  }
  appendPc = 0;
  appendSeq = 0;
  ackPc = 0;
  ackEff = 0;
  ackDel1 = false;
  ackDel2 = false;

  headSeq = hasMeta ? storedMetaHead : 0;
  persistedHeadSeq = headSeq;
  lastAckedSeq = hasMeta ? storedMetaAck : 0;

  if (f1 && 1 > headSeq) {
    headSeq = 1;
  }
  if (f2 && 2 > headSeq) {
    headSeq = 2;
  }
};

export const invMonotonicHeadSeq = () => {
  if (appendPc !== 0 || ackPc !== 0) {
    return true;
  }
  return headSeq >= ghostMaxWritten;
};

export const invAckLeqHead = () => lastAckedSeq <= headSeq;

export const invNoPersistedAckedFrameWhenIdle = () => {
  if (appendPc !== 0 || ackPc !== 0) {
    return true;
  }
  if (lastAckedSeq >= 1 && f1) {
    return false;
  }
  if (lastAckedSeq >= 2 && f2) {
    return false;
  }
  return true;
};

export const invNoLostCommittedFrame = () => {
  if (ghostCommitted1 && !f1) {
    return false;
  }
  if (ghostCommitted2 && !f2) {
    return false;
  }
  return true;
};
