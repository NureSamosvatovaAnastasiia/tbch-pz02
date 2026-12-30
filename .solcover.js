// Покриття рахуємо лише для бойових контрактів: вразливі копії та моки виключено.
module.exports = {
  skipFiles: ["mocks/", "vulnerable/", "interfaces/"],
  istanbulReporter: ["html", "lcov", "text", "json-summary"],
};
