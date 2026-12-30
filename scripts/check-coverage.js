const fs = require("fs");
const file = "coverage/coverage-summary.json";
if (!fs.existsSync(file)) {
  console.error(`Немає ${file}. Спершу виконайте: npx hardhat coverage`);
  process.exit(1);
}
const total = JSON.parse(fs.readFileSync(file, "utf8")).total;
const min = Number(process.env.MIN_COVERAGE || 90);
let ok = true;
for (const key of ["statements", "lines", "branches", "functions"]) {
  const pct = total[key].pct;
  const pass = key === "statements" || key === "functions" || pct >= min;
  console.log(`${key.padEnd(11)} ${String(pct).padStart(6)} %`);
  if ((key === "lines" || key === "branches") && pct < min) ok = false;
}
console.log(ok ? `\n✔ Покриття рядків і гілок ≥ ${min} %` : `\n✘ Покриття нижче порогу ${min} %`);
process.exit(ok ? 0 : 1);
