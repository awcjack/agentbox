import test from "node:test";
import assert from "node:assert/strict";
import { contextOptions, validateWindow } from "./context-window.mjs";

const limits = { minTokens: 64000, defaultTokens: 272000, maxTokens: 872000, usedTokens: 218000 };

test("window choices respect provider limits and avoid duplicate defaults", () => {
  const choices = (changes) => contextOptions({ ...limits, ...changes }).map(([key]) => key);
  assert.deepEqual(choices({}), ["default", "400000", "500000", "872000", "custom"]);
  assert.deepEqual(choices({ defaultTokens: 500000 }), ["default", "400000", "872000", "custom"]);
  assert.deepEqual(choices({ maxTokens: 400000 }), ["default", "400000", "custom"]);
  assert.deepEqual(choices({ maxTokens: 1050000 }), ["default", "400000", "500000", "1050000", "custom"]);
});

test("exact token entry, reset, and shrink checks use confirmed session usage", () => {
  const check = (value) => validateWindow(value, limits, 456789);
  for (const value of ["", "3e5", "4.5", "400K", "872001", "-100000", "63999", " 400000"]) {
    assert.match(check(value).error, /whole number/);
  }
  for (const value of ["218000", "100000"]) assert.match(check(value).error, /compact/);
  assert.deepEqual(check("456789"), { tokens: 456789, unchanged: true });
  assert.deepEqual(check("456788"), { tokens: 456788, unchanged: false });
  assert.deepEqual(check("872000"), { tokens: 872000, unchanged: false });
  for (const value of ["default", "272000"]) assert.deepEqual(check(value), { tokens: null, unchanged: false });
  assert.match(validateWindow("default", { ...limits, usedTokens: 300000 }, 400000).error, /compact/);
  assert.equal(validateWindow("64000", { ...limits, usedTokens: null }, 400000).tokens, 64000);
});
