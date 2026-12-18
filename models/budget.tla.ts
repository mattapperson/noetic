/**
 * TLA-ts model of `allocateBudgets` in `packages/context/src/context/budget.ts`.
 *
 * Verifies non-negative allocations, total budget conservation, and max-cap compliance
 * with layer budget boundary validation.
 */

let lastAvailable = 0;
let lastAlloc0 = 0;
let lastAlloc1 = 0;
let lastHistory = 0;
let lastMax0 = 100;
let lastMax1 = 100;

export const runAllocate = (input: {
  totalBudget: 0 | 10 | 20;
  reserve: 0 | 5;
  min0: -2 | 0 | 5 | 15;
  max0: 0 | 5 | 10;
  min1: 0 | 5 | 15;
  max1: 5 | 10;
}) => {
  const { totalBudget, reserve, min0, max0, min1, max1 } = input;
  if (min0 < 0 || max0 < 0 || min0 > max0 || min1 < 0 || max1 < 0 || min1 > max1) {
    return;
  }

  const available = totalBudget - reserve;
  lastAvailable = available;
  lastMax0 = max0;
  lastMax1 = max1;

  if (available <= 0) {
    lastAlloc0 = 0;
    lastAlloc1 = 0;
    lastHistory = 0;
    return;
  }

  let remaining = available;
  let a0 = min0;
  let a1 = min1;
  remaining -= min0;
  remaining -= min1;

  if (remaining < 0) {
    const totalMin = available - remaining;
    if (totalMin > 0) {
      a0 = Math.floor((a0 * available) / totalMin);
      a1 = Math.floor((a1 * available) / totalMin);
    } else {
      a0 = 0;
      a1 = 0;
    }
    lastAlloc0 = a0;
    lastAlloc1 = a1;
    lastHistory = 0;
    return;
  }

  const layerPool = Math.floor((remaining * 6) / 10);
  const historyBudget = Math.floor((remaining * 4) / 10);

  const h0 = max0 - a0 > 0 ? max0 - a0 : 0;
  const h1 = max1 - a1 > 0 ? max1 - a1 : 0;
  const totalMax = h0 + h1;

  if (totalMax > 0) {
    const s0 = Math.floor((h0 * layerPool) / totalMax);
    const s1 = Math.floor((h1 * layerPool) / totalMax);
    a0 += s0 < h0 ? s0 : h0;
    a1 += s1 < h1 ? s1 : h1;
  }

  lastAlloc0 = a0;
  lastAlloc1 = a1;
  lastHistory = historyBudget > 0 ? historyBudget : 0;
};

export const invNoNegativeAllocation = () => lastAlloc0 >= 0 && lastAlloc1 >= 0 && lastHistory >= 0;

export const invNoOverBudget = () => {
  if (lastAvailable <= 0) {
    return lastAlloc0 === 0 && lastAlloc1 === 0 && lastHistory === 0;
  }
  return lastAlloc0 + lastAlloc1 + lastHistory <= lastAvailable;
};

export const invRespectsMax = () => lastAlloc0 <= lastMax0 && lastAlloc1 <= lastMax1;
