// Fork-owned: the standalone message resolver `m` for code outside React
// (alerts, stores, notifications). Upstream's gt-react-native v12 no longer exports
// it from the main entry; gt-i18n's `m` resolves through the initialized GT
// singleton, falling back to English when none is mounted.
export { m } from "gt-i18n";
export * from "./messages";
