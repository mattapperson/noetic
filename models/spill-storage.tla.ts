/**
 * TLA-ts model of `spillStorage` in `packages/platform-cloudflare-worker/src/spill-storage.ts`.
 *
 * Verifies that concurrent `set()` and `delete()` with unique blob UUIDs never leave
 * a live storage row pointing at a deleted/missing blob object.
 */

type BlobId = 0 | 1 | 2 | 3;

let row: BlobId = 1;
let b1Exists = true;
let b2Exists = false;
let b3Exists = false;
let b2Used = false;
let b3Used = false;

let aPc: 0 | 1 | 2 | 3 = 0;
let aReplaced: BlobId = 0;

let bPc: 0 | 1 | 2 | 3 = 0;
let bReplaced: BlobId = 0;

let dPc: 0 | 1 | 2 = 0;
let dRead: BlobId = 0;

const dropBlob = (id: BlobId) => {
  if (id === 1) {
    b1Exists = false;
  } else if (id === 2) {
    b2Exists = false;
  } else if (id === 3) {
    b3Exists = false;
  }
};

const blobExists = (id: BlobId): boolean => {
  if (id === 1) {
    return b1Exists;
  }
  if (id === 2) {
    return b2Exists;
  }
  if (id === 3) {
    return b3Exists;
  }
  return true;
};

export const aPlace = () => {
  if (aPc !== 0 || b2Used) {
    return;
  }
  b2Used = true;
  b2Exists = true;
  aPc = 1;
};

export const aReadReplaced = () => {
  if (aPc !== 1) {
    return;
  }
  aReplaced = row;
  aPc = 2;
};

export const aSetRow = () => {
  if (aPc !== 2) {
    return;
  }
  row = 2;
  aPc = 3;
};

export const aDropReplaced = () => {
  if (aPc !== 3) {
    return;
  }
  if (aReplaced !== 0 && aReplaced !== 2) {
    dropBlob(aReplaced);
  }
  aReplaced = 0;
  aPc = 0;
};

export const bPlace = () => {
  if (bPc !== 0 || b3Used) {
    return;
  }
  b3Used = true;
  b3Exists = true;
  bPc = 1;
};

export const bReadReplaced = () => {
  if (bPc !== 1) {
    return;
  }
  bReplaced = row;
  bPc = 2;
};

export const bSetRow = () => {
  if (bPc !== 2) {
    return;
  }
  row = 3;
  bPc = 3;
};

export const bDropReplaced = () => {
  if (bPc !== 3) {
    return;
  }
  if (bReplaced !== 0 && bReplaced !== 3) {
    dropBlob(bReplaced);
  }
  bReplaced = 0;
  bPc = 0;
};

export const dReadRow = () => {
  if (dPc !== 0) {
    return;
  }
  dRead = row;
  dPc = 1;
};

export const dDeleteRow = () => {
  if (dPc !== 1) {
    return;
  }
  row = 0;
  dPc = 2;
};

export const dDropBlob = () => {
  if (dPc !== 2) {
    return;
  }
  if (dRead !== 0) {
    dropBlob(dRead);
  }
  dRead = 0;
  dPc = 0;
};

export const invNoDanglingPointer = () => {
  if (row === 0) {
    return true;
  }
  return blobExists(row);
};
