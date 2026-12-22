// The probability of at most `count` successes in `total` trials, for 0 < rate < 1.
function atMost(count: number, total: number, rate: number) {
  let logTerm = total * Math.log1p(-rate);
  let sum = Math.exp(logTerm);
  for (let index = 1; index <= count; index++) {
    logTerm += Math.log((total - index + 1) / index) + Math.log(rate) - Math.log1p(-rate);
    sum += Math.exp(logTerm);
  }
  return sum;
}

// Finds the rate where `atMost` falls to `target`. It falls steadily as the rate rises.
function rateWhere(count: number, total: number, target: number) {
  let low = 0;
  let high = 1;
  for (let step = 0; step < 50; step++) {
    const middle = (low + high) / 2;
    if (atMost(count, total, middle) > target) low = middle;
    else high = middle;
  }
  return (low + high) / 2;
}

// The exact (Clopper-Pearson) 95% interval of the true rate behind an observed count.
export function exactInterval(count: number, total: number): [number, number] {
  return [
    count === 0 ? 0 : rateWhere(count - 1, total, 0.975),
    count === total ? 1 : rateWhere(count, total, 0.025),
  ];
}
